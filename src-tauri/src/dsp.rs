//! Master Studio DSP pipeline:
//! - Stereo Tilt / Shelf Brightness EQ (for Felt -> Concert Bright tonal shaping)
//! - Sympathetic String Resonance Shimmer (active when sustain pedal is pressed)
//! - Lush Stereo FDN Concert Hall Reverb (zero-allocation on audio thread)
//! - Soft Knee Limiter / Saturator

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct DspParams {
    /// -1.0 = warm intimate felt, 0.0 = neutral studio, +1.0 = bright concert grand
    pub tone: f32,
    /// 0.0 .. 1.0 dry/wet mix
    pub reverb_mix: f32,
    /// 0.2 .. 1.0 room size
    pub reverb_size: f32,
    /// 0.0 .. 1.0 sympathetic resonance depth
    pub resonance: f32,
    /// Master output gain 0.0 .. 1.5
    pub master_gain: f32,
}

impl Default for DspParams {
    fn default() -> Self {
        Self {
            tone: 0.05,
            reverb_mix: 0.28,
            reverb_size: 0.68,
            resonance: 0.35,
            master_gain: 0.9,
        }
    }
}

/// Flush subnormal (denormal) floats to zero to avoid 50-100x x86 FPU slowdowns in IIR tails.
#[inline(always)]
fn flush_denormal(x: f32) -> f32 {
    if x.abs() < 1e-20 {
        0.0
    } else {
        x
    }
}

/// Enable hardware SSE Flush-To-Zero (FTZ) and Denormals-Are-Zero (DAZ) on the current audio thread.
pub fn enable_thread_ftz_daz() {
    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    unsafe {
        let mut csr: u32 = 0;
        std::arch::asm!(
            "stmxcsr [{}]",
            in(reg) &mut csr,
            options(nostack, preserves_flags)
        );
        // Bit 15 = FTZ (0x8000), Bit 6 = DAZ (0x0040)
        csr |= 0x8040;
        std::arch::asm!(
            "ldmxcsr [{}]",
            in(reg) &csr,
            options(nostack, preserves_flags)
        );
    }
}

/// Simple 1-pole tilt + high-cut filter per channel for musical tonal shaping (cached coefficients).
#[derive(Debug, Clone)]
struct ToneChannel {
    lp_state: f32,
    warm_lp_state: f32,
    alpha: f32,
    cached_tone: f32,
    low_gain: f32,
    high_gain: f32,
    felt_alpha: f32,
    felt_blend: f32,
}

impl ToneChannel {
    fn new(sample_rate: f32) -> Self {
        let fc = 1400.0;
        let w = 2.0 * std::f32::consts::PI * fc / sample_rate.max(8000.0);
        let alpha = (w / (1.0 + w)).clamp(0.01, 0.85);
        Self {
            lp_state: 0.0,
            warm_lp_state: 0.0,
            alpha,
            cached_tone: f32::NAN,
            low_gain: 1.0,
            high_gain: 1.0,
            felt_alpha: 0.5,
            felt_blend: 0.0,
        }
    }

    #[inline]
    fn update_coeffs(&mut self, tone: f32, sample_rate: f32) {
        if (tone - self.cached_tone).abs() < 1e-5 {
            return;
        }
        self.cached_tone = tone;
        if tone < 0.0 {
            self.high_gain = 1.0 + tone * 0.68;
            self.low_gain = 1.0 + (-tone) * 0.16;
        } else {
            self.high_gain = 1.0 + tone * 0.42;
            self.low_gain = 1.0 - tone * 0.08;
        }
        if tone < -0.25 {
            let felt_fc = (8500.0 + tone * 4500.0).max(2200.0);
            let w2 = 2.0 * std::f32::consts::PI * felt_fc / sample_rate.max(8000.0);
            self.felt_alpha = (w2 / (1.0 + w2)).clamp(0.05, 0.95);
            self.felt_blend = ((-tone - 0.25) / 0.75).clamp(0.0, 1.0);
        } else {
            self.felt_blend = 0.0;
        }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        self.lp_state = flush_denormal(self.lp_state + self.alpha * (x - self.lp_state));
        let low = self.lp_state;
        let high = x - low;
        let shaped = low * self.low_gain + high * self.high_gain;

        if self.felt_blend > 0.0 {
            self.warm_lp_state =
                flush_denormal(self.warm_lp_state + self.felt_alpha * (shaped - self.warm_lp_state));
            shaped * (1.0 - self.felt_blend) + self.warm_lp_state * self.felt_blend
        } else {
            self.warm_lp_state = shaped;
            shaped
        }
    }
}

