//! Multi-track Arranger Data Model, Sample-Accurate Sequencer, and Standard MIDI (.mid) Import/Export.

use crate::dsp::DspParams;
use anyhow::{Context, Result};
use midly::{Format, Header, MetaMessage, MidiMessage, Smf, Timing, Track, TrackEvent, TrackEventKind};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TrackInstrument {
    Sfz {
        bank_id: String,
        felt: f32,
    },
    Sf2 {
        bank_id: String,
        bank: i32,
        program: i32,
        preset_name: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TrackConfig {
    pub id: String,
    pub name: String,
    pub instrument: TrackInstrument,
    pub volume: f32,
    pub pan: f32,
    pub mute: bool,
    pub solo: bool,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NoteEvent {
    pub id: String,
    pub track_idx: usize,
    pub pitch: u8,
    pub start_beat: f64,
    pub duration_beats: f64,
    pub velocity: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PedalEvent {
    pub id: String,
    pub track_idx: usize,
    pub start_beat: f64,
    pub duration_beats: f64,
}

fn default_beats_per_bar() -> u8 {
    4
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectData {
    pub title: String,
    pub bpm: f64,
    #[serde(default = "default_beats_per_bar")]
    pub beats_per_bar: u8,
    pub total_beats: f64,
    pub loop_enabled: bool,
    pub loop_start: f64,
    pub loop_end: f64,
    pub metronome_enabled: bool,
    pub tracks: Vec<TrackConfig>,
    pub notes: Vec<NoteEvent>,
    pub pedals: Vec<PedalEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsp: Option<DspParams>,
}

impl Default for ProjectData {
    fn default() -> Self {
        Self {
            title: "未命名钢琴小品".to_string(),
            bpm: 84.0,
            beats_per_bar: 4,
            total_beats: 32.0,
            loop_enabled: false,
            loop_start: 0.0,
            loop_end: 16.0,
            metronome_enabled: false,
            tracks: vec![
                TrackConfig {
                    id: "track-0".to_string(),
                    name: "音乐会三角钢琴".to_string(),
                    instrument: TrackInstrument::Sfz {
                        bank_id: "builtin-salamander".to_string(),
                        felt: 0.0,
                    },
                    volume: 1.0,
                    pan: 0.0,
                    mute: false,
                    solo: false,
                    color: "#e8b452".to_string(),
                },
                TrackConfig {
                    id: "track-1".to_string(),
                    name: "温暖弦乐铺底".to_string(),
                    instrument: TrackInstrument::Sf2 {
                        bank_id: "builtin-generaluser".to_string(),
                        bank: 0,
                        program: 48,
                        preset_name: "Strings".to_string(),
                    },
                    volume: 0.65,
                    pan: 0.0,
                    mute: false,
                    solo: false,
                    color: "#5bb5f0".to_string(),
                },
            ],
            notes: Vec::new(),
            pedals: Vec::new(),
            dsp: None,
        }
    }
}

/// Pre-compiled timed MIDI-like events sorted by beat for lock-free audio thread playback.
#[derive(Debug, Clone, Copy)]
pub enum SeqAction {
    NoteOn {
        track_idx: usize,
        pitch: u8,
        velocity: u8,
    },
    NoteOff {
        track_idx: usize,
        pitch: u8,
    },
    Pedal {
        track_idx: usize,
        down: bool,
    },
}

#[derive(Debug, Clone, Copy)]
pub struct TimedSeqEvent {
    pub beat: f64,
    pub action: SeqAction,
}

pub fn compile_project_events(project: &ProjectData) -> Vec<TimedSeqEvent> {
    let mut events = Vec::with_capacity(project.notes.len() * 2 + project.pedals.len() * 2);
    let any_solo = project.tracks.iter().any(|t| t.solo);

    let track_audible = |idx: usize| -> bool {
        let Some(t) = project.tracks.get(idx) else {
            return false;
        };
        if any_solo {
            t.solo && !t.mute
        } else {
            !t.mute
        }
    };

    for n in &project.notes {
        if !track_audible(n.track_idx) {
            continue;
        }
        let start = n.start_beat.max(0.0);
        let end = (start + n.duration_beats.max(0.02)).max(start + 0.02);
        events.push(TimedSeqEvent {
            beat: start,
            action: SeqAction::NoteOn {
                track_idx: n.track_idx,
                pitch: n.pitch,
                velocity: n.velocity.clamp(1, 127),
            },
        });
        events.push(TimedSeqEvent {
            beat: end,
            action: SeqAction::NoteOff {
                track_idx: n.track_idx,
                pitch: n.pitch,
            },
        });
    }

    for p in &project.pedals {
        if !track_audible(p.track_idx) {
            continue;
        }
        let start = p.start_beat.max(0.0);
        let end = (start + p.duration_beats.max(0.05)).max(start + 0.05);
        events.push(TimedSeqEvent {
            beat: start,
            action: SeqAction::Pedal {
                track_idx: p.track_idx,
                down: true,
            },
        });
        events.push(TimedSeqEvent {
            beat: end,
            action: SeqAction::Pedal {
                track_idx: p.track_idx,
                down: false,
            },
        });
    }

    // Sort by beat; NoteOff before NoteOn at identical timestamps to avoid retrigger truncation
    events.sort_by(|a, b| {
        a.beat
            .partial_cmp(&b.beat)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| event_order(&a.action).cmp(&event_order(&b.action)))
    });

    events
}

fn event_order(a: &SeqAction) -> u8 {
    match a {
        SeqAction::Pedal { down: false, .. } => 0,
        SeqAction::NoteOff { .. } => 1,
        SeqAction::Pedal { down: true, .. } => 2,
        SeqAction::NoteOn { .. } => 3,
    }
}

const GM_NAMES: [&str; 128] = [
    "Acoustic Grand Piano", "Bright Acoustic Piano", "Electric Grand Piano", "Honky-tonk Piano",
    "Electric Piano 1", "Electric Piano 2", "Harpsichord", "Clavinet",
    "Celesta", "Glockenspiel", "Music Box", "Vibraphone",
    "Marimba", "Xylophone", "Tubular Bells", "Dulcimer",
    "Drawbar Organ", "Percussive Organ", "Rock Organ", "Church Organ",
    "Reed Organ", "Accordion", "Harmonica", "Tango Accordion",
    "Nylon Guitar", "Steel Guitar", "Jazz Guitar", "Clean Guitar",
    "Muted Guitar", "Overdriven Guitar", "Distortion Guitar", "Guitar Harmonics",
    "Acoustic Bass", "Finger Bass", "Pick Bass", "Fretless Bass",
    "Slap Bass 1", "Slap Bass 2", "Synth Bass 1", "Synth Bass 2",
    "Violin", "Viola", "Cello", "Contrabass",
    "Tremolo Strings", "Pizzicato Strings", "Orchestral Harp", "Timpani",
    "Strings", "Slow Strings", "Synth Strings 1", "Synth Strings 2",
    "Choir Aahs", "Voice Oohs", "Synth Choir", "Orchestra Hit",
    "Trumpet", "Trombone", "Tuba", "Muted Trumpet",
    "French Horn", "Brass Section", "Synth Brass 1", "Synth Brass 2",
    "Soprano Sax", "Alto Sax", "Tenor Sax", "Baritone Sax",
    "Oboe", "English Horn", "Bassoon", "Clarinet",
    "Piccolo", "Flute", "Recorder", "Pan Flute",
    "Blown Bottle", "Shakuhachi", "Whistle", "Ocarina",
    "Lead 1 (Square)", "Lead 2 (Sawtooth)", "Lead 3 (Calliope)", "Lead 4 (Chiff)",
    "Lead 5 (Charang)", "Lead 6 (Voice)", "Lead 7 (Fifths)", "Lead 8 (Bass + Lead)",
    "Pad 1 (New Age)", "Pad 2 (Warm)", "Pad 3 (Polysynth)", "Pad 4 (Choir)",
    "Pad 5 (Bowed)", "Pad 6 (Metallic)", "Pad 7 (Halo)", "Pad 8 (Sweep)",
    "FX 1 (Rain)", "FX 2 (Soundtrack)", "FX 3 (Crystal)", "FX 4 (Atmosphere)",
    "FX 5 (Brightness)", "FX 6 (Goblins)", "FX 7 (Echoes)", "FX 8 (Sci-Fi)",
    "Sitar", "Banjo", "Shamisen", "Koto",
    "Kalimba", "Bagpipe", "Fiddle", "Shanai",
    "Tinkle Bell", "Agogo", "Steel Drums", "Woodblock",
    "Taiko Drum", "Melodic Tom", "Synth Drum", "Reverse Cymbal",
    "Guitar Fret Noise", "Breath Noise", "Seashore", "Bird Tweet",
    "Telephone Ring", "Helicopter", "Applause", "Gunshot",
];

struct MidiChannelAccum {
    order: usize,
    channel: u8,
    name: String,
    program: u8,
    saw_program: bool,
    active_notes: HashMap<u8, (f64, u8)>,
    pedal_down_beat: Option<f64>,
    notes: Vec<NoteEvent>,
    pedals: Vec<PedalEvent>,
}

pub fn import_midi_file(path: &Path) -> Result<ProjectData> {
    let bytes = fs::read(path).with_context(|| format!("Failed to read MIDI: {}", path.display()))?;
    let smf = Smf::parse(&bytes).map_err(|e| anyhow::anyhow!("Invalid MIDI file: {:?}", e))?;

    let tpq = match smf.header.timing {
        Timing::Metrical(t) => (t.as_int() as f64).max(1.0),
        Timing::Timecode(_, _) => 480.0,
    };

    let mut bpm = 100.0;
    let mut found_tempo = false;
    let mut beats_per_bar: u8 = 4;
    let mut found_timesig = false;
    let mut notes = Vec::new();
    let mut pedals = Vec::new();
    let mut max_beat = 16.0f64;

    let mut slot_order = 0usize;
    let mut raw_slots: Vec<MidiChannelAccum> = Vec::new();

    for (raw_idx, track) in smf.tracks.iter().enumerate() {
        let mut tick: u64 = 0;
        let mut track_name: Option<String> = None;
        let mut ch_map: HashMap<u8, usize> = HashMap::new();

        for ev in track {
            tick += ev.delta.as_int() as u64;
            let beat = (tick as f64) / tpq;

            match ev.kind {
                TrackEventKind::Meta(MetaMessage::Tempo(us_per_beat)) => {
                    if !found_tempo {
                        let us = us_per_beat.as_int() as f64;
                        if us > 0.0 {
                            bpm = (60_000_000.0 / us).clamp(30.0, 260.0);
                            found_tempo = true;
                        }
                    }
                }
                TrackEventKind::Meta(MetaMessage::TimeSignature(num, denom_pow2, _, _)) => {
                    if !found_timesig && num > 0 {
                        beats_per_bar = if num == 6 && denom_pow2 == 3 {
                            6
                        } else if denom_pow2 == 3 && num > 2 {
                            (num / 2).clamp(2, 12)
                        } else {
                            num.clamp(2, 12)
                        };
                        found_timesig = true;
                    }
                }
                TrackEventKind::Meta(MetaMessage::TrackName(bytes)) => {
                    let s = String::from_utf8_lossy(bytes).trim().to_string();
                    if !s.is_empty() {
                        track_name = Some(s);
                    }
                }
                TrackEventKind::Midi { channel, message } => {
                    let ch = channel.as_int();
                    // Skip GM percussion channel 9 for melodic piano-roll tracks
                    if ch == 9 {
                        continue;
                    }
                    let slot_idx = *ch_map.entry(ch).or_insert_with(|| {
                        let idx = raw_slots.len();
                        let ord = slot_order;
                        slot_order += 1;
                        raw_slots.push(MidiChannelAccum {
                            order: ord,
                            channel: ch,
                            name: track_name.clone().unwrap_or_default(),
                            program: 0,
                            saw_program: false,
                            active_notes: HashMap::new(),
                            pedal_down_beat: None,
                            notes: Vec::new(),
                            pedals: Vec::new(),
                        });
                        idx
                    });
                    let slot = &mut raw_slots[slot_idx];
                    if slot.name.is_empty() {
                        if let Some(ref tn) = track_name {
                            slot.name = tn.clone();
                        }
                    }

                    match message {
                        MidiMessage::ProgramChange { program } => {
                            slot.program = program.as_int();
                            slot.saw_program = true;
                        }
                        MidiMessage::NoteOn { key, vel } => {
                            let pitch = key.as_int();
                            let velocity = vel.as_int();
                            if velocity == 0 {
                                if let Some((start_b, start_vel)) = slot.active_notes.remove(&pitch)
                                {
                                    let dur = (beat - start_b).max(0.0625);
                                    max_beat = max_beat.max(start_b + dur);
                                    slot.notes.push(NoteEvent {
                                        id: format!("m-{}-{}-{}", raw_idx, ch, slot.notes.len()),
                                        track_idx: 0,
                                        pitch,
                                        start_beat: start_b,
                                        duration_beats: dur,
                                        velocity: start_vel,
                                    });
                                }
                            } else {
                                // Flush overlapping same-pitch note cleanly instead of dropping it
                                if let Some((prev_b, prev_vel)) =
                                    slot.active_notes.insert(pitch, (beat, velocity))
                                {
                                    let dur = (beat - prev_b).max(0.0625);
                                    max_beat = max_beat.max(prev_b + dur);
                                    slot.notes.push(NoteEvent {
                                        id: format!("m-{}-{}-{}", raw_idx, ch, slot.notes.len()),
                                        track_idx: 0,
                                        pitch,
                                        start_beat: prev_b,
                                        duration_beats: dur,
                                        velocity: prev_vel,
                                    });
                                }
                            }
                        }
                        MidiMessage::NoteOff { key, .. } => {
                            let pitch = key.as_int();
                            if let Some((start_b, start_vel)) = slot.active_notes.remove(&pitch) {
                                let dur = (beat - start_b).max(0.0625);
                                max_beat = max_beat.max(start_b + dur);
                                slot.notes.push(NoteEvent {
                                    id: format!("m-{}-{}-{}", raw_idx, ch, slot.notes.len()),
                                    track_idx: 0,
                                    pitch,
                                    start_beat: start_b,
                                    duration_beats: dur,
                                    velocity: start_vel,
                                });
                            }
                        }
                        MidiMessage::Controller { controller, value } => {
                            if controller.as_int() == 64 {
                                let is_down = value.as_int() >= 64;
                                if is_down && slot.pedal_down_beat.is_none() {
                                    slot.pedal_down_beat = Some(beat);
                                } else if !is_down {
                                    if let Some(sb) = slot.pedal_down_beat.take() {
                                        let dur = (beat - sb).max(0.125);
                                        max_beat = max_beat.max(sb + dur);
                                        slot.pedals.push(PedalEvent {
                                            id: format!(
                                                "mp-{}-{}-{}",
                                                raw_idx,
                                                ch,
                                                slot.pedals.len()
                                            ),
                                            track_idx: 0,
                                            start_beat: sb,
                                            duration_beats: dur,
                                        });
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }

        // Flush any unclosed notes/pedals for all channels seen in this raw track
        let end_beat = (tick as f64) / tpq;
        for &slot_idx in ch_map.values() {
            let slot = &mut raw_slots[slot_idx];
            let ch = slot.channel;
            let unclosed: Vec<(u8, (f64, u8))> = slot.active_notes.drain().collect();
            for (pitch, (start_b, start_vel)) in unclosed {
                let dur = (end_beat - start_b).max(0.25);
                max_beat = max_beat.max(start_b + dur);
                slot.notes.push(NoteEvent {
                    id: format!("m-{}-{}-{}", raw_idx, ch, slot.notes.len()),
                    track_idx: 0,
                    pitch,
                    start_beat: start_b,
                    duration_beats: dur,
                    velocity: start_vel,
                });
            }
            if let Some(sb) = slot.pedal_down_beat.take() {
                let dur = (end_beat - sb).max(0.25);
                max_beat = max_beat.max(sb + dur);
                slot.pedals.push(PedalEvent {
                    id: format!("mp-{}-{}-{}", raw_idx, ch, slot.pedals.len()),
                    track_idx: 0,
                    start_beat: sb,
                    duration_beats: dur,
                });
            }
        }
    }

    // Keep non-empty tracks; if more than 8, keep the 8 densest tracks in original musical order
    let mut non_empty: Vec<MidiChannelAccum> =
        raw_slots.into_iter().filter(|s| !s.notes.is_empty()).collect();
    if non_empty.len() > 8 {
        non_empty.sort_by(|a, b| b.notes.len().cmp(&a.notes.len()));
        non_empty.truncate(8);
        non_empty.sort_by_key(|s| s.order);
    }

    let palette = [
        "#e8b452", "#5bb5f0", "#7cd68b", "#d97cf0", "#f08a5b", "#64d8cb", "#f06292", "#a5b4fc",
    ];
    let mut tracks = Vec::new();
    for (idx, mut slot) in non_empty.into_iter().enumerate() {
        let gm_name = GM_NAMES
            .get(slot.program as usize)
            .copied()
            .unwrap_or("Piano");

        let use_salamander = slot.program <= 2 && (slot.saw_program || idx == 0);
        let instrument = if use_salamander {
            TrackInstrument::Sfz {
                bank_id: "builtin-salamander".to_string(),
                felt: 0.0,
            }
        } else {
            TrackInstrument::Sf2 {
                bank_id: "builtin-generaluser".to_string(),
                bank: 0,
                program: slot.program as i32,
                preset_name: gm_name.to_string(),
            }
        };

        let display_name = if !slot.name.is_empty() {
            slot.name.clone()
        } else if use_salamander {
            format!("轨道 {} · 三角钢琴", idx + 1)
        } else {
            format!("{} (Ch {})", gm_name, slot.channel + 1)
        };

        for n in &mut slot.notes {
            n.track_idx = idx;
        }
        for p in &mut slot.pedals {
            p.track_idx = idx;
        }

        notes.extend(slot.notes);
        pedals.extend(slot.pedals);

        tracks.push(TrackConfig {
            id: format!("track-{}", idx),
            name: display_name,
            instrument,
            volume: 1.0,
            pan: 0.0,
            mute: false,
            solo: false,
            color: palette[idx % palette.len()].to_string(),
        });
    }

    if tracks.is_empty() {
        tracks = ProjectData::default().tracks;
    }

    let bar_len = beats_per_bar.max(1) as f64;
    let total_beats = ((max_beat / bar_len).ceil() * bar_len).max(16.0);
    let title = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("导入 MIDI")
        .to_string();

    Ok(ProjectData {
        title,
        bpm: (bpm * 10.0).round() / 10.0,
        beats_per_bar,
        total_beats,
        loop_enabled: false,
        loop_start: 0.0,
        loop_end: total_beats.min(16.0),
        metronome_enabled: false,
        tracks,
        notes,
        pedals,
        dsp: None,
    })
}

pub fn export_midi_file(path: &Path, project: &ProjectData) -> Result<()> {
    let tpq: u16 = 480;
    let us_per_beat = ((60_000_000.0 / project.bpm.max(20.0)).round() as u32).min(0x00FF_FFFF);
    let bpb = project.beats_per_bar.clamp(2, 12);
    let denom_pow2 = if bpb == 6 { 3u8 } else { 2u8 };

    let mut smf = Smf::new(Header::new(
        Format::Parallel,
        Timing::Metrical(midly::num::u15::new(tpq)),
    ));

    // Track 0: Tempo & TimeSignature meta track
    let tempo_track: Track = vec![
        TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::TimeSignature(bpb, denom_pow2, 24, 8)),
        },
        TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::Tempo(us_per_beat.into())),
        },
        TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::EndOfTrack),
        },
    ];
    smf.tracks.push(tempo_track);

    for (t_idx, track_cfg) in project.tracks.iter().enumerate() {
        let ch_num = if t_idx >= 9 { t_idx + 1 } else { t_idx }.min(15) as u8;
        let ch = midly::num::u4::new(ch_num);
        let mut raw_evs: Vec<(u64, u8, TrackEventKind<'static>)> = Vec::new();

        let prog = match &track_cfg.instrument {
            TrackInstrument::Sfz { .. } => 0u8,
            TrackInstrument::Sf2 { program, .. } => (*program).clamp(0, 127) as u8,
        };
        raw_evs.push((
            0,
            0,
            TrackEventKind::Midi {
                channel: ch,
                message: MidiMessage::ProgramChange {
                    program: prog.into(),
                },
            },
        ));

        for n in project.notes.iter().filter(|n| n.track_idx == t_idx) {
            let start_t = (n.start_beat.max(0.0) * tpq as f64).round() as u64;
            let end_t = ((n.start_beat + n.duration_beats.max(0.05)) * tpq as f64).round() as u64;
            let key = midly::num::u7::new(n.pitch.min(127));
            let vel = midly::num::u7::new(n.velocity.clamp(1, 127));
            raw_evs.push((
                start_t,
                3,
                TrackEventKind::Midi {
                    channel: ch,
                    message: MidiMessage::NoteOn { key, vel },
                },
            ));
            raw_evs.push((
                end_t.max(start_t + 1),
                1,
                TrackEventKind::Midi {
                    channel: ch,
                    message: MidiMessage::NoteOff {
                        key,
                        vel: 0.into(),
                    },
                },
            ));
        }

        for p in project.pedals.iter().filter(|p| p.track_idx == t_idx) {
            let start_t = (p.start_beat.max(0.0) * tpq as f64).round() as u64;
            let end_t = ((p.start_beat + p.duration_beats.max(0.05)) * tpq as f64).round() as u64;
            raw_evs.push((
                start_t,
                2,
                TrackEventKind::Midi {
                    channel: ch,
                    message: MidiMessage::Controller {
                        controller: 64.into(),
                        value: 127.into(),
                    },
                },
            ));
            raw_evs.push((
                end_t.max(start_t + 1),
                0,
                TrackEventKind::Midi {
                    channel: ch,
                    message: MidiMessage::Controller {
                        controller: 64.into(),
                        value: 0.into(),
                    },
                },
            ));
        }

        raw_evs.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));

        let mut track: Track = Vec::with_capacity(raw_evs.len() + 1);
        let mut prev_t = 0u64;
        for (t, _, kind) in raw_evs {
            let delta = (t - prev_t).min(u32::MAX as u64) as u32;
            prev_t = t;
            track.push(TrackEvent {
                delta: delta.into(),
                kind,
            });
        }
        track.push(TrackEvent {
            delta: 0.into(),
            kind: TrackEventKind::Meta(MetaMessage::EndOfTrack),
        });
        smf.tracks.push(track);
    }

    smf.save(path)
        .with_context(|| format!("Failed to save MIDI: {}", path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_compile_events_order() {
        let mut p = ProjectData::default();
        p.notes.push(NoteEvent {
            id: "n1".into(),
            track_idx: 0,
            pitch: 60,
            start_beat: 0.0,
            duration_beats: 1.0,
            velocity: 90,
        });
        p.notes.push(NoteEvent {
            id: "n2".into(),
            track_idx: 0,
            pitch: 60,
            start_beat: 1.0,
            duration_beats: 1.0,
            velocity: 80,
        });
        let evs = compile_project_events(&p);
        assert_eq!(evs.len(), 4);
        assert!(matches!(evs[1].action, SeqAction::NoteOff { pitch: 60, .. }));
        assert!(matches!(evs[2].action, SeqAction::NoteOn { pitch: 60, .. }));
    }

    #[test]
    fn test_midi_export_import_roundtrip_and_demo() {
        let mut p = ProjectData::default();
        p.bpm = 96.0;
        p.beats_per_bar = 3;
        p.notes.push(NoteEvent {
            id: "n1".into(),
            track_idx: 0,
            pitch: 60,
            start_beat: 0.0,
            duration_beats: 1.5,
            velocity: 90,
        });
        p.notes.push(NoteEvent {
            id: "n2".into(),
            track_idx: 1,
            pitch: 64,
            start_beat: 0.5,
            duration_beats: 2.0,
            velocity: 70,
        });
        p.pedals.push(PedalEvent {
            id: "p1".into(),
            track_idx: 0,
            start_beat: 0.0,
            duration_beats: 2.5,
        });

        let tmp = std::env::temp_dir().join("lumina_midi_roundtrip.mid");
        export_midi_file(&tmp, &p).expect("export midi");
        let imported = import_midi_file(&tmp).expect("import midi");
        let _ = std::fs::remove_file(&tmp);

        assert_eq!(imported.beats_per_bar, 3);
        assert!((imported.bpm - 96.0).abs() < 0.2);
        assert_eq!(imported.tracks.len(), 2);
        assert_eq!(imported.notes.len(), 2);
        assert_eq!(imported.pedals.len(), 1);

        let demo_mid = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources/generaluser-gs/demo MIDIs/Take 5 - by Paul Desmond.mid");
        if demo_mid.exists() {
            let take5 = import_midi_file(&demo_mid).expect("import Take 5");
            assert!(take5.beats_per_bar >= 2);
            assert!(!take5.tracks.is_empty());
            assert!(!take5.notes.is_empty());
        }
    }
}
