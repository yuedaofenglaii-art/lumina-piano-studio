//! Unified Low-Latency Audio Engine (`cpal` + lock-free command channel)
//! Combines:
//! - Multi-velocity SFZ Sampler (Salamander Grand Piano + imported .sfz)
//! - SoundFont 2 Synthesizer (GeneralUser GS + imported .sf2)
//! - Sample-accurate multi-track Sequencer + Metronome
//! - Master Studio DSP (Tone, Sympathetic String Resonance, Hall Reverb, Soft Limiter)
//! - Offline High-Quality WAV Export

use crate::dsp::{DspParams, MasterDsp};
use crate::sequencer::{
    compile_project_events, ProjectData, SeqAction, TimedSeqEvent, TrackConfig, TrackInstrument,
};
use crate::sf2::{Sf2Bank, Sf2PresetInfo};
use crate::sfz::{SfzInstrument, SfzSampler};
#[cfg(target_os = "windows")]
pub use crate::wasapi_out::{AudioBackendInfo, AudioOutputMode};
use anyhow::{Context, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use crossbeam_channel::{unbounded, Receiver, Sender};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

#[cfg(not(target_os = "windows"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AudioOutputMode {
    SharedLowLatency,
    Exclusive,
}

#[cfg(not(target_os = "windows"))]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioBackendInfo {
    pub mode: AudioOutputMode,
    pub backend_label: String,
    pub device_name: String,
    pub sample_rate: u32,
    pub buffer_frames: u32,
    pub latency_ms: f32,
    pub is_bluetooth: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BankInfo {
    pub id: String,
    pub name: String,
    pub kind: String, // "sfz" | "sf2"
    pub path: String,
    pub presets: Vec<Sf2PresetInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineStatus {
    pub sample_rate: u32,
    pub piano_ready: bool,
    pub status_message: String,
    pub banks_version: u64,
    pub is_playing: bool,
    pub current_beat: f64,
    pub peak_l: f32,
    pub peak_r: f32,
    pub sounding_notes: Vec<u8>,
    pub audio_mode: AudioOutputMode,
    pub audio_backend: String,
    pub audio_device: String,
    pub buffer_frames: u32,
    pub output_latency_ms: f32,
    pub is_bluetooth: bool,
}

#[inline]
fn sf2_channel(track_idx: usize) -> i32 {
    // Skip General MIDI percussion channel 9 for melodic tracks
    let ch = if track_idx >= 9 { track_idx + 1 } else { track_idx };
    (ch % 16) as i32
}

pub enum EngineCmd {
    NoteOn {
        track_idx: usize,
        pitch: u8,
        velocity: u8,
    },
    NoteOff {
        track_idx: usize,
        pitch: u8,
    },
    TriggerChord {
        track_idx: usize,
        notes: [(u8, u8); 12],
        count: u8,
        arp_step_ms: f32,
    },
    ReleaseChord {
        track_idx: usize,
    },
    SetSustain {
        track_idx: usize,
        down: bool,
    },
    SetSoftPedal {
        track_idx: usize,
        down: bool,
    },
    SetPitchBend {
        track_idx: usize,
        value: u16,
    },
    AllNotesOff,
    SetTrackInstrument {
        track_idx: usize,
        instrument: TrackInstrument,
    },
    RegisterSfz {
        id: String,
        inst: Arc<SfzInstrument>,
    },
    RegisterSf2 {
        bank: Sf2Bank,
    },
    SetDsp(DspParams),
    SyncProject {
        project: ProjectData,
        events: Vec<TimedSeqEvent>,
    },
    Play,
    Pause,
    Stop,
    Seek(f64),
}

struct SharedPlayhead {
    is_playing: AtomicBool,
    beat_bits: AtomicU64,
    peak_l_bits: AtomicU32,
    peak_r_bits: AtomicU32,
    notes_lo: AtomicU64,
    notes_hi: AtomicU64,
}

impl SharedPlayhead {
    fn new() -> Self {
        Self {
            is_playing: AtomicBool::new(false),
            beat_bits: AtomicU64::new(0.0f64.to_bits()),
            peak_l_bits: AtomicU32::new(0.0f32.to_bits()),
            peak_r_bits: AtomicU32::new(0.0f32.to_bits()),
            notes_lo: AtomicU64::new(0),
            notes_hi: AtomicU64::new(0),
        }
    }

    fn set_notes(&self, counts: &[u16; 128]) {
        let mut lo = 0u64;
        let mut hi = 0u64;
        for (i, &c) in counts.iter().enumerate() {
            if c > 0 {
                if i < 64 {
                    lo |= 1u64 << i;
                } else {
                    hi |= 1u64 << (i - 64);
                }
            }
        }
        self.notes_lo.store(lo, Ordering::Relaxed);
        self.notes_hi.store(hi, Ordering::Relaxed);
    }

    fn get_sounding_notes(&self) -> Vec<u8> {
        let lo = self.notes_lo.load(Ordering::Relaxed);
        let hi = self.notes_hi.load(Ordering::Relaxed);
        let mut out = Vec::new();
        for i in 0..64 {
            if (lo & (1u64 << i)) != 0 {
                out.push(i as u8);
            }
        }
        for i in 0..64 {
            if (hi & (1u64 << i)) != 0 {
                out.push((i + 64) as u8);
            }
        }
        out
    }

    fn set_beat(&self, b: f64) {
        self.beat_bits.store(b.to_bits(), Ordering::Relaxed);
    }

    fn get_beat(&self) -> f64 {
        f64::from_bits(self.beat_bits.load(Ordering::Relaxed))
    }

    fn set_peaks(&self, l: f32, r: f32) {
        self.peak_l_bits.store(l.to_bits(), Ordering::Relaxed);
        self.peak_r_bits.store(r.to_bits(), Ordering::Relaxed);
    }

    fn get_peaks(&self) -> (f32, f32) {
        (
            f32::from_bits(self.peak_l_bits.load(Ordering::Relaxed)),
            f32::from_bits(self.peak_r_bits.load(Ordering::Relaxed)),
        )
    }
}

struct MetronomeVoice {
    active: bool,
    phase: f32,
    freq: f32,
    env: f32,
    decay: f32,
    gain: f32,
}

impl MetronomeVoice {
    fn new() -> Self {
        Self {
            active: false,
            phase: 0.0,
            freq: 1000.0,
            env: 0.0,
            decay: 0.992,
            gain: 0.25,
        }
    }

    fn trigger(&mut self, accented: bool, sample_rate: f32) {
        self.active = true;
        self.phase = 0.0;
        self.freq = if accented { 1420.0 } else { 960.0 };
        self.env = 1.0;
        self.decay = (0.001f32).powf(1.0 / (0.045 * sample_rate));
        self.gain = if accented { 0.24 } else { 0.15 };
    }

    #[inline]
    fn next_sample(&mut self, sample_rate: f32) -> f32 {
        if !self.active {
            return 0.0;
        }
        let s = (self.phase * std::f32::consts::TAU).sin() * self.env * self.gain;
        self.phase += self.freq / sample_rate;
        if self.phase >= 1.0 {
            self.phase -= 1.0;
        }
        self.env *= self.decay;
        if self.env < 0.001 {
            self.active = false;
        }
        s
    }
}

#[allow(dead_code)]
enum GcGarbage {
    Project(ProjectData, Vec<TimedSeqEvent>),
    Sfz(Arc<SfzInstrument>),
}

#[cfg(target_os = "windows")]
fn boost_audio_thread_priority() {
    #[link(name = "avrt")]
    extern "system" {
        fn AvSetMmThreadCharacteristicsW(task_name: *const u16, task_index: *mut u32) -> isize;
    }
    // UTF-16 null-terminated "Pro Audio"
    const PRO_AUDIO: [u16; 10] = [
        b'P' as u16,
        b'r' as u16,
        b'o' as u16,
        b' ' as u16,
        b'A' as u16,
        b'u' as u16,
        b'd' as u16,
        b'i' as u16,
        b'o' as u16,
        0,
    ];
    let mut task_idx: u32 = 0;
    unsafe {
        let _ = AvSetMmThreadCharacteristicsW(PRO_AUDIO.as_ptr(), &mut task_idx);
    }
}

#[cfg(not(target_os = "windows"))]
fn boost_audio_thread_priority() {}

#[derive(Clone, Copy)]
struct PendingArpNote {
    track_idx: usize,
    pitch: u8,
    velocity: u8,
    samples_remaining: usize,
}

struct AudioCore {
    sample_rate: f32,
    sfz_catalog: HashMap<String, Arc<SfzInstrument>>,
    /// Per-track SFZ samplers (allowing independent felt/sustain per track)
    sfz_samplers: Vec<SfzSampler>,
    sfz_smoothed_gains: Vec<f32>,
    sf2_banks: HashMap<String, Sf2Bank>,
    tracks: Vec<TrackConfig>,
    dsp: MasterDsp,
    project: ProjectData,
    events: Vec<TimedSeqEvent>,
    next_event_idx: usize,
    is_playing: bool,
    current_beat: f64,
    last_metronome_beat: i64,
    metronome: MetronomeVoice,
    active_counts: [u16; 128],
    live_active_notes: Vec<[u16; 128]>,
    seq_active_notes: Vec<[u16; 128]>,
    chord_active_track: Option<usize>,
    chord_active_pitches: [u8; 16],
    chord_active_len: usize,
    pending_arp: [PendingArpNote; 16],
    pending_arp_len: usize,
    gc_tx: Option<Sender<GcGarbage>>,
}

impl AudioCore {
    fn new(sample_rate: f32, gc_tx: Option<Sender<GcGarbage>>) -> Self {
        let project = ProjectData::default();
        let tracks = project.tracks.clone();
        let init_cap = tracks.len().max(4);
        let mut sfz_samplers = Vec::with_capacity(init_cap);
        let mut sfz_smoothed_gains = Vec::with_capacity(init_cap);
        let mut live_active_notes = Vec::with_capacity(init_cap);
        let mut seq_active_notes = Vec::with_capacity(init_cap);
        for i in 0..init_cap {
            sfz_samplers.push(SfzSampler::new(sample_rate));
            sfz_smoothed_gains.push(tracks.get(i).map(|t| t.volume).unwrap_or(1.0));
            live_active_notes.push([0u16; 128]);
            seq_active_notes.push([0u16; 128]);
        }

        Self {
            sample_rate,
            sfz_catalog: HashMap::new(),
            sfz_samplers,
            sfz_smoothed_gains,
            sf2_banks: HashMap::new(),
            tracks,
            dsp: MasterDsp::new(sample_rate),
            project,
            events: Vec::new(),
            next_event_idx: 0,
            is_playing: false,
            current_beat: 0.0,
            last_metronome_beat: -1,
            metronome: MetronomeVoice::new(),
            active_counts: [0; 128],
            live_active_notes,
            seq_active_notes,
            chord_active_track: None,
            chord_active_pitches: [0; 16],
            chord_active_len: 0,
            pending_arp: [PendingArpNote {
                track_idx: 0,
                pitch: 0,
                velocity: 0,
                samples_remaining: 0,
            }; 16],
            pending_arp_len: 0,
            gc_tx,
        }
    }

    #[cfg(target_os = "windows")]
    fn update_sample_rate(&mut self, new_sr: f32) {
        if (self.sample_rate - new_sr).abs() <= 1.0 {
            return;
        }
        self.sample_rate = new_sr;
        for s in &mut self.sfz_samplers {
            s.set_sample_rate(new_sr);
        }
        let saved_params = self.dsp.params;
        self.dsp = MasterDsp::new(new_sr);
        self.dsp.params = saved_params;
    }

    fn ensure_track_slots(&mut self, track_idx: usize) {
        while self.tracks.len() <= track_idx {
            let idx = self.tracks.len();
            self.tracks.push(TrackConfig {
                id: format!("track-{}", idx),
                name: format!("轨道 {}", idx + 1),
                instrument: TrackInstrument::Sfz {
                    bank_id: "builtin-salamander".to_string(),
                    felt: 0.0,
                },
                volume: 1.0,
                pan: 0.0,
                mute: false,
                solo: false,
                color: "#e8b452".to_string(),
            });
        }
        while self.sfz_samplers.len() <= track_idx {
            self.sfz_samplers.push(SfzSampler::new(self.sample_rate));
        }
        while self.sfz_smoothed_gains.len() <= track_idx {
            let v = self
                .tracks
                .get(self.sfz_smoothed_gains.len())
                .map(|t| t.volume)
                .unwrap_or(1.0);
            self.sfz_smoothed_gains.push(v);
        }
        while self.live_active_notes.len() <= track_idx {
            self.live_active_notes.push([0u16; 128]);
        }
        while self.seq_active_notes.len() <= track_idx {
            self.seq_active_notes.push([0u16; 128]);
        }
    }

    fn apply_track_instrument(&mut self, track_idx: usize, inst: TrackInstrument) {
        self.ensure_track_slots(track_idx);

        self.tracks[track_idx].instrument = inst.clone();
        match inst {
            TrackInstrument::Sfz { bank_id, felt } => {
                if let Some(sfz) = self.sfz_catalog.get(&bank_id) {
                    let sampler = &mut self.sfz_samplers[track_idx];
                    if sampler.instrument_name().as_deref() != Some(sfz.name.as_str()) {
                        if let Some(old_inst) = sampler.set_instrument(sfz.clone()) {
                            if let Some(ref tx) = self.gc_tx {
                                let _ = tx.send(GcGarbage::Sfz(old_inst));
                            }
                        }
                    }
                    sampler.felt_amount = felt.clamp(0.0, 1.0);
                }
            }
            TrackInstrument::Sf2 {
                bank_id,
                bank,
                program,
                ..
            } => {
                let vol = self.tracks[track_idx].volume;
                let pan = self.tracks[track_idx].pan;
                if let Some(sf2) = self.sf2_banks.get_mut(&bank_id) {
                    let ch = sf2_channel(track_idx);
                    sf2.set_channel_preset(ch, bank, program);
                    sf2.set_channel_mix(ch, vol, pan);
                }
            }
        }
    }

    fn stop_track_notes(&mut self, track_idx: usize) {
        if self.chord_active_track == Some(track_idx) {
            self.pending_arp_len = 0;
            self.chord_active_len = 0;
            self.chord_active_track = None;
        }
        if let Some(counts) = self.live_active_notes.get_mut(track_idx) {
            for (pitch, c) in counts.iter_mut().enumerate() {
                if *c > 0 {
                    self.active_counts[pitch] = self.active_counts[pitch].saturating_sub(*c);
                    *c = 0;
                }
            }
        }
        if let Some(counts) = self.seq_active_notes.get_mut(track_idx) {
            for (pitch, c) in counts.iter_mut().enumerate() {
                if *c > 0 {
                    self.active_counts[pitch] = self.active_counts[pitch].saturating_sub(*c);
                    *c = 0;
                }
            }
        }
        if let Some(track) = self.tracks.get(track_idx) {
            match &track.instrument {
                TrackInstrument::Sfz { .. } => {
                    if let Some(s) = self.sfz_samplers.get_mut(track_idx) {
                        s.fast_release_all();
                    }
                }
                TrackInstrument::Sf2 { bank_id, .. } => {
                    if let Some(sf2) = self.sf2_banks.get_mut(bank_id) {
                        sf2.silence_channel(sf2_channel(track_idx));
                    }
                }
            }
        }
    }

    fn handle_cmd(&mut self, cmd: EngineCmd) {
        match cmd {
            EngineCmd::NoteOn {
                track_idx,
                pitch,
                velocity,
            } => self.trigger_note_on(track_idx, pitch, velocity, false),
            EngineCmd::NoteOff { track_idx, pitch } => {
                self.trigger_note_off(track_idx, pitch, false)
            }
            EngineCmd::TriggerChord {
                track_idx,
                notes,
                count,
                arp_step_ms,
            } => self.trigger_chord(track_idx, &notes[..(count as usize).min(notes.len())], arp_step_ms),
            EngineCmd::ReleaseChord { track_idx: _ } => self.release_active_chord(),
            EngineCmd::SetSustain { track_idx, down } => self.trigger_sustain(track_idx, down),
            EngineCmd::SetSoftPedal { track_idx, down } => self.trigger_soft_pedal(track_idx, down),
            EngineCmd::SetPitchBend { track_idx, value } => self.trigger_pitch_bend(track_idx, value),
            EngineCmd::AllNotesOff => {
                for s in &mut self.sfz_samplers {
                    s.set_soft_pedal(false);
                    s.set_pitch_bend(0.0);
                }
                self.fast_release_all();
            }
            EngineCmd::SetTrackInstrument {
                track_idx,
                instrument,
            } => {
                // Only updating Felt slider on the same SFZ bank should NOT interrupt held notes
                let only_felt_changed = matches!(
                    (
                        self.tracks.get(track_idx).map(|t| &t.instrument),
                        &instrument
                    ),
                    (
                        Some(TrackInstrument::Sfz { bank_id: old_id, .. }),
                        TrackInstrument::Sfz { bank_id: new_id, .. }
                    ) if old_id == new_id
                );
                if !only_felt_changed {
                    self.stop_track_notes(track_idx);
                }
                self.apply_track_instrument(track_idx, instrument);
            }
            EngineCmd::RegisterSfz { id, inst } => {
                self.sfz_catalog.insert(id.clone(), inst);
                for idx in 0..self.tracks.len() {
                    if let TrackInstrument::Sfz { ref bank_id, .. } = self.tracks[idx].instrument {
                        if *bank_id == id {
                            let inst_clone = self.tracks[idx].instrument.clone();
                            self.apply_track_instrument(idx, inst_clone);
                        }
                    }
                }
            }
            EngineCmd::RegisterSf2 { bank } => {
                let id = bank.id.clone();
                self.sf2_banks.insert(id.clone(), bank);
                for idx in 0..self.tracks.len() {
                    if let TrackInstrument::Sf2 { ref bank_id, .. } = self.tracks[idx].instrument {
                        if *bank_id == id {
                            let inst_clone = self.tracks[idx].instrument.clone();
                            self.apply_track_instrument(idx, inst_clone);
                        }
                    }
                }
            }
            EngineCmd::SetDsp(params) => {
                self.dsp.params = params;
            }
            EngineCmd::SyncProject { project, events } => {
                let old_any_solo = self.tracks.iter().any(|t| t.solo);
                let new_any_solo = project.tracks.iter().any(|t| t.solo);
                let track_audible = |tc: &TrackConfig, any_solo: bool| -> bool {
                    if any_solo {
                        tc.solo && !tc.mute
                    } else {
                        !tc.mute
                    }
                };

                // Stop notes on tracks removed when deleting tracks
                if self.tracks.len() > project.tracks.len() {
                    for idx in project.tracks.len()..self.tracks.len() {
                        self.stop_track_notes(idx);
                    }
                    self.tracks.truncate(project.tracks.len());
                    self.sfz_samplers.truncate(project.tracks.len());
                    self.sfz_smoothed_gains.truncate(project.tracks.len());
                    self.live_active_notes.truncate(project.tracks.len());
                    self.seq_active_notes.truncate(project.tracks.len());
                }

                // Keep track instruments & audibility synced
                for (idx, tc) in project.tracks.iter().enumerate() {
                    let was_audible = self
                        .tracks
                        .get(idx)
                        .map(|old| track_audible(old, old_any_solo))
                        .unwrap_or(true);
                    let now_audible = track_audible(tc, new_any_solo);
                    if was_audible && !now_audible {
                        self.stop_track_notes(idx);
                    }

                    let changed = self
                        .tracks
                        .get(idx)
                        .map(|old| old.instrument != tc.instrument)
                        .unwrap_or(true);
                    let only_felt = matches!(
                        (self.tracks.get(idx).map(|old| &old.instrument), &tc.instrument),
                        (
                            Some(TrackInstrument::Sfz { bank_id: old_id, .. }),
                            TrackInstrument::Sfz { bank_id: new_id, .. }
                        ) if old_id == new_id
                    );
                    let uninitialized_sfz = matches!(tc.instrument, TrackInstrument::Sfz { .. })
                        && self
                            .sfz_samplers
                            .get(idx)
                            .and_then(|s| s.instrument_name())
                            .is_none();

                    if changed && !only_felt {
                        self.stop_track_notes(idx);
                    }
                    if changed || uninitialized_sfz {
                        self.apply_track_instrument(idx, tc.instrument.clone());
                    }
                    self.ensure_track_slots(idx);
                    if self.tracks[idx] != *tc {
                        self.tracks[idx] = tc.clone();
                    }

                    if let TrackInstrument::Sf2 { ref bank_id, .. } = tc.instrument {
                        if let Some(sf2) = self.sf2_banks.get_mut(bank_id) {
                            sf2.set_channel_mix(sf2_channel(idx), tc.volume, tc.pan);
                        }
                    }
                }
                let old_proj = std::mem::replace(&mut self.project, project);
                let old_events = std::mem::replace(&mut self.events, events);
                if let Some(ref tx) = self.gc_tx {
                    let _ = tx.send(GcGarbage::Project(old_proj, old_events));
                }
                self.realign_event_cursor();
                if self.is_playing
                    && self
                        .seq_active_notes
                        .iter()
                        .any(|counts| counts.iter().any(|&c| c > 0))
                {
                    self.reconcile_seq_active_notes();
                }
            }
            EngineCmd::Play => {
                self.realign_event_cursor();
                self.last_metronome_beat = (self.current_beat.floor() as i64) - 1;
                self.is_playing = true;
            }
            EngineCmd::Pause => {
                self.is_playing = false;
                self.fast_release_all();
            }
            EngineCmd::Stop => {
                self.is_playing = false;
                self.current_beat = 0.0;
                self.next_event_idx = 0;
                self.last_metronome_beat = -1;
                self.fast_release_all();
            }
            EngineCmd::Seek(beat) => {
                self.fast_release_all();
                self.current_beat = beat.max(0.0);
                self.realign_event_cursor();
                self.last_metronome_beat = (self.current_beat.floor() as i64) - 1;
            }
        }
    }

    fn realign_event_cursor(&mut self) {
        self.next_event_idx = self
            .events
            .partition_point(|e| e.beat < self.current_beat - 1e-6);
    }

    /// Release any sequencer-triggered notes whose NoteOff vanished or moved behind the playhead during live editing.
    fn reconcile_seq_active_notes(&mut self) {
        let any_solo = self.project.tracks.iter().any(|t| t.solo);
        let beat = self.current_beat;
        let track_count = self.seq_active_notes.len();

        for t_idx in 0..track_count {
            let audible = self
                .project
                .tracks
                .get(t_idx)
                .map(|t| if any_solo { t.solo && !t.mute } else { !t.mute })
                .unwrap_or(false);

            for pitch in 0..128usize {
                let cur = self.seq_active_notes[t_idx][pitch];
                if cur == 0 {
                    continue;
                }
                let expected: u16 = if audible {
                    self.project
                        .notes
                        .iter()
                        .filter(|n| {
                            n.track_idx == t_idx
                                && n.pitch as usize == pitch
                                && n.start_beat <= beat + 1e-6
                                && (n.start_beat + n.duration_beats.max(0.02)) > beat + 1e-6
                        })
                        .count()
                        .min(u16::MAX as usize) as u16
                } else {
                    0
                };
                if cur > expected {
                    let drop_n = cur - expected;
                    for _ in 0..drop_n {
                        self.trigger_note_off(t_idx, pitch as u8, true);
                    }
                }
            }
        }
    }

    fn trigger_note_on(&mut self, track_idx: usize, pitch: u8, velocity: u8, from_seq: bool) {
        let Some(track) = self.tracks.get(track_idx) else {
            return;
        };
        if (pitch as usize) < 128 {
            self.active_counts[pitch as usize] =
                self.active_counts[pitch as usize].saturating_add(1);
            let counts = if from_seq {
                &mut self.seq_active_notes
            } else {
                &mut self.live_active_notes
            };
            if let Some(tc) = counts.get_mut(track_idx) {
                tc[pitch as usize] = tc[pitch as usize].saturating_add(1);
            }
        }
        // Keep pure velocity so velocity-layer sampling & hammer tone stay true to MIDI dynamics;
        // track volume is applied cleanly at the output mix stage.
        let clean_vel = velocity.clamp(1, 127);
        match &track.instrument {
            TrackInstrument::Sfz { .. } => {
                if let Some(s) = self.sfz_samplers.get_mut(track_idx) {
                    s.note_on(pitch, clean_vel);
                }
            }
            TrackInstrument::Sf2 { bank_id, .. } => {
                if let Some(sf2) = self.sf2_banks.get_mut(bank_id) {
                    sf2.note_on(sf2_channel(track_idx), pitch as i32, clean_vel as i32);
                }
            }
        }
    }

    fn trigger_note_off(&mut self, track_idx: usize, pitch: u8, from_seq: bool) {
        if (pitch as usize) < 128 {
            let counts = if from_seq {
                &mut self.seq_active_notes
            } else {
                &mut self.live_active_notes
            };
            if let Some(tc) = counts.get_mut(track_idx) {
                if tc[pitch as usize] > 0 {
                    tc[pitch as usize] -= 1;
                    self.active_counts[pitch as usize] =
                        self.active_counts[pitch as usize].saturating_sub(1);
                }
            }
        }
        let Some(track) = self.tracks.get(track_idx) else {
            return;
        };
        match &track.instrument {
            TrackInstrument::Sfz { .. } => {
                if let Some(s) = self.sfz_samplers.get_mut(track_idx) {
                    s.note_off(pitch);
                }
            }
            TrackInstrument::Sf2 { bank_id, .. } => {
                if let Some(sf2) = self.sf2_banks.get_mut(bank_id) {
                    sf2.note_off(sf2_channel(track_idx), pitch as i32);
                }
            }
        }
    }

    fn trigger_sustain(&mut self, track_idx: usize, down: bool) {
        let Some(track) = self.tracks.get(track_idx) else {
            return;
        };
        match &track.instrument {
            TrackInstrument::Sfz { .. } => {
                if let Some(s) = self.sfz_samplers.get_mut(track_idx) {
                    s.set_sustain(down);
                }
            }
            TrackInstrument::Sf2 { bank_id, .. } => {
                if let Some(sf2) = self.sf2_banks.get_mut(bank_id) {
                    sf2.set_sustain(sf2_channel(track_idx), down);
                }
            }
        }
    }

    fn trigger_soft_pedal(&mut self, track_idx: usize, down: bool) {
        let Some(track) = self.tracks.get(track_idx) else {
            return;
        };
        match &track.instrument {
            TrackInstrument::Sfz { .. } => {
                if let Some(s) = self.sfz_samplers.get_mut(track_idx) {
                    s.set_soft_pedal(down);
                }
            }
            TrackInstrument::Sf2 { bank_id, .. } => {
                if let Some(sf2) = self.sf2_banks.get_mut(bank_id) {
                    sf2.set_soft_pedal(sf2_channel(track_idx), down);
                }
            }
        }
    }

    fn trigger_pitch_bend(&mut self, track_idx: usize, value: u16) {
        let Some(track) = self.tracks.get(track_idx) else {
            return;
        };
        let clamped = value.min(16383);
        match &track.instrument {
            TrackInstrument::Sfz { .. } => {
                if let Some(s) = self.sfz_samplers.get_mut(track_idx) {
                    let semitones = ((clamped as f32 - 8192.0) / 8192.0) * 2.0;
                    s.set_pitch_bend(semitones);
                }
            }
            TrackInstrument::Sf2 { bank_id, .. } => {
                if let Some(sf2) = self.sf2_banks.get_mut(bank_id) {
                    sf2.set_pitch_bend(sf2_channel(track_idx), clamped as i32);
                }
            }
        }
    }

    fn release_active_chord(&mut self) {
        self.pending_arp_len = 0;
        if let Some(track_idx) = self.chord_active_track.take() {
            let n = self.chord_active_len;
            self.chord_active_len = 0;
            for i in 0..n {
                let p = self.chord_active_pitches[i];
                self.trigger_note_off(track_idx, p, false);
            }
        } else {
            self.chord_active_len = 0;
        }
    }

    fn trigger_chord(&mut self, track_idx: usize, notes: &[(u8, u8)], arp_step_ms: f32) {
        self.release_active_chord();
        if notes.is_empty() {
            return;
        }
        self.chord_active_track = Some(track_idx);
        let step_samples = if arp_step_ms > 0.0 {
            ((arp_step_ms * self.sample_rate) / 1000.0).round().max(1.0) as usize
        } else {
            0
        };

        for (idx, &(pitch, velocity)) in notes.iter().enumerate() {
            if step_samples == 0 || idx == 0 {
                self.trigger_note_on(track_idx, pitch, velocity, false);
                if self.chord_active_len < self.chord_active_pitches.len() {
                    self.chord_active_pitches[self.chord_active_len] = pitch;
                    self.chord_active_len += 1;
                }
            } else if self.pending_arp_len < self.pending_arp.len() {
                self.pending_arp[self.pending_arp_len] = PendingArpNote {
                    track_idx,
                    pitch,
                    velocity,
                    samples_remaining: idx * step_samples,
                };
                self.pending_arp_len += 1;
            }
        }
    }

    fn clear_all_note_counts(&mut self) {
        self.pending_arp_len = 0;
        self.chord_active_len = 0;
        self.chord_active_track = None;
        self.active_counts = [0; 128];
        for tc in &mut self.live_active_notes {
            *tc = [0u16; 128];
        }
        for tc in &mut self.seq_active_notes {
            *tc = [0u16; 128];
        }
    }

    fn fast_release_all(&mut self) {
        self.clear_all_note_counts();
        for s in &mut self.sfz_samplers {
            s.fast_release_all();
        }
        for sf2 in self.sf2_banks.values_mut() {
            sf2.all_notes_off();
        }
    }

    fn release_all_naturally(&mut self) {
        self.clear_all_note_counts();
        for s in &mut self.sfz_samplers {
            s.release_all_naturally();
        }
        for sf2 in self.sf2_banks.values_mut() {
            sf2.all_notes_off();
        }
    }

    fn render_buffer(
        &mut self,
        frames: usize,
        out_l: &mut [f32],
        out_r: &mut [f32],
        cmd_rx: Option<&Receiver<EngineCmd>>,
    ) {
        out_l[..frames].fill(0.0);
        out_r[..frames].fill(0.0);

        // Process audio in 64-sample sub-blocks (~1.3ms @ 48kHz) so live NoteOn commands
        // and block-based SFZ/SF2 rendering stay both ultra-responsive and CPU-efficient.
        let mut offset = 0;
        let mut sf2_tmp_l = [0.0f32; 64];
        let mut sf2_tmp_r = [0.0f32; 64];

        while offset < frames {
            if let Some(rx) = cmd_rx {
                while let Ok(cmd) = rx.try_recv() {
                    self.handle_cmd(cmd);
                }
            }

            let chunk = (frames - offset).min(64);
            let beats_per_sample = (self.project.bpm.max(20.0) / 60.0) / (self.sample_rate as f64);

            // Exact sample-accurate sub-slicing inside this 64-sample chunk:
            // when no sequencer/metronome/loop/arpeggio boundary falls inside `chunk`, renders all 64 samples in one block!
            let mut sub_off = 0;
            while sub_off < chunk {
                let mut sub = chunk - sub_off;

                // 0. Fire any sample-accurate pending chord arpeggio notes due now
                if self.pending_arp_len > 0 {
                    let mut i = 0;
                    while i < self.pending_arp_len {
                        if self.pending_arp[i].samples_remaining == 0 {
                            let ev = self.pending_arp[i];
                            // Compact preserving order
                            for j in i..(self.pending_arp_len - 1) {
                                self.pending_arp[j] = self.pending_arp[j + 1];
                            }
                            self.pending_arp_len -= 1;
                            self.trigger_note_on(ev.track_idx, ev.pitch, ev.velocity, false);
                            if self.chord_active_len < self.chord_active_pitches.len() {
                                self.chord_active_pitches[self.chord_active_len] = ev.pitch;
                                self.chord_active_len += 1;
                            }
                        } else {
                            sub = sub.min(self.pending_arp[i].samples_remaining);
                            i += 1;
                        }
                    }
                }

                if self.is_playing {
                    // 1. Fire any sequencer events due at current_beat
                    while self.next_event_idx < self.events.len() {
                        let ev = self.events[self.next_event_idx];
                        if ev.beat <= self.current_beat + 1e-6 {
                            match ev.action {
                                SeqAction::NoteOn {
                                    track_idx,
                                    pitch,
                                    velocity,
                                } => self.trigger_note_on(track_idx, pitch, velocity, true),
                                SeqAction::NoteOff { track_idx, pitch } => {
                                    self.trigger_note_off(track_idx, pitch, true)
                                }
                                SeqAction::Pedal { track_idx, down } => {
                                    self.trigger_sustain(track_idx, down)
                                }
                            }
                            self.next_event_idx += 1;
                        } else {
                            break;
                        }
                    }

                    // 2. Fire metronome if beat boundary reached
                    if self.project.metronome_enabled {
                        let b_int = self.current_beat.floor() as i64;
                        if b_int > self.last_metronome_beat {
                            self.last_metronome_beat = b_int;
                            let bpb = self.project.beats_per_bar.max(1) as i64;
                            self.metronome.trigger(b_int % bpb == 0, self.sample_rate);
                        }
                    }

                    // 3. Find earliest upcoming beat boundary within `sub` samples
                    let mut next_boundary = if self.project.loop_enabled
                        && self.project.loop_end > self.project.loop_start
                    {
                        self.project.loop_end
                    } else {
                        self.project.total_beats
                    };
                    if self.next_event_idx < self.events.len() {
                        next_boundary = next_boundary.min(self.events[self.next_event_idx].beat);
                    }
                    if self.project.metronome_enabled {
                        let next_met = (self.last_metronome_beat + 1) as f64;
                        if next_met > self.current_beat {
                            next_boundary = next_boundary.min(next_met);
                        }
                    }

                    if beats_per_sample > 0.0 {
                        let delta_beats = next_boundary - self.current_beat;
                        if delta_beats <= 0.0 {
                            sub = 1;
                        } else {
                            let samples_to_boundary = (delta_beats / beats_per_sample).ceil() as usize;
                            sub = sub.min(samples_to_boundary.max(1));
                        }
                    }
                }

                // 4. Render all active SFZ samplers in cache-friendly block mode
                let slice_start = offset + sub_off;
                let slice_end = slice_start + sub;
                for (t_idx, sampler) in self.sfz_samplers.iter_mut().enumerate() {
                    let (target_vol, pan) = self
                        .tracks
                        .get(t_idx)
                        .map(|t| (t.volume.clamp(0.0, 1.5), t.pan.clamp(-1.0, 1.0)))
                        .unwrap_or((1.0, 0.0));
                    let pan_l = (1.0 - pan).min(1.0);
                    let pan_r = (1.0 + pan).min(1.0);
                    if let Some(g) = self.sfz_smoothed_gains.get_mut(t_idx) {
                        sampler.render_block(
                            sub,
                            &mut out_l[slice_start..slice_end],
                            &mut out_r[slice_start..slice_end],
                            pan_l,
                            pan_r,
                            target_vol,
                            g,
                        );
                    }
                }

                // 5. Render metronome only while click envelope is active
                if self.metronome.active {
                    for i in slice_start..slice_end {
                        let met = self.metronome.next_sample(self.sample_rate);
                        out_l[i] += met;
                        out_r[i] += met;
                    }
                }

                // 6. Advance transport & handle loop/end boundaries
                if self.is_playing {
                    self.current_beat += beats_per_sample * (sub as f64);
                    if self.project.loop_enabled && self.project.loop_end > self.project.loop_start
                    {
                        if self.current_beat >= self.project.loop_end {
                            self.fast_release_all();
                            self.current_beat = self.project.loop_start;
                            self.realign_event_cursor();
                            self.last_metronome_beat = (self.current_beat.floor() as i64) - 1;
                        }
                    } else if self.current_beat >= self.project.total_beats {
                        self.is_playing = false;
                        self.current_beat = 0.0;
                        self.next_event_idx = 0;
                        self.last_metronome_beat = -1;
                        self.release_all_naturally();
                    }
                }

                // Advance pending chord arpeggio sample timers
                if self.pending_arp_len > 0 {
                    for i in 0..self.pending_arp_len {
                        self.pending_arp[i].samples_remaining =
                            self.pending_arp[i].samples_remaining.saturating_sub(sub);
                    }
                }

                sub_off += sub;
            }

            // Render SF2 banks for this chunk (skips sleeping/silent banks automatically)
            for sf2 in self.sf2_banks.values_mut() {
                if sf2.render_block(&mut sf2_tmp_l[..chunk], &mut sf2_tmp_r[..chunk]) {
                    for i in 0..chunk {
                        out_l[offset + i] += sf2_tmp_l[i] * 0.85;
                        out_r[offset + i] += sf2_tmp_r[i] * 0.85;
                    }
                }
            }

            offset += chunk;
        }

        // Master Studio DSP chain (block-processed with cached filter coefficients)
        let any_sustain = self.sfz_samplers.iter().any(|s| s.is_sustain_active());
        self.dsp
            .process_block(frames, &mut out_l[..frames], &mut out_r[..frames], any_sustain);
    }
}

type ModeSwitchReq = (
    AudioOutputMode,
    std::sync::mpsc::SyncSender<std::result::Result<AudioBackendInfo, String>>,
);

pub struct AudioEngine {
    pub sample_rate: u32,
    tx: Sender<EngineCmd>,
    playhead: Arc<SharedPlayhead>,
    backend_info: Arc<RwLock<AudioBackendInfo>>,
    mode_switch_tx: Option<Sender<ModeSwitchReq>>,
    stream_stop_flag: Arc<AtomicBool>,
    pub banks: Arc<RwLock<Vec<BankInfo>>>,
    banks_version: Arc<AtomicU64>,
    pub piano_ready: Arc<AtomicBool>,
    pub status_message: Arc<RwLock<String>>,
    sfz_cache: Arc<RwLock<HashMap<String, Arc<SfzInstrument>>>>,
    sf2_paths: Arc<RwLock<HashMap<String, PathBuf>>>,
    dsp_params: Arc<RwLock<DspParams>>,
}

impl AudioEngine {
    pub fn start(resource_dir: PathBuf) -> Result<Self> {
        let (tx, rx): (Sender<EngineCmd>, Receiver<EngineCmd>) = unbounded();
        let (gc_tx, gc_rx): (Sender<GcGarbage>, Receiver<GcGarbage>) = unbounded();
        std::thread::spawn(move || {
            while let Ok(item) = gc_rx.recv() {
                drop(item);
            }
        });

        let playhead = Arc::new(SharedPlayhead::new());
        let ph_clone = playhead.clone();
        let stream_stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = stream_stop_flag.clone();
        let (mode_tx, mode_rx): (Sender<ModeSwitchReq>, Receiver<ModeSwitchReq>) = unbounded();

        let (init_tx, init_rx) =
            std::sync::mpsc::sync_channel::<Result<(AudioBackendInfo, bool)>>(1);

        let backend_info = Arc::new(RwLock::new(AudioBackendInfo {
            mode: AudioOutputMode::SharedLowLatency,
            backend_label: "初始化中".to_string(),
            device_name: "默认音频设备".to_string(),
            sample_rate: 48000,
            buffer_frames: 480,
            latency_ms: 10.0,
            is_bluetooth: false,
        }));
        let bi_clone = backend_info.clone();

        // Dedicated real-time audio output thread:
        // Windows: native IAudioClient3 shared low-latency + hot-switchable WASAPI Exclusive Mode
        // Fallback: cpal stream if IAudioClient3 is unavailable on legacy drivers
        std::thread::spawn(move || {
            #[cfg(target_os = "windows")]
            {
                let _com = crate::wasapi_out::ComGuard::init();
                if let Ok(mut current_stream) =
                    crate::wasapi_out::prepare_stream(AudioOutputMode::SharedLowLatency)
                {
                    let init_info = current_stream.info.clone();
                    *bi_clone.write() = init_info.clone();
                    let _ = init_tx.send(Ok((init_info.clone(), true)));

                    let mut core = AudioCore::new(init_info.sample_rate as f32, Some(gc_tx));

                    loop {
                        let _ = crate::wasapi_out::run_stream_loop(
                            current_stream,
                            &stop_clone,
                            |frames, l, r| {
                                core.render_buffer(frames, l, r, Some(&rx));
                                ph_clone
                                    .is_playing
                                    .store(core.is_playing, Ordering::Relaxed);
                                ph_clone.set_beat(core.current_beat);
                                ph_clone.set_peaks(core.dsp.peak_l, core.dsp.peak_r);
                                ph_clone.set_notes(&core.active_counts);
                            },
                        );

                        stop_clone.store(false, Ordering::SeqCst);

                        // Handle explicit mode switch request (Shared Low-Latency <-> Exclusive)
                        if let Ok((req_mode, reply_tx)) = mode_rx.try_recv() {
                            match crate::wasapi_out::prepare_stream(req_mode) {
                                Ok(next_stream) => {
                                    let next_info = next_stream.info.clone();
                                    core.update_sample_rate(next_info.sample_rate as f32);
                                    *bi_clone.write() = next_info.clone();
                                    let _ = reply_tx.send(Ok(next_info));
                                    current_stream = next_stream;
                                    continue;
                                }
                                Err(e) => {
                                    let err_msg = e.to_string();
                                    // Immediately restore shared low-latency stream so playback never dies
                                    if let Ok(fallback) = crate::wasapi_out::prepare_stream(
                                        AudioOutputMode::SharedLowLatency,
                                    ) {
                                        let fb_info = fallback.info.clone();
                                        core.update_sample_rate(fb_info.sample_rate as f32);
                                        *bi_clone.write() = fb_info;
                                        let _ = reply_tx.send(Err(err_msg));
                                        current_stream = fallback;
                                        continue;
                                    } else {
                                        let _ = reply_tx.send(Err(err_msg));
                                    }
                                }
                            }
                        }

                        // Auto-recover if audio endpoint was unplugged or switched in Windows settings
                        let mut recovered = None;
                        for _ in 0..20 {
                            std::thread::sleep(std::time::Duration::from_millis(250));
                            if let Ok(s) = crate::wasapi_out::prepare_stream(
                                AudioOutputMode::SharedLowLatency,
                            ) {
                                recovered = Some(s);
                                break;
                            }
                        }
                        if let Some(s) = recovered {
                            let rec_info = s.info.clone();
                            core.update_sample_rate(rec_info.sample_rate as f32);
                            *bi_clone.write() = rec_info;
                            current_stream = s;
                            continue;
                        }
                        break;
                    }
                    return;
                }
            }

            // Fallback path via cpal (non-Windows or legacy drivers without IAudioClient3)
            let _ = &mode_rx;
            let _ = &stop_clone;
            let init = (|| -> Result<(cpal::Stream, AudioBackendInfo)> {
                let host = cpal::default_host();
                let device = host
                    .default_output_device()
                    .context("未检测到可用的音频输出设备")?;
                let device_name = device
                    .name()
                    .unwrap_or_else(|_| "默认音频输出设备".to_string());
                let default_config = device.default_output_config()?;
                let sample_rate = default_config.sample_rate().0;
                let channels = default_config.channels() as usize;

                let config = cpal::StreamConfig {
                    channels: default_config.channels(),
                    sample_rate: default_config.sample_rate(),
                    buffer_size: cpal::BufferSize::Default,
                };

                let sr_f32 = sample_rate as f32;
                let mut core = AudioCore::new(sr_f32, Some(gc_tx));
                let mut tmp_l = vec![0.0f32; 2048];
                let mut tmp_r = vec![0.0f32; 2048];
                let mut priority_boosted = false;

                let stream = device.build_output_stream(
                    &config,
                    move |data: &mut [f32], _: &cpal::OutputCallbackInfo| {
                        if !priority_boosted {
                            boost_audio_thread_priority();
                            crate::dsp::enable_thread_ftz_daz();
                            priority_boosted = true;
                        }

                        let frames = data.len() / channels.max(1);
                        if tmp_l.len() < frames {
                            tmp_l.resize(frames, 0.0);
                            tmp_r.resize(frames, 0.0);
                        }

                        core.render_buffer(
                            frames,
                            &mut tmp_l[..frames],
                            &mut tmp_r[..frames],
                            Some(&rx),
                        );

                        for (i, frame) in data.chunks_exact_mut(channels).enumerate() {
                            let l = tmp_l[i];
                            let r = tmp_r[i];
                            if channels >= 2 {
                                frame[0] = l;
                                frame[1] = r;
                                for ch in &mut frame[2..] {
                                    *ch = 0.0;
                                }
                            } else if channels == 1 {
                                frame[0] = (l + r) * 0.5;
                            }
                        }

                        ph_clone
                            .is_playing
                            .store(core.is_playing, Ordering::Relaxed);
                        ph_clone.set_beat(core.current_beat);
                        ph_clone.set_peaks(core.dsp.peak_l, core.dsp.peak_r);
                        ph_clone.set_notes(&core.active_counts);
                    },
                    |err| {
                        eprintln!("CPAL output stream error: {:?}", err);
                    },
                    None,
                )?;

                stream.play()?;
                let lower = device_name.to_lowercase();
                let is_bt = lower.contains("bluetooth")
                    || lower.contains("蓝牙")
                    || lower.contains("hands-free");
                let info = AudioBackendInfo {
                    mode: AudioOutputMode::SharedLowLatency,
                    backend_label: "兼容共享模式".to_string(),
                    device_name,
                    sample_rate,
                    buffer_frames: 480,
                    latency_ms: (480.0 / sample_rate.max(1) as f32) * 1000.0,
                    is_bluetooth: is_bt,
                };
                Ok((stream, info))
            })();

            match init {
                Ok((_stream, info)) => {
                    *bi_clone.write() = info.clone();
                    let _ = init_tx.send(Ok((info, false)));
                    loop {
                        std::thread::park();
                    }
                }
                Err(e) => {
                    let _ = init_tx.send(Err(e));
                }
            }
        });

        let (init_info, supports_mode_switch) = init_rx
            .recv()
            .map_err(|_| anyhow::anyhow!("音频线程启动失败"))??;
        let sample_rate = init_info.sample_rate;

        let banks = Arc::new(RwLock::new(Vec::<BankInfo>::new()));
        let banks_version = Arc::new(AtomicU64::new(0));
        let piano_ready = Arc::new(AtomicBool::new(false));
        let status_message = Arc::new(RwLock::new("正在初始化音频引擎...".to_string()));
        let sfz_cache = Arc::new(RwLock::new(HashMap::new()));
        let sf2_paths = Arc::new(RwLock::new(HashMap::new()));
        let dsp_params = Arc::new(RwLock::new(DspParams::default()));

        let engine = Self {
            sample_rate,
            tx: tx.clone(),
            playhead,
            backend_info,
            mode_switch_tx: if supports_mode_switch {
                Some(mode_tx)
            } else {
                None
            },
            stream_stop_flag,
            banks: banks.clone(),
            banks_version: banks_version.clone(),
            piano_ready: piano_ready.clone(),
            status_message: status_message.clone(),
            sfz_cache: sfz_cache.clone(),
            sf2_paths: sf2_paths.clone(),
            dsp_params,
        };

        // Load GeneralUser GS SF2 + Salamander 8-Vel SFZ asynchronously so app UI launches instantaneously
        let tx_bg = tx;
        std::thread::spawn(move || {
            // 1. Load GeneralUser GS SF2 (~30MB, very fast)
            let sf2_candidates = [
                resource_dir.join("generaluser-gs/GeneralUser GS v1.471.sf2"),
                resource_dir.join("resources/generaluser-gs/GeneralUser GS v1.471.sf2"),
            ];
            if let Some(sf2_path) = sf2_candidates.into_iter().find(|p| p.exists()) {
                *status_message.write() = "正在载入通用乐器音色库 (GeneralUser GS)...".to_string();
                match Sf2Bank::load(
                    "builtin-generaluser".to_string(),
                    &sf2_path,
                    sample_rate as i32,
                ) {
                    Ok(bank) => {
                        let info = BankInfo {
                            id: bank.id.clone(),
                            name: "GeneralUser GS (128+ 乐器)".to_string(),
                            kind: "sf2".to_string(),
                            path: sf2_path.display().to_string(),
                            presets: bank.presets.clone(),
                        };
                        banks.write().push(info);
                        banks_version.fetch_add(1, Ordering::Release);
                        sf2_paths
                            .write()
                            .insert("builtin-generaluser".to_string(), sf2_path);
                        let _ = tx_bg.send(EngineCmd::RegisterSf2 { bank });
                    }
                    Err(e) => {
                        eprintln!("GeneralUser GS load failed: {}", e);
                        *status_message.write() = format!("通用音色库载入失败: {}", e);
                    }
                }
            } else {
                eprintln!(
                    "GeneralUser GS SF2 not found under {}",
                    resource_dir.display()
                );
            }

            // 2. Load Salamander Grand Piano V3 (8-velocity retuned FLACs)
            let sfz_candidates = [
                resource_dir.join("salamander/Salamander_Retuned_8Vel.sfz"),
                resource_dir.join("resources/salamander/Salamander_Retuned_8Vel.sfz"),
            ];
            if let Some(sfz_path) = sfz_candidates.into_iter().find(|p| p.exists()) {
                *status_message.write() =
                    "正在解码 8 力度层 Yamaha C5 三角钢琴采样...".to_string();
                match SfzInstrument::load(&sfz_path) {
                    Ok(inst) => {
                        let inst = Arc::new(inst);
                        let info = BankInfo {
                            id: "builtin-salamander".to_string(),
                            name: "Salamander C5 三角钢琴 (8力度)".to_string(),
                            kind: "sfz".to_string(),
                            path: sfz_path.display().to_string(),
                            presets: Vec::new(),
                        };
                        banks.write().insert(0, info);
                        banks_version.fetch_add(1, Ordering::Release);
                        sfz_cache
                            .write()
                            .insert("builtin-salamander".to_string(), inst.clone());
                        let _ = tx_bg.send(EngineCmd::RegisterSfz {
                            id: "builtin-salamander".to_string(),
                            inst,
                        });
                        piano_ready.store(true, Ordering::Release);
                        *status_message.write() = "音频引擎就绪 · Yamaha C5 三角钢琴已加载".to_string();
                    }
                    Err(e) => {
                        *status_message.write() = format!("钢琴音色加载失败: {}", e);
                    }
                }
            } else {
                piano_ready.store(true, Ordering::Release);
                *status_message.write() = "未找到内置三角钢琴文件，可手动导入 SF2/SFZ".to_string();
            }
        });

        Ok(engine)
    }

    pub fn send(&self, cmd: EngineCmd) {
        if let EngineCmd::SetDsp(p) = cmd {
            *self.dsp_params.write() = p;
        }
        let _ = self.tx.send(cmd);
    }

    pub fn sync_project(&self, project: ProjectData) {
        let events = compile_project_events(&project);
        let _ = self.tx.send(EngineCmd::SyncProject { project, events });
    }

    pub fn import_soundfont(&self, path: &Path) -> Result<BankInfo> {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();

        let id = format!(
            "user-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        );

        if ext == "sf2" {
            let bank = Sf2Bank::load(id.clone(), path, self.sample_rate as i32)?;
            let info = BankInfo {
                id: id.clone(),
                name: bank.name.clone(),
                kind: "sf2".to_string(),
                path: path.display().to_string(),
                presets: bank.presets.clone(),
            };
            self.banks.write().push(info.clone());
            self.banks_version.fetch_add(1, Ordering::Release);
            self.sf2_paths.write().insert(id, path.to_path_buf());
            let _ = self.tx.send(EngineCmd::RegisterSf2 { bank });
            Ok(info)
        } else if ext == "sfz" {
            let inst = Arc::new(SfzInstrument::load(path)?);
            let info = BankInfo {
                id: id.clone(),
                name: inst.name.clone(),
                kind: "sfz".to_string(),
                path: path.display().to_string(),
                presets: Vec::new(),
            };
            self.banks.write().push(info.clone());
            self.banks_version.fetch_add(1, Ordering::Release);
            self.sfz_cache.write().insert(id.clone(), inst.clone());
            let _ = self.tx.send(EngineCmd::RegisterSfz { id, inst });
            Ok(info)
        } else {
            anyhow::bail!("不支持的音色文件格式，请选择 .sf2 或 .sfz")
        }
    }

    pub fn get_banks(&self) -> Vec<BankInfo> {
        self.banks.read().clone()
    }

    pub fn set_audio_mode(&self, mode: AudioOutputMode) -> std::result::Result<AudioBackendInfo, String> {
        let current = self.backend_info.read().clone();
        if current.mode == mode && current.backend_label != "兼容共享模式" {
            return Ok(current);
        }
        let Some(ref switch_tx) = self.mode_switch_tx else {
            return Err("当前声卡驱动运行在兼容模式，不支持切换 WASAPI 独占模式".to_string());
        };
        let (reply_tx, reply_rx) = std::sync::mpsc::sync_channel(1);
        switch_tx
            .send((mode, reply_tx))
            .map_err(|_| "音频引擎线程未响应".to_string())?;
        self.stream_stop_flag.store(true, Ordering::SeqCst);
        reply_rx
            .recv_timeout(std::time::Duration::from_secs(3))
            .map_err(|_| "切换音频模式超时".to_string())?
    }

    pub fn current_beat_and_playing(&self) -> (f64, bool) {
        (
            self.playhead.get_beat(),
            self.playhead.is_playing.load(Ordering::Relaxed),
        )
    }

    pub fn status(&self) -> EngineStatus {
        let (peak_l, peak_r) = self.playhead.get_peaks();
        let bi = self.backend_info.read().clone();
        EngineStatus {
            sample_rate: bi.sample_rate,
            piano_ready: self.piano_ready.load(Ordering::Acquire),
            status_message: self.status_message.read().clone(),
            banks_version: self.banks_version.load(Ordering::Acquire),
            is_playing: self.playhead.is_playing.load(Ordering::Relaxed),
            current_beat: self.playhead.get_beat(),
            peak_l,
            peak_r,
            sounding_notes: self.playhead.get_sounding_notes(),
            audio_mode: bi.mode,
            audio_backend: bi.backend_label,
            audio_device: bi.device_name,
            buffer_frames: bi.buffer_frames,
            output_latency_ms: bi.latency_ms,
            is_bluetooth: bi.is_bluetooth,
        }
    }

    /// Offline high-quality audio rendering using the exact same SFZ/SF2 + DSP chain.
    /// Supports 24-bit WAV, 24-bit lossless FLAC, MP3 320 kbps CBR, and MP3 V0 VBR.
    pub fn export_audio(
        &self,
        out_path: &Path,
        project: &ProjectData,
        format: crate::audio_export::AudioExportFormat,
    ) -> Result<()> {
        use crate::audio_export::{
            encode_flac_24, encode_mp3, encode_wav_24, resolve_export_sample_rate,
            AudioExportFormat,
        };

        let sr = resolve_export_sample_rate(self.sample_rate, format);
        let mut core = AudioCore::new(sr as f32, None);
        core.dsp.params = *self.dsp_params.read();

        // Populate SFZ catalog from cache (zero re-decoding!)
        for (id, inst) in self.sfz_cache.read().iter() {
            core.sfz_catalog.insert(id.clone(), inst.clone());
        }

        // Load only SF2 banks referenced by project tracks
        for tc in &project.tracks {
            if let TrackInstrument::Sf2 { bank_id, .. } = &tc.instrument {
                if !core.sf2_banks.contains_key(bank_id) {
                    if let Some(p) = self.sf2_paths.read().get(bank_id) {
                        if let Ok(bank) = Sf2Bank::load(bank_id.clone(), p, sr as i32) {
                            core.sf2_banks.insert(bank_id.clone(), bank);
                        }
                    }
                }
            }
        }

        let events = compile_project_events(project);
        let max_ev_beat = events.iter().map(|e| e.beat).fold(0.0f64, f64::max);
        let mut proj = project.clone();
        proj.total_beats = proj.total_beats.max(max_ev_beat);
        proj.loop_enabled = false;
        proj.metronome_enabled = false;

        core.handle_cmd(EngineCmd::SyncProject {
            project: proj.clone(),
            events,
        });
        core.handle_cmd(EngineCmd::Play);

        let song_seconds = (proj.total_beats / proj.bpm.max(20.0)) * 60.0 + 3.0; // +3s reverb tail
        let total_frames = (song_seconds * sr as f64).ceil() as usize;

        let render_block = |l: &mut [f32], r: &mut [f32]| {
            let n = l.len().min(r.len());
            core.render_buffer(n, &mut l[..n], &mut r[..n], None);
        };

        match format {
            AudioExportFormat::Wav24 => encode_wav_24(out_path, sr, total_frames, render_block),
            AudioExportFormat::Flac24 => encode_flac_24(out_path, sr, total_frames, render_block),
            AudioExportFormat::Mp3320 => {
                encode_mp3(out_path, sr, total_frames, &project.title, false, render_block)
            }
            AudioExportFormat::Mp3V0 => {
                encode_mp3(out_path, sr, total_frames, &project.title, true, render_block)
            }
        }
    }

    /// Offline high-quality WAV rendering using the exact same SFZ/SF2 + DSP chain.
    pub fn export_wav(&self, out_path: &Path, project: &ProjectData) -> Result<()> {
        self.export_audio(
            out_path,
            project,
            crate::audio_export::AudioExportFormat::Wav24,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sequencer::NoteEvent;

    #[test]
    fn test_audio_engine_and_wav_render() {
        let res_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources");
        let engine = AudioEngine::start(res_dir).expect("AudioEngine should start on Windows");

        // Wait up to 15s for background Salamander + GeneralUser loading
        let start = std::time::Instant::now();
        while !engine.status().piano_ready && start.elapsed().as_secs() < 15 {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let st = engine.status();
        let banks = engine.get_banks();
        assert!(st.piano_ready, "Piano samples failed to become ready: {}", st.status_message);
        assert!(
            banks.iter().any(|b| b.id == "builtin-salamander"),
            "Salamander bank missing"
        );
        assert!(
            banks.iter().any(|b| b.id == "builtin-generaluser"),
            "GeneralUser GS bank missing"
        );

        // Render a short 2-beat Cmaj7 chord via export_wav to verify full SFZ + SF2 + DSP pipeline
        let mut proj = ProjectData::default();
        proj.bpm = 120.0;
        proj.total_beats = 2.0;
        for (i, pitch) in [60u8, 64, 67, 71].iter().enumerate() {
            proj.notes.push(NoteEvent {
                id: format!("t{}", i),
                track_idx: 0,
                pitch: *pitch,
                start_beat: 0.0,
                duration_beats: 1.5,
                velocity: 92,
            });
        }

        let tmp_wav = std::env::temp_dir().join("lumina_smoke_test.wav");
        engine
            .export_wav(&tmp_wav, &proj)
            .expect("WAV export should succeed");

        let mut reader = hound::WavReader::open(&tmp_wav).expect("WAV should be readable");
        let max_abs = reader
            .samples::<i32>()
            .filter_map(|s| s.ok())
            .map(|s| s.abs())
            .max()
            .unwrap_or(0);
        let _ = std::fs::remove_file(&tmp_wav);

        assert!(max_abs > 10_000, "Rendered WAV should contain audible piano audio (max_abs={})", max_abs);
    }

    #[test]
    fn test_sync_project_while_playing_clears_removed_notes() {
        let mut core = AudioCore::new(48_000.0, None);
        let mut proj = ProjectData::default();
        proj.bpm = 120.0;
        proj.total_beats = 8.0;
        proj.notes.push(NoteEvent {
            id: "n1".into(),
            track_idx: 0,
            pitch: 41,
            start_beat: 0.0,
            duration_beats: 4.0,
            velocity: 80,
        });
        proj.notes.push(NoteEvent {
            id: "n2".into(),
            track_idx: 0,
            pitch: 60,
            start_beat: 0.0,
            duration_beats: 4.0,
            velocity: 90,
        });
        let events = compile_project_events(&proj);
        core.handle_cmd(EngineCmd::SyncProject {
            project: proj.clone(),
            events,
        });
        core.handle_cmd(EngineCmd::Play);

        // Advance slightly into playback so n1 (F2) and n2 (C4) trigger NoteOn, plus hold live key E4 (64)
        let mut l = vec![0.0f32; 256];
        let mut r = vec![0.0f32; 256];
        core.render_buffer(256, &mut l, &mut r, None);
        core.handle_cmd(EngineCmd::NoteOn {
            track_idx: 0,
            pitch: 64,
            velocity: 85,
        });
        assert_eq!(core.active_counts[41], 1);
        assert_eq!(core.active_counts[60], 1);
        assert_eq!(core.active_counts[64], 1);

        // Delete sequenced notes while playing and re-sync: seq active counts must clear, live E4 remains
        proj.notes.clear();
        let next_events = compile_project_events(&proj);
        core.handle_cmd(EngineCmd::SyncProject {
            project: proj,
            events: next_events,
        });
        assert_eq!(core.active_counts[41], 0);
        assert_eq!(core.active_counts[60], 0);
        assert_eq!(core.active_counts[64], 1);
    }

    #[test]
    fn test_atomic_chord_and_arpeggio_scheduling() {
        let mut core = AudioCore::new(48_000.0, None);
        let mut l = vec![0.0f32; 4800];
        let mut r = vec![0.0f32; 4800];

        // 1. Block chord (arp_step_ms = 0.0): all 5 notes trigger atomically at sample 0
        let mut notes = [(0u8, 0u8); 12];
        for (i, &p) in [48u8, 55, 60, 64, 67].iter().enumerate() {
            notes[i] = (p, 80);
        }
        core.handle_cmd(EngineCmd::TriggerChord {
            track_idx: 0,
            notes,
            count: 5,
            arp_step_ms: 0.0,
        });
        for &p in &[48usize, 55, 60, 64, 67] {
            assert_eq!(core.active_counts[p], 1);
        }

        // 2. Immediately switch to an arpeggio chord (72ms step = 3456 samples @ 48kHz):
        // old chord releases atomically, note 0 of new chord fires immediately, rest are queued.
        let mut arp_notes = [(0u8, 0u8); 12];
        for (i, &p) in [43u8, 50, 55, 59, 62].iter().enumerate() {
            arp_notes[i] = (p, 82);
        }
        core.handle_cmd(EngineCmd::TriggerChord {
            track_idx: 0,
            notes: arp_notes,
            count: 5,
            arp_step_ms: 72.0,
        });
        assert_eq!(core.active_counts[48], 0);
        assert_eq!(core.active_counts[60], 0);
        assert_eq!(core.active_counts[43], 1);
        assert_eq!(core.active_counts[50], 0);
        assert_eq!(core.pending_arp_len, 4);

        // Render 4800 samples (100ms): note 1 (50) due at 72ms must trigger, note 2 (55) at 144ms still pending
        core.render_buffer(4800, &mut l, &mut r, None);
        assert_eq!(core.active_counts[43], 1);
        assert_eq!(core.active_counts[50], 1);
        assert_eq!(core.active_counts[55], 0);
        assert_eq!(core.pending_arp_len, 3);

        // 3. Release chord mid-arpeggio: cancels pending arp and releases sounding notes cleanly
        core.handle_cmd(EngineCmd::ReleaseChord { track_idx: 0 });
        assert_eq!(core.pending_arp_len, 0);
        for &p in &[43usize, 50, 55, 59, 62] {
            assert_eq!(core.active_counts[p], 0);
        }
    }

    #[test]
    fn test_continuous_short_notes_sequencer_smooth_and_fast() {
        let sfz_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources/salamander/Salamander_Retuned_8Vel.sfz");
        if !sfz_path.exists() {
            return;
        }
        crate::dsp::enable_thread_ftz_daz();
        let inst = Arc::new(SfzInstrument::load(&sfz_path).expect("Salamander SFZ should load"));

        let sr = 48_000.0f32;
        let mut core = AudioCore::new(sr, None);
        core.handle_cmd(EngineCmd::RegisterSfz {
            id: "builtin-salamander".to_string(),
            inst,
        });

        // Build 32 rapid staccato 4-note chords (128 short notes, ~62.5ms each @ 120 BPM)
        let mut proj = ProjectData::default();
        proj.bpm = 120.0;
        proj.total_beats = 8.0;
        let chords: [[u8; 4]; 4] = [
            [48, 55, 60, 64],
            [43, 50, 55, 59],
            [45, 52, 57, 60],
            [53, 60, 65, 69],
        ];
        for step in 0..32usize {
            let start = step as f64 * 0.25; // 16th notes @ 120 BPM = every 125ms
            let chord = chords[step % chords.len()];
            for (i, &pitch) in chord.iter().enumerate() {
                proj.notes.push(NoteEvent {
                    id: format!("st-{}-{}", step, i),
                    track_idx: 0,
                    pitch,
                    start_beat: start,
                    duration_beats: 0.125, // ~62.5ms staccato short note
                    velocity: 82 + (i as u8) * 4,
                });
            }
        }
        let events = compile_project_events(&proj);
        core.handle_cmd(EngineCmd::SyncProject { project: proj, events });
        core.handle_cmd(EngineCmd::Play);

        // Render 4 seconds in Exclusive-sized 256-frame blocks (~5.33ms budget @ 48kHz)
        let block = 256usize;
        let total_blocks = ((4.0 * sr) as usize) / block;
        let mut l = vec![0.0f32; block];
        let mut r = vec![0.0f32; block];
        let mut prev_l = 0.0f32;
        let mut max_delta = 0.0f32;
        let mut peak_voices = 0usize;
        let mut block_us = Vec::with_capacity(total_blocks);

        for _ in 0..total_blocks {
            let t0 = std::time::Instant::now();
            core.render_buffer(block, &mut l, &mut r, None);
            block_us.push(t0.elapsed().as_micros() as u64);
            peak_voices = peak_voices.max(core.sfz_samplers[0].active_voice_count());
            for (&xl, &xr) in l.iter().zip(r.iter()) {
                assert!(xl.is_finite() && xr.is_finite());
                max_delta = max_delta.max((xl - prev_l).abs());
                prev_l = xl;
            }
        }
        block_us.sort_unstable();
        let p99_us = block_us[(block_us.len() * 99) / 100];
        let p50_us = block_us[block_us.len() / 2];
        println!(
            "Continuous short-note 256-frame render: p50={}us, p99={}us, max={}us, peak_voices={}",
            p50_us,
            p99_us,
            block_us.last().unwrap(),
            peak_voices
        );

        assert!(
            max_delta < 0.25,
            "Unexpected waveform click during continuous short notes (max_delta={:.4})",
            max_delta
        );
        assert!(
            p99_us < 4000,
            "p99 256-frame render time ({}us) should stay comfortably inside 5.33ms Exclusive budget",
            p99_us
        );
    }
}