/// All-pass diffuser for early reflections / reverb tank
#[derive(Debug, Clone)]
struct AllPass {
    buf: Vec<f32>,
    idx: usize,
    gain: f32,
}

impl AllPass {
    fn new(len: usize, gain: f32) -> Self {
        Self {
            buf: vec![0.0; len.max(1)],
            idx: 0,
            gain,
        }
    }

    #[inline]
    fn process(&mut self, input: f32) -> f32 {
        let delayed = self.buf[self.idx];
        let out = -input * self.gain + delayed;
        self.buf[self.idx] = flush_denormal(input + delayed * self.gain);
        self.idx += 1;
        if self.idx >= self.buf.len() {
            self.idx = 0;
        }
        out
    }
}

/// Modulated / damped delay line used inside the 8-channel Hadamard FDN Concert Hall Reverb.
#[derive(Debug, Clone)]
struct DelayLine {
    buf: Vec<f32>,
    idx: usize,
    lp: f32,
}

impl DelayLine {
    fn new(len: usize) -> Self {
        Self {
            buf: vec![0.0; len.max(1)],
            idx: 0,
            lp: 0.0,
        }
    }

    #[inline]
    fn read(&self) -> f32 {
        self.buf[self.idx]
    }

    #[inline]
    fn write_damped(&mut self, input: f32, damp: f32) {
        self.lp = flush_denormal(self.lp + (1.0 - damp) * (input - self.lp));
        self.buf[self.idx] = self.lp;
        self.idx += 1;
        if self.idx >= self.buf.len() {
            self.idx = 0;
        }
    }
}

/// 8-channel Feedback Delay Network (FDN) with Hadamard mixing + input diffusion.
/// Produces a natural, non-metallic concert hall tail tailored for acoustic piano.
#[derive(Debug, Clone)]
pub struct HallReverb {
    pre_delay_l: Vec<f32>,
    pre_delay_r: Vec<f32>,
    pre_idx_l: usize,
    pre_idx_r: usize,
    diff_l: [AllPass; 3],
    diff_r: [AllPass; 3],
    tanks: [DelayLine; 8],
}

impl HallReverb {
    pub fn new(sample_rate: f32) -> Self {
        let scale = sample_rate / 48000.0;
        let ms = |m: f32| ((m * 0.001 * sample_rate).round() as usize).max(16);

        // Prime-proportioned delay lengths (in samples at 48kHz scaled to device rate)
        let s = |n: usize| ((n as f32 * scale).round() as usize).max(16);

        Self {
            pre_delay_l: vec![0.0; ms(18.0)],
            pre_delay_r: vec![0.0; ms(21.0)],
            pre_idx_l: 0,
            pre_idx_r: 0,
            diff_l: [
                AllPass::new(s(193), 0.52),
                AllPass::new(s(347), 0.48),
                AllPass::new(s(587), 0.45),
            ],
            diff_r: [
                AllPass::new(s(211), 0.52),
                AllPass::new(s(373), 0.48),
                AllPass::new(s(613), 0.45),
            ],
            tanks: [
                DelayLine::new(s(1499)),
                DelayLine::new(s(1877)),
                DelayLine::new(s(2293)),
                DelayLine::new(s(2689)),
                DelayLine::new(s(3119)),
                DelayLine::new(s(3571)),
                DelayLine::new(s(4021)),
                DelayLine::new(s(4493)),
            ],
        }
    }

