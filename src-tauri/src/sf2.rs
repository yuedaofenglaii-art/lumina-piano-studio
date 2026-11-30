//! SoundFont 2 (.sf2) wrapper powered by `rustysynth`.
//! Supports GeneralUser-GS (bundled) plus any user-imported .sf2 banks,
//! with per-channel preset routing for multi-track arrangement.

use anyhow::{Context, Result};
use rustysynth::{SoundFont, Synthesizer, SynthesizerSettings};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Sf2PresetInfo {
    pub bank: i32,
    pub program: i32,
    pub name: String,
}

pub struct Sf2Bank {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    pub soundfont: Arc<SoundFont>,
    pub presets: Vec<Sf2PresetInfo>,
    pub synth: Synthesizer,
    sample_rate: usize,
    idle_samples: usize,
    is_sleeping: bool,
}

impl Sf2Bank {
    pub fn load(id: String, path: &Path, sample_rate: i32) -> Result<Self> {
        let mut file =
            File::open(path).with_context(|| format!("Failed to open SF2: {}", path.display()))?;
        let soundfont = Arc::new(
            SoundFont::new(&mut file)
                .map_err(|e| anyhow::anyhow!("Invalid SF2 {}: {:?}", path.display(), e))?,
        );

        let mut presets: Vec<Sf2PresetInfo> = soundfont
            .get_presets()
            .iter()
            .map(|p| Sf2PresetInfo {
                bank: p.get_bank_number(),
                program: p.get_patch_number(),
                name: p.get_name().trim().to_string(),
            })
            .collect();

        presets.sort_by(|a, b| a.bank.cmp(&b.bank).then(a.program.cmp(&b.program)));

        let mut settings = SynthesizerSettings::new(sample_rate);
        settings.enable_reverb_and_chorus = true;
        let synth = Synthesizer::new(&soundfont, &settings)
            .map_err(|e| anyhow::anyhow!("Failed to init SF2 synthesizer: {:?}", e))?;

        let name = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("SoundFont")
            .to_string();

        Ok(Self {
            id,
            name,
            path: path.to_path_buf(),
            soundfont,
            presets,
            synth,
            sample_rate: sample_rate.max(8000) as usize,
            idle_samples: 0,
            is_sleeping: true,
        })
    }

    pub fn set_channel_preset(&mut self, channel: i32, bank: i32, program: i32) {
        // CC 0 = Bank Select MSB
        self.synth.process_midi_message(channel, 0xB0, 0, bank.clamp(0, 127));
        // Program Change
        self.synth.process_midi_message(channel, 0xC0, program.clamp(0, 127), 0);
    }

    pub fn set_channel_mix(&mut self, channel: i32, volume: f32, pan: f32) {
        let vol_cc = (volume.clamp(0.0, 1.0) * 127.0).round() as i32;
        let pan_cc = (((pan.clamp(-1.0, 1.0) + 1.0) * 0.5) * 127.0).round() as i32;
        self.synth.process_midi_message(channel, 0xB0, 7, vol_cc);
        self.synth.process_midi_message(channel, 0xB0, 10, pan_cc);
    }

    pub fn note_on(&mut self, channel: i32, key: i32, velocity: i32) {
        self.idle_samples = 0;
        self.is_sleeping = false;
        self.synth.note_on(channel, key, velocity);
    }

    pub fn note_off(&mut self, channel: i32, key: i32) {
        self.idle_samples = 0;
        self.synth.note_off(channel, key);
    }

    pub fn set_sustain(&mut self, channel: i32, down: bool) {
        let val = if down { 127 } else { 0 };
        self.synth.process_midi_message(channel, 0xB0, 64, val);
    }

    pub fn set_soft_pedal(&mut self, channel: i32, down: bool) {
        let val = if down { 127 } else { 0 };
        self.synth.process_midi_message(channel, 0xB0, 67, val);
    }

    pub fn set_pitch_bend(&mut self, channel: i32, value_14bit: i32) {
        let clamped = value_14bit.clamp(0, 16383);
        let lsb = clamped & 0x7F;
        let msb = (clamped >> 7) & 0x7F;
        self.synth.process_midi_message(channel, 0xE0, lsb, msb);
    }

    pub fn silence_channel(&mut self, channel: i32) {
        self.synth.process_midi_message(channel, 0xB0, 64, 0);
        self.synth.process_midi_message(channel, 0xB0, 67, 0);
        self.synth.process_midi_message(channel, 0xE0, 0, 64);
        self.synth.process_midi_message(channel, 0xB0, 123, 0);
    }

    pub fn all_notes_off(&mut self) {
        for ch in 0..16 {
            self.synth.process_midi_message(ch, 0xB0, 64, 0);
            self.synth.process_midi_message(ch, 0xB0, 67, 0);
            self.synth.process_midi_message(ch, 0xE0, 0, 64);
        }
        self.synth.note_off_all(false);
    }

    /// Render a block into `left`/`right`, returning `false` when bank is completely silent & sleeping.
    pub fn render_block(&mut self, left: &mut [f32], right: &mut [f32]) -> bool {
        if self.is_sleeping {
            return false;
        }
        self.synth.render(left, right);
        let mut peak = 0.0f32;
        for (&l, &r) in left.iter().zip(right.iter()) {
            let a = l.abs().max(r.abs());
            if a > peak {
                peak = a;
            }
        }
        if peak < 1e-5 {
            self.idle_samples += left.len();
            if self.idle_samples >= self.sample_rate * 2 {
                self.is_sleeping = true;
            }
        } else {
            self.idle_samples = 0;
        }
        true
    }
}