    #[inline]
    pub fn process(&mut self, in_l: f32, in_r: f32, size: f32, mix: f32) -> (f32, f32) {
        if mix <= 0.001 {
            return (in_l, in_r);
        }

        // Pre-delay (branch-wrapped indices, zero modulo)
        let pd_l = self.pre_delay_l[self.pre_idx_l];
        let pd_r = self.pre_delay_r[self.pre_idx_r];
        self.pre_delay_l[self.pre_idx_l] = in_l;
        self.pre_delay_r[self.pre_idx_r] = in_r;
        self.pre_idx_l += 1;
        if self.pre_idx_l >= self.pre_delay_l.len() {
            self.pre_idx_l = 0;
        }
        self.pre_idx_r += 1;
        if self.pre_idx_r >= self.pre_delay_r.len() {
            self.pre_idx_r = 0;
        }

        // Input diffusion
        let mut dl = pd_l;
        let mut dr = pd_r;
        for ap in &mut self.diff_l {
            dl = ap.process(dl);
        }
        for ap in &mut self.diff_r {
            dr = ap.process(dr);
        }

        // Read 8 tank outputs
        let mut t = [0.0f32; 8];
        for i in 0..8 {
            t[i] = self.tanks[i].read();
        }

        // Orthogonal 8x8 Walsh-Hadamard mixing (norm = 1/sqrt(8) = 0.35355339)
        let mut h = [0.0f32; 8];
        // Stage 1
        let a0 = t[0] + t[1];
        let a1 = t[0] - t[1];
        let a2 = t[2] + t[3];
        let a3 = t[2] - t[3];
        let a4 = t[4] + t[5];
        let a5 = t[4] - t[5];
        let a6 = t[6] + t[7];
        let a7 = t[6] - t[7];
        // Stage 2
        let b0 = a0 + a2;
        let b1 = a1 + a3;
        let b2 = a0 - a2;
        let b3 = a1 - a3;
        let b4 = a4 + a6;
        let b5 = a5 + a7;
        let b6 = a4 - a6;
        let b7 = a5 - a7;
        // Stage 3
        let norm = 0.35355339;
        h[0] = (b0 + b4) * norm;
        h[1] = (b1 + b5) * norm;
        h[2] = (b2 + b6) * norm;
        h[3] = (b3 + b7) * norm;
        h[4] = (b0 - b4) * norm;
        h[5] = (b1 - b5) * norm;
        h[6] = (b2 - b6) * norm;
        h[7] = (b3 - b7) * norm;

        let feedback = (0.58 + size.clamp(0.1, 1.0) * 0.31).min(0.90);
        let damp = 0.42 - size.clamp(0.1, 1.0) * 0.14;

        let inj_l = dl * 0.25;
        let inj_r = dr * 0.25;
        for i in 0..8 {
            let inj = if i % 2 == 0 { inj_l } else { inj_r };
            self.tanks[i].write_damped(h[i] * feedback + inj, damp);
        }

        let wet_l = (t[0] + t[2] + t[4] + t[6]) * 0.35;
        let wet_r = (t[1] + t[3] + t[5] + t[7]) * 0.35;

        let dry = 1.0 - mix * 0.32;
        let wet = mix * 0.78;
        (in_l * dry + wet_l * wet, in_r * dry + wet_r * wet)
    }
}

/// Subtle sympathetic piano body bloom active when sustain pedal is held.
#[derive(Debug, Clone)]
pub struct SympatheticResonance {
    comb1: Vec<f32>,
    comb2: Vec<f32>,
    comb3: Vec<f32>,
    idx1: usize,
    idx2: usize,
    idx3: usize,
    envelope: f32,
    lp: f32,
}

impl SympatheticResonance {
    pub fn new(sample_rate: f32) -> Self {
        let s = |n: usize| ((n as f32 * sample_rate / 48000.0).round() as usize).max(32);
        Self {
            comb1: vec![0.0; s(727)],
            comb2: vec![0.0; s(1091)],
            comb3: vec![0.0; s(1453)],
            idx1: 0,
            idx2: 0,
            idx3: 0,
            envelope: 0.0,
            lp: 0.0,
        }
    }

    #[inline]
    pub fn process(
        &mut self,
        in_l: f32,
        in_r: f32,
        sustain_active: bool,
        amount: f32,
    ) -> (f32, f32) {
        let target = if sustain_active { amount } else { 0.0 };
        self.envelope = flush_denormal(self.envelope + (target - self.envelope) * 0.0008);

        let mono = (in_l + in_r) * 0.5;
        // Soft low-pass before feeding string body combs
        self.lp = flush_denormal(self.lp + 0.14 * (mono - self.lp));

        let c1 = self.comb1[self.idx1];
        let c2 = self.comb2[self.idx2];
        let c3 = self.comb3[self.idx3];

        let fb = if sustain_active { 0.78 } else { 0.35 };
        self.comb1[self.idx1] = flush_denormal(self.lp * 0.35 + c1 * fb);
        self.comb2[self.idx2] = flush_denormal(self.lp * 0.32 + c2 * fb);
        self.comb3[self.idx3] = flush_denormal(self.lp * 0.28 + c3 * fb);

        self.idx1 += 1;
        if self.idx1 >= self.comb1.len() {
            self.idx1 = 0;
        }
        self.idx2 += 1;
        if self.idx2 >= self.comb2.len() {
            self.idx2 = 0;
        }
        self.idx3 += 1;
        if self.idx3 >= self.comb3.len() {
            self.idx3 = 0;
        }

        let res_l = (c1 + c3 * 0.7) * self.envelope * 0.14;
        let res_r = (c2 + c3 * 0.7) * self.envelope * 0.14;
        (in_l + res_l, in_r + res_r)
    }
}

pub struct MasterDsp {
    sample_rate: f32,
    tone_l: ToneChannel,
    tone_r: ToneChannel,
    resonance: SympatheticResonance,
    reverb: HallReverb,
    pub params: DspParams,
    pub peak_l: f32,
    pub peak_r: f32,
}

impl MasterDsp {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            sample_rate,
            tone_l: ToneChannel::new(sample_rate),
            tone_r: ToneChannel::new(sample_rate),
            resonance: SympatheticResonance::new(sample_rate),
            reverb: HallReverb::new(sample_rate),
            params: DspParams::default(),
            peak_l: 0.0,
            peak_r: 0.0,
        }
    }

    pub fn process_block(
        &mut self,
        frames: usize,
        buf_l: &mut [f32],
        buf_r: &mut [f32],
        sustain_active: bool,
    ) {
        let p = self.params;
        self.tone_l.update_coeffs(p.tone, self.sample_rate);
        self.tone_r.update_coeffs(p.tone, self.sample_rate);
        let mut peak_l = self.peak_l;
        let mut peak_r = self.peak_r;

        for i in 0..frames {
            let safe_l = if buf_l[i].is_finite() { buf_l[i] } else { 0.0 };
            let safe_r = if buf_r[i].is_finite() { buf_r[i] } else { 0.0 };

            let mut l = self.tone_l.process(safe_l);
            let mut r = self.tone_r.process(safe_r);

            (l, r) = self.resonance.process(l, r, sustain_active, p.resonance);
            (l, r) = self.reverb.process(l, r, p.reverb_size, p.reverb_mix);

            l = soft_limit(l * p.master_gain);
            r = soft_limit(r * p.master_gain);

            peak_l = (peak_l * 0.9992).max(l.abs());
            peak_r = (peak_r * 0.9992).max(r.abs());

            buf_l[i] = l;
            buf_r[i] = r;
        }

        self.peak_l = flush_denormal(peak_l);
        self.peak_r = flush_denormal(peak_r);
    }
}

#[inline]
fn soft_limit(x: f32) -> f32 {
    let ax = x.abs();
    if ax <= 0.85 {
        x
    } else {
        let excess = (ax - 0.85) / 0.35;
        let limited = 0.85 + 0.145 * excess.tanh();
        x.signum() * limited
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_dsp_denormal_tail_stays_finite_and_flushed() {
        enable_thread_ftz_daz();
        let sr = 48_000.0;
        let mut dsp = MasterDsp::new(sr);
        let mut l = vec![0.0f32; 128];
        let mut r = vec![0.0f32; 128];
        l[0] = 0.8;
        r[0] = -0.8;
        dsp.process_block(128, &mut l, &mut r, true);

        // Decay for 10 seconds of silence: no subnormals or NaNs should remain
        for _ in 0..((10.0 * sr) as usize / 128) {
            l.fill(0.0);
            r.fill(0.0);
            dsp.process_block(128, &mut l, &mut r, false);
        }
        assert!(dsp.peak_l.is_finite() && !dsp.peak_l.is_subnormal());
        assert!(dsp.peak_r.is_finite() && !dsp.peak_r.is_subnormal());
        for (&xl, &xr) in l.iter().zip(r.iter()) {
            assert!(xl.is_finite() && !xl.is_subnormal());
            assert!(xr.is_finite() && !xr.is_subnormal());
        }
    }
}
