//! Native Low-Latency MIDI Input Manager powered by `midir` (Windows WinMM / CoreMIDI / ALSA).
//!
//! Architecture:
//! - Audio path (zero-IPC): `midir` callback parses MIDI bytes, applies channel filter, transpose,
//!   velocity curve, sustain polarity, CC67 soft pedal & pitch bend, and pushes `EngineCmd`
//!   directly into `AudioEngine`'s lock-free `crossbeam_channel` → WASAPI audio thread.
//! - UI & Recording path (decoupled): callback enqueues lightweight `MidiUiEvent` structs stamped
//!   with exact audio transport beat into a non-blocking channel; a relay thread coalesces rapid
//!   chord packets (~2ms) and emits `midi-input-batch` to the frontend.
//! - Hot-plug monitor: lightweight background thread polls OS port names every 2s without disturbing
//!   already-connected ports, automatically connecting/disconnecting devices and clearing stuck notes.

use crate::engine::{AudioEngine, EngineCmd};
use crossbeam_channel::{unbounded, Receiver, Sender};
use midir::{Ignore, MidiInput, MidiInputConnection};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MidiSelectionMode {
    All,
    Device,
    Disabled,
}

impl Default for MidiSelectionMode {
    fn default() -> Self {
        Self::All
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MidiVelocityCurve {
    Soft,
    Linear,
    PianoPlus,
    Hard,
    Fixed,
}

impl Default for MidiVelocityCurve {
    fn default() -> Self {
        Self::Linear
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MidiInputConfig {
    #[serde(default)]
    pub mode: MidiSelectionMode,
    #[serde(default)]
    pub selected_device: Option<String>,
    /// `None` = All channels (Omni), `Some(1..=16)` = specific 1-based MIDI channel
    #[serde(default)]
    pub channel_filter: Option<u8>,
    /// Global pitch transpose in semitones (-12..=12)
    #[serde(default)]
    pub transpose: i8,
    #[serde(default)]
    pub velocity_curve: MidiVelocityCurve,
    #[serde(default = "default_fixed_velocity")]
    pub fixed_velocity: u8,
    /// Invert CC64 sustain pedal polarity (useful for pedals with opposite open/closed switch)
    #[serde(default)]
    pub invert_sustain: bool,
}

fn default_fixed_velocity() -> u8 {
    96
}

impl Default for MidiInputConfig {
    fn default() -> Self {
        Self {
            mode: MidiSelectionMode::All,
            selected_device: None,
            channel_filter: None,
            transpose: 0,
            velocity_curve: MidiVelocityCurve::Linear,
            fixed_velocity: 96,
            invert_sustain: false,
        }
    }
}

impl MidiInputConfig {
    pub fn sanitized(mut self) -> Self {
        self.transpose = self.transpose.clamp(-12, 12);
        self.fixed_velocity = self.fixed_velocity.clamp(1, 127);
        self.channel_filter = self.channel_filter.filter(|&c| (1..=16).contains(&c));
        if self.selected_device.as_deref().map(str::trim).unwrap_or("").is_empty() {
            self.selected_device = None;
        }
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MidiDeviceInfo {
    pub id: String,
    pub name: String,
    pub connected: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MidiInputStatus {
    pub available_devices: Vec<MidiDeviceInfo>,
    pub connected_devices: Vec<String>,
    pub config: MidiInputConfig,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MidiUiEventKind {
    NoteOn,
    NoteOff,
    Sustain,
    SoftPedal,
    PitchBend,
    Panic,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct MidiUiEvent {
    pub kind: MidiUiEventKind,
    pub channel: u8,
    pub pitch: u8,
    pub raw_velocity: u8,
    pub velocity: u8,
    pub down: bool,
    pub value: u16,
    pub audio_beat: f64,
    pub transport_playing: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParsedMidiMessage {
    NoteOn {
        channel: u8,
        pitch: u8,
        velocity: u8,
    },
    NoteOff {
        channel: u8,
        pitch: u8,
    },
    ControlChange {
        channel: u8,
        controller: u8,
        value: u8,
    },
    PitchBend {
        channel: u8,
        value: u16,
    },
}

/// Pure MIDI channel-voice message parser (ignores SysEx / RealTime / Clock).
pub fn parse_midi_bytes(msg: &[u8]) -> Option<ParsedMidiMessage> {
    if msg.len() < 2 {
        return None;
    }
    let status = msg[0];
    if status < 0x80 || status >= 0xF0 {
        return None;
    }
    let kind = status & 0xF0;
    let channel = (status & 0x0F) + 1; // 1..=16
    let d1 = msg[1] & 0x7F;
    let d2 = if msg.len() >= 3 { msg[2] & 0x7F } else { 0 };

    match kind {
        0x90 => {
            if msg.len() < 3 {
                return None;
            }
            if d2 == 0 {
                Some(ParsedMidiMessage::NoteOff { channel, pitch: d1 })
            } else {
                Some(ParsedMidiMessage::NoteOn {
                    channel,
                    pitch: d1,
                    velocity: d2,
                })
            }
        }
        0x80 => Some(ParsedMidiMessage::NoteOff { channel, pitch: d1 }),
        0xB0 => {
            if msg.len() < 3 {
                return None;
            }
            Some(ParsedMidiMessage::ControlChange {
                channel,
                controller: d1,
                value: d2,
            })
        }
        0xE0 => {
            if msg.len() < 3 {
                return None;
            }
            let value = ((d2 as u16) << 7) | (d1 as u16);
            Some(ParsedMidiMessage::PitchBend { channel, value })
        }
        _ => None,
    }
}

/// Apply user-selected velocity response curve (always returns 1..=127 for non-zero inputs).
pub fn apply_velocity_curve(raw_vel: u8, curve: MidiVelocityCurve, fixed_vel: u8) -> u8 {
    let raw = raw_vel.clamp(1, 127);
    let norm = (raw as f32) / 127.0;
    let mapped = match curve {
        MidiVelocityCurve::Linear => raw as f32,
        MidiVelocityCurve::Soft => norm.powf(0.72) * 127.0,
        MidiVelocityCurve::PianoPlus => 14.0 + norm.powf(0.84) * 113.0,
        MidiVelocityCurve::Hard => norm.powf(1.38) * 127.0,
        MidiVelocityCurve::Fixed => fixed_vel.clamp(1, 127) as f32,
    };
    mapped.round().clamp(1.0, 127.0) as u8
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct HeldMidiNote {
    port_token: usize,
    channel: u8,
    raw_pitch: u8,
    track_idx: usize,
    mapped_pitch: u8,
}

#[derive(Debug)]
struct MidiInputState {
    held_notes: Vec<HeldMidiNote>,
    sustain_down: bool,
    sustain_track_idx: usize,
    soft_down: bool,
    soft_track_idx: usize,
    pitch_bend_value: u16,
    pitch_bend_track_idx: usize,
}

impl Default for MidiInputState {
    fn default() -> Self {
        Self {
            held_notes: Vec::with_capacity(64),
            sustain_down: false,
            sustain_track_idx: 0,
            soft_down: false,
            soft_track_idx: 0,
            pitch_bend_value: 8192,
            pitch_bend_track_idx: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DispatchAction {
    NoteOn {
        track_idx: usize,
        pitch: u8,
        velocity: u8,
        raw_velocity: u8,
        channel: u8,
    },
    NoteOff {
        track_idx: usize,
        pitch: u8,
        channel: u8,
    },
    Sustain {
        track_idx: usize,
        down: bool,
        channel: u8,
    },
    SoftPedal {
        track_idx: usize,
        down: bool,
        channel: u8,
    },
    PitchBend {
        track_idx: usize,
        value: u16,
        channel: u8,
    },
    Panic {
        channel: u8,
    },
}

/// Core stateful processor (testable purely without hardware MIDI or audio streams).
impl MidiInputState {
    fn process_message(
        &mut self,
        port_token: usize,
        msg: ParsedMidiMessage,
        cfg: &MidiInputConfig,
        active_track_idx: usize,
    ) -> Vec<DispatchAction> {
        let mut out = Vec::with_capacity(2);
        let msg_ch = match msg {
            ParsedMidiMessage::NoteOn { channel, .. }
            | ParsedMidiMessage::NoteOff { channel, .. }
            | ParsedMidiMessage::ControlChange { channel, .. }
            | ParsedMidiMessage::PitchBend { channel, .. } => channel,
        };
        if let Some(filter_ch) = cfg.channel_filter {
            if msg_ch != filter_ch {
                return out;
            }
        }

        match msg {
            ParsedMidiMessage::NoteOn {
                channel,
                pitch,
                velocity,
            } => {
                let transposed = (pitch as i16) + (cfg.transpose as i16);
                if !(0..=127).contains(&transposed) {
                    return out;
                }
                let mapped_pitch = transposed as u8;
                let mapped_vel = apply_velocity_curve(velocity, cfg.velocity_curve, cfg.fixed_velocity);

                // If the same physical key is already recorded as held (e.g. missing NoteOff),
                // release the previous mapped pitch cleanly first.
                if let Some(pos) = self.held_notes.iter().position(|n| {
                    n.port_token == port_token && n.channel == channel && n.raw_pitch == pitch
                }) {
                    let prev = self.held_notes.swap_remove(pos);
                    out.push(DispatchAction::NoteOff {
                        track_idx: prev.track_idx,
                        pitch: prev.mapped_pitch,
                        channel,
                    });
                }

                self.held_notes.push(HeldMidiNote {
                    port_token,
                    channel,
                    raw_pitch: pitch,
                    track_idx: active_track_idx,
                    mapped_pitch,
                });

                out.push(DispatchAction::NoteOn {
                    track_idx: active_track_idx,
                    pitch: mapped_pitch,
                    velocity: mapped_vel,
                    raw_velocity: velocity,
                    channel,
                });
            }
            ParsedMidiMessage::NoteOff { channel, pitch } => {
                if let Some(pos) = self.held_notes.iter().position(|n| {
                    n.port_token == port_token && n.channel == channel && n.raw_pitch == pitch
                }) {
                    let held = self.held_notes.swap_remove(pos);
                    out.push(DispatchAction::NoteOff {
                        track_idx: held.track_idx,
                        pitch: held.mapped_pitch,
                        channel,
                    });
                } else {
                    let transposed = (pitch as i16) + (cfg.transpose as i16);
                    if (0..=127).contains(&transposed) {
                        out.push(DispatchAction::NoteOff {
                            track_idx: active_track_idx,
                            pitch: transposed as u8,
                            channel,
                        });
                    }
                }
            }
            ParsedMidiMessage::ControlChange {
                channel,
                controller,
                value,
            } => match controller {
                64 => {
                    let raw_down = value >= 64;
                    let down = if cfg.invert_sustain { !raw_down } else { raw_down };
                    if down != self.sustain_down || (down && self.sustain_track_idx != active_track_idx) {
                        if self.sustain_down && self.sustain_track_idx != active_track_idx {
                            out.push(DispatchAction::Sustain {
                                track_idx: self.sustain_track_idx,
                                down: false,
                                channel,
                            });
                        }
                        self.sustain_down = down;
                        self.sustain_track_idx = active_track_idx;
                        out.push(DispatchAction::Sustain {
                            track_idx: active_track_idx,
                            down,
                            channel,
                        });
                    }
                }
                67 => {
                    let down = value >= 64;
                    if down != self.soft_down || (down && self.soft_track_idx != active_track_idx) {
                        if self.soft_down && self.soft_track_idx != active_track_idx {
                            out.push(DispatchAction::SoftPedal {
                                track_idx: self.soft_track_idx,
                                down: false,
                                channel,
                            });
                        }
                        self.soft_down = down;
                        self.soft_track_idx = active_track_idx;
                        out.push(DispatchAction::SoftPedal {
                            track_idx: active_track_idx,
                            down,
                            channel,
                        });
                    }
                }
                120 | 123 => {
                    self.held_notes.clear();
                    self.sustain_down = false;
                    self.soft_down = false;
                    self.pitch_bend_value = 8192;
                    out.push(DispatchAction::Panic { channel });
                }
                _ => {}
            },
            ParsedMidiMessage::PitchBend { channel, value } => {
                let clamped = value.min(16383);
                if clamped != self.pitch_bend_value
                    || self.pitch_bend_track_idx != active_track_idx
                {
                    if self.pitch_bend_value != 8192 && self.pitch_bend_track_idx != active_track_idx
                    {
                        out.push(DispatchAction::PitchBend {
                            track_idx: self.pitch_bend_track_idx,
                            value: 8192,
                            channel,
                        });
                    }
                    self.pitch_bend_value = clamped;
                    self.pitch_bend_track_idx = active_track_idx;
                    out.push(DispatchAction::PitchBend {
                        track_idx: active_track_idx,
                        value: clamped,
                        channel,
                    });
                }
            }
        }
        out
    }

    fn release_port_notes(&mut self, port_token: usize) -> Vec<DispatchAction> {
        let mut out = Vec::new();
        let mut i = 0;
        while i < self.held_notes.len() {
            if self.held_notes[i].port_token == port_token {
                let held = self.held_notes.swap_remove(i);
                out.push(DispatchAction::NoteOff {
                    track_idx: held.track_idx,
                    pitch: held.mapped_pitch,
                    channel: held.channel,
                });
            } else {
                i += 1;
            }
        }
        out
    }

    fn release_all(&mut self) -> Vec<DispatchAction> {
        let mut out = Vec::with_capacity(self.held_notes.len() + 3);
        for held in self.held_notes.drain(..) {
            out.push(DispatchAction::NoteOff {
                track_idx: held.track_idx,
                pitch: held.mapped_pitch,
                channel: held.channel,
            });
        }
        if self.sustain_down {
            self.sustain_down = false;
            out.push(DispatchAction::Sustain {
                track_idx: self.sustain_track_idx,
                down: false,
                channel: 1,
            });
        }
        if self.soft_down {
            self.soft_down = false;
            out.push(DispatchAction::SoftPedal {
                track_idx: self.soft_track_idx,
                down: false,
                channel: 1,
            });
        }
        if self.pitch_bend_value != 8192 {
            self.pitch_bend_value = 8192;
            out.push(DispatchAction::PitchBend {
                track_idx: self.pitch_bend_track_idx,
                value: 8192,
                channel: 1,
            });
        }
        out
    }
}

struct ActivePortConnection {
    id: String,
    port_token: usize,
    _conn: MidiInputConnection<()>,
}

struct SharedMidiContext {
    engine: Arc<AudioEngine>,
    config: RwLock<MidiInputConfig>,
    active_track_idx: AtomicUsize,
    runtime: Mutex<MidiInputState>,
    ui_tx: Sender<MidiUiEvent>,
}

impl SharedMidiContext {
    fn execute_actions(&self, actions: Vec<DispatchAction>) {
        if actions.is_empty() {
            return;
        }
        let (audio_beat, transport_playing) = self.engine.current_beat_and_playing();
        for action in actions {
            match action {
                DispatchAction::NoteOn {
                    track_idx,
                    pitch,
                    velocity,
                    raw_velocity,
                    channel,
                } => {
                    self.engine.send(EngineCmd::NoteOn {
                        track_idx,
                        pitch,
                        velocity,
                    });
                    let _ = self.ui_tx.send(MidiUiEvent {
                        kind: MidiUiEventKind::NoteOn,
                        channel,
                        pitch,
                        raw_velocity,
                        velocity,
                        down: true,
                        value: 0,
                        audio_beat,
                        transport_playing,
                    });
                }
                DispatchAction::NoteOff {
                    track_idx,
                    pitch,
                    channel,
                } => {
                    self.engine.send(EngineCmd::NoteOff { track_idx, pitch });
                    let _ = self.ui_tx.send(MidiUiEvent {
                        kind: MidiUiEventKind::NoteOff,
                        channel,
                        pitch,
                        raw_velocity: 0,
                        velocity: 0,
                        down: false,
                        value: 0,
                        audio_beat,
                        transport_playing,
                    });
                }
                DispatchAction::Sustain {
                    track_idx,
                    down,
                    channel,
                } => {
                    self.engine.send(EngineCmd::SetSustain { track_idx, down });
                    let _ = self.ui_tx.send(MidiUiEvent {
                        kind: MidiUiEventKind::Sustain,
                        channel,
                        pitch: 0,
                        raw_velocity: 0,
                        velocity: 0,
                        down,
                        value: if down { 127 } else { 0 },
                        audio_beat,
                        transport_playing,
                    });
                }
                DispatchAction::SoftPedal {
                    track_idx,
                    down,
                    channel,
                } => {
                    self.engine
                        .send(EngineCmd::SetSoftPedal { track_idx, down });
                    let _ = self.ui_tx.send(MidiUiEvent {
                        kind: MidiUiEventKind::SoftPedal,
                        channel,
                        pitch: 0,
                        raw_velocity: 0,
                        velocity: 0,
                        down,
                        value: if down { 127 } else { 0 },
                        audio_beat,
                        transport_playing,
                    });
                }
                DispatchAction::PitchBend {
                    track_idx,
                    value,
                    channel,
                } => {
                    self.engine
                        .send(EngineCmd::SetPitchBend { track_idx, value });
                    let _ = self.ui_tx.send(MidiUiEvent {
                        kind: MidiUiEventKind::PitchBend,
                        channel,
                        pitch: 0,
                        raw_velocity: 0,
                        velocity: 0,
                        down: false,
                        value,
                        audio_beat,
                        transport_playing,
                    });
                }
                DispatchAction::Panic { channel } => {
                    self.engine.send(EngineCmd::AllNotesOff);
                    let _ = self.ui_tx.send(MidiUiEvent {
                        kind: MidiUiEventKind::Panic,
                        channel,
                        pitch: 0,
                        raw_velocity: 0,
                        velocity: 0,
                        down: false,
                        value: 0,
                        audio_beat,
                        transport_playing,
                    });
                }
            }
        }
    }

    fn handle_raw_bytes(&self, port_token: usize, bytes: &[u8]) {
        let Some(parsed) = parse_midi_bytes(bytes) else {
            return;
        };
        let cfg = self.config.read().clone();
        let track_idx = self.active_track_idx.load(Ordering::Relaxed);
        let actions = {
            let mut rt = self.runtime.lock();
            rt.process_message(port_token, parsed, &cfg, track_idx)
        };
        self.execute_actions(actions);
    }
}

#[derive(Debug, Clone)]
struct ProbedPort {
    id: String,
    name: String,
    occurrence: usize,
}

fn probe_midi_ports() -> Result<Vec<ProbedPort>, String> {
    let mut midi_in =
        MidiInput::new("lumina-midi-probe").map_err(|e| format!("无法初始化 MIDI 接口: {e}"))?;
    midi_in.ignore(Ignore::All);
    let ports = midi_in.ports();
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut out = Vec::with_capacity(ports.len());
    for port in &ports {
        let raw_name = midi_in
            .port_name(port)
            .unwrap_or_else(|_| "MIDI Keyboard".to_string());
        let name = raw_name.trim().to_string();
        let display_name = if name.is_empty() {
            "MIDI Keyboard".to_string()
        } else {
            name
        };
        let occ = counts.entry(display_name.clone()).or_insert(0);
        *occ += 1;
        let id = if *occ == 1 {
            display_name.clone()
        } else {
            format!("{display_name} #{}", *occ)
        };
        out.push(ProbedPort {
            id,
            name: display_name,
            occurrence: *occ,
        });
    }
    Ok(out)
}

fn open_midi_port(
    target: &ProbedPort,
    port_token: usize,
    ctx: Arc<SharedMidiContext>,
) -> Result<ActivePortConnection, String> {
    let mut midi_in = MidiInput::new("lumina-midi-in")
        .map_err(|e| format!("无法打开 MIDI 输入 ({}): {e}", target.id))?;
    midi_in.ignore(Ignore::SysexAndTime);

    let ports = midi_in.ports();
    let mut seen = 0usize;
    let mut matched_port = None;
    for port in ports {
        let raw_name = midi_in
            .port_name(&port)
            .unwrap_or_else(|_| "MIDI Keyboard".to_string());
        let clean = raw_name.trim();
        let name = if clean.is_empty() {
            "MIDI Keyboard"
        } else {
            clean
        };
        if name == target.name {
            seen += 1;
            if seen == target.occurrence {
                matched_port = Some(port);
                break;
            }
        }
    }

    let port = matched_port.ok_or_else(|| format!("未找到 MIDI 端口: {}", target.id))?;
    let conn_name = format!("lumina-in-{}", port_token);
    let conn = midi_in
        .connect(
            &port,
            &conn_name,
            move |_stamp_us, message, _| {
                ctx.handle_raw_bytes(port_token, message);
            },
            (),
        )
        .map_err(|e| format!("连接 {} 失败: {e}", target.id))?;

    Ok(ActivePortConnection {
        id: target.id.clone(),
        port_token,
        _conn: conn,
    })
}

enum ManagerMsg {
    Refresh {
        reply: Option<std::sync::mpsc::SyncSender<MidiInputStatus>>,
    },
    UpdateConfig {
        config: MidiInputConfig,
        reply: std::sync::mpsc::SyncSender<MidiInputStatus>,
    },
}

pub struct MidiInputManager {
    ctx: Arc<SharedMidiContext>,
    status: Arc<RwLock<MidiInputStatus>>,
    cmd_tx: Sender<ManagerMsg>,
    stop_flag: Arc<AtomicBool>,
}

impl MidiInputManager {
    pub fn start(engine: Arc<AudioEngine>, app: AppHandle) -> Self {
        let (ui_tx, ui_rx): (Sender<MidiUiEvent>, Receiver<MidiUiEvent>) = unbounded();
        let (cmd_tx, cmd_rx): (Sender<ManagerMsg>, Receiver<ManagerMsg>) = unbounded();
        let stop_flag = Arc::new(AtomicBool::new(false));

        let ctx = Arc::new(SharedMidiContext {
            engine,
            config: RwLock::new(MidiInputConfig::default()),
            active_track_idx: AtomicUsize::new(0),
            runtime: Mutex::new(MidiInputState::default()),
            ui_tx,
        });

        let status = Arc::new(RwLock::new(MidiInputStatus {
            available_devices: Vec::new(),
            connected_devices: Vec::new(),
            config: MidiInputConfig::default(),
            last_error: None,
        }));

        // 1. UI & Recording Event Batch Relay Thread (coalesces simultaneous chord packets in 2ms)
        let app_for_ui = app.clone();
        std::thread::spawn(move || {
            let mut batch: Vec<MidiUiEvent> = Vec::with_capacity(32);
            while let Ok(first) = ui_rx.recv() {
                batch.clear();
                batch.push(first);
                let deadline = std::time::Instant::now() + Duration::from_millis(2);
                while batch.len() < 64 {
                    let now = std::time::Instant::now();
                    if now >= deadline {
                        break;
                    }
                    match ui_rx.recv_timeout(deadline - now) {
                        Ok(ev) => batch.push(ev),
                        Err(_) => break,
                    }
                }
                let _ = app_for_ui.emit("midi-input-batch", &batch);
            }
        });

        // 2. Connection & Hot-Plug Monitor Thread (owns `MidiInputConnection`s cleanly on one thread)
        let ctx_mgr = ctx.clone();
        let status_mgr = status.clone();
        let stop_mgr = stop_flag.clone();
        std::thread::spawn(move || {
            let mut connections: Vec<ActivePortConnection> = Vec::new();
            let mut next_token: usize = 1;

            let reconcile = |connections: &mut Vec<ActivePortConnection>,
                             next_token: &mut usize,
                             emit_hotplug_event: bool|
             -> MidiInputStatus {
                let cfg = ctx_mgr.config.read().clone();
                let mut last_error: Option<String> = None;

                let probed = match probe_midi_ports() {
                    Ok(p) => p,
                    Err(e) => {
                        last_error = Some(e);
                        Vec::new()
                    }
                };

                let probed_ids: HashSet<&str> = probed.iter().map(|p| p.id.as_str()).collect();
                let desired_ids: HashSet<String> = match cfg.mode {
                    MidiSelectionMode::Disabled => HashSet::new(),
                    MidiSelectionMode::All => probed.iter().map(|p| p.id.clone()).collect(),
                    MidiSelectionMode::Device => {
                        let mut set = HashSet::new();
                        if let Some(ref wanted) = cfg.selected_device {
                            if probed.iter().any(|p| &p.id == wanted) {
                                set.insert(wanted.clone());
                            }
                        }
                        set
                    }
                };

                // Drop disconnected or no-longer-desired ports without touching healthy ones
                let mut removed_tokens = Vec::new();
                connections.retain(|c| {
                    let keep = probed_ids.contains(c.id.as_str()) && desired_ids.contains(&c.id);
                    if !keep {
                        removed_tokens.push(c.port_token);
                    }
                    keep
                });
                for token in removed_tokens {
                    let actions = ctx_mgr.runtime.lock().release_port_notes(token);
                    ctx_mgr.execute_actions(actions);
                }
                if connections.is_empty() {
                    let actions = ctx_mgr.runtime.lock().release_all();
                    ctx_mgr.execute_actions(actions);
                }

                // Open newly desired ports not yet connected
                let already_open: HashSet<String> =
                    connections.iter().map(|c| c.id.clone()).collect();
                for port in &probed {
                    if desired_ids.contains(&port.id) && !already_open.contains(&port.id) {
                        let token = *next_token;
                        *next_token = next_token.wrapping_add(1).max(1);
                        match open_midi_port(port, token, ctx_mgr.clone()) {
                            Ok(conn) => connections.push(conn),
                            Err(e) => {
                                last_error = Some(e);
                            }
                        }
                    }
                }

                let connected_set: HashSet<&str> =
                    connections.iter().map(|c| c.id.as_str()).collect();
                let available_devices: Vec<MidiDeviceInfo> = probed
                    .iter()
                    .map(|p| MidiDeviceInfo {
                        id: p.id.clone(),
                        name: p.name.clone(),
                        connected: connected_set.contains(p.id.as_str()),
                    })
                    .collect();
                let connected_devices: Vec<String> =
                    connections.iter().map(|c| c.id.clone()).collect();

                let next_status = MidiInputStatus {
                    available_devices,
                    connected_devices,
                    config: cfg,
                    last_error,
                };

                let changed = {
                    let mut guard = status_mgr.write();
                    let diff = *guard != next_status;
                    if diff {
                        *guard = next_status.clone();
                    }
                    diff
                };

                if emit_hotplug_event && changed {
                    let _ = app.emit("midi-status-changed", &next_status);
                }
                next_status
            };

            // Initial scan & auto-connect immediately on startup (no hot-plug toast)
            reconcile(&mut connections, &mut next_token, false);

            while !stop_mgr.load(Ordering::Relaxed) {
                match cmd_rx.recv_timeout(Duration::from_secs(2)) {
                    Ok(ManagerMsg::Refresh { reply }) => {
                        let st = reconcile(&mut connections, &mut next_token, false);
                        if let Some(tx) = reply {
                            let _ = tx.send(st);
                        }
                    }
                    Ok(ManagerMsg::UpdateConfig { config, reply }) => {
                        let clean = config.sanitized();
                        let prev = ctx_mgr.config.read().clone();
                        let need_reconcile =
                            prev.mode != clean.mode || prev.selected_device != clean.selected_device;
                        let need_release_all = need_reconcile
                            || prev.channel_filter != clean.channel_filter
                            || prev.invert_sustain != clean.invert_sustain;
                        *ctx_mgr.config.write() = clean.clone();
                        if need_release_all {
                            let actions = ctx_mgr.runtime.lock().release_all();
                            ctx_mgr.execute_actions(actions);
                        }
                        let st = if need_reconcile {
                            reconcile(&mut connections, &mut next_token, false)
                        } else {
                            // Fast path: velocity curve / fixed velocity / transpose / channel / polarity
                            // never need expensive OS WinMM port re-enumeration.
                            let mut guard = status_mgr.write();
                            guard.config = clean;
                            guard.clone()
                        };
                        let _ = reply.send(st);
                    }
                    Err(crossbeam_channel::RecvTimeoutError::Timeout) => {
                        reconcile(&mut connections, &mut next_token, true);
                    }
                    Err(crossbeam_channel::RecvTimeoutError::Disconnected) => break,
                }
            }
        });

        Self {
            ctx,
            status,
            cmd_tx,
            stop_flag,
        }
    }

    pub fn status(&self) -> MidiInputStatus {
        self.status.read().clone()
    }

    pub fn refresh_devices(&self) -> MidiInputStatus {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let _ = self.cmd_tx.send(ManagerMsg::Refresh { reply: Some(tx) });
        rx.recv_timeout(Duration::from_secs(2))
            .unwrap_or_else(|_| self.status())
    }

    pub fn set_config(&self, config: MidiInputConfig) -> MidiInputStatus {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let _ = self.cmd_tx.send(ManagerMsg::UpdateConfig {
            config,
            reply: tx,
        });
        rx.recv_timeout(Duration::from_secs(2))
            .unwrap_or_else(|_| self.status())
    }

    pub fn set_active_track(&self, track_idx: usize) {
        self.ctx
            .active_track_idx
            .store(track_idx, Ordering::Relaxed);
    }

    pub fn release_all_held(&self) {
        let actions = self.ctx.runtime.lock().release_all();
        self.ctx.execute_actions(actions);
    }
}

impl Drop for MidiInputManager {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_midi_bytes_basic_messages() {
        assert_eq!(
            parse_midi_bytes(&[0x90, 60, 100]),
            Some(ParsedMidiMessage::NoteOn {
                channel: 1,
                pitch: 60,
                velocity: 100
            })
        );
        // NoteOn with velocity 0 is treated as NoteOff per MIDI 1.0 spec
        assert_eq!(
            parse_midi_bytes(&[0x92, 64, 0]),
            Some(ParsedMidiMessage::NoteOff {
                channel: 3,
                pitch: 64
            })
        );
        assert_eq!(
            parse_midi_bytes(&[0x80, 60, 40]),
            Some(ParsedMidiMessage::NoteOff {
                channel: 1,
                pitch: 60
            })
        );
        assert_eq!(
            parse_midi_bytes(&[0xB0, 64, 127]),
            Some(ParsedMidiMessage::ControlChange {
                channel: 1,
                controller: 64,
                value: 127
            })
        );
        assert_eq!(
            parse_midi_bytes(&[0xE0, 0x00, 0x40]),
            Some(ParsedMidiMessage::PitchBend {
                channel: 1,
                value: 8192
            })
        );
        // Real-time / SysEx ignored
        assert_eq!(parse_midi_bytes(&[0xF8]), None);
        assert_eq!(parse_midi_bytes(&[0xF0, 0x7E, 0xF7]), None);
    }

    #[test]
    fn test_velocity_curves_monotonic_and_clamped() {
        for curve in [
            MidiVelocityCurve::Soft,
            MidiVelocityCurve::Linear,
            MidiVelocityCurve::PianoPlus,
            MidiVelocityCurve::Hard,
            MidiVelocityCurve::Fixed,
        ] {
            let mut prev = 0u8;
            for v in 1..=127u8 {
                let mapped = apply_velocity_curve(v, curve, 88);
                assert!((1..=127).contains(&mapped));
                assert!(mapped >= prev, "curve {:?} not monotonic at {}", curve, v);
                prev = mapped;
            }
        }
        assert!(
            apply_velocity_curve(64, MidiVelocityCurve::Soft, 96)
                > apply_velocity_curve(64, MidiVelocityCurve::Linear, 96)
        );
        assert!(
            apply_velocity_curve(64, MidiVelocityCurve::Hard, 96)
                < apply_velocity_curve(64, MidiVelocityCurve::Linear, 96)
        );
        assert_eq!(apply_velocity_curve(30, MidiVelocityCurve::Fixed, 102), 102);
    }

    #[test]
    fn test_stuck_note_safety_across_transpose_and_track_change() {
        let mut st = MidiInputState::default();
        let mut cfg = MidiInputConfig::default();

        // Press C4 (60) on track 0 with transpose 0
        let on_actions = st.process_message(
            1,
            ParsedMidiMessage::NoteOn {
                channel: 1,
                pitch: 60,
                velocity: 90,
            },
            &cfg,
            0,
        );
        assert_eq!(
            on_actions,
            vec![DispatchAction::NoteOn {
                track_idx: 0,
                pitch: 60,
                velocity: 90,
                raw_velocity: 90,
                channel: 1,
            }]
        );

        // User changes transpose to +5 and switches to track 2 while still holding key 60!
        cfg.transpose = 5;
        let off_actions = st.process_message(
            1,
            ParsedMidiMessage::NoteOff {
                channel: 1,
                pitch: 60,
            },
            &cfg,
            2,
        );
        // Must release original pitch 60 on original track 0 (no stuck note!)
        assert_eq!(
            off_actions,
            vec![DispatchAction::NoteOff {
                track_idx: 0,
                pitch: 60,
                channel: 1,
            }]
        );
        assert!(st.held_notes.is_empty());
    }

    #[test]
    fn test_sustain_polarity_soft_pedal_and_channel_filter() {
        let mut st = MidiInputState::default();
        let mut cfg = MidiInputConfig::default();
        cfg.channel_filter = Some(2);
        cfg.invert_sustain = true;

        // Channel 1 ignored
        assert!(st
            .process_message(
                1,
                ParsedMidiMessage::ControlChange {
                    channel: 1,
                    controller: 64,
                    value: 0,
                },
                &cfg,
                0,
            )
            .is_empty());

        // Channel 2 CC64 value=0 with invert_sustain=true -> Sustain DOWN
        assert_eq!(
            st.process_message(
                1,
                ParsedMidiMessage::ControlChange {
                    channel: 2,
                    controller: 64,
                    value: 0,
                },
                &cfg,
                0,
            ),
            vec![DispatchAction::Sustain {
                track_idx: 0,
                down: true,
                channel: 2,
            }]
        );

        // CC67 Soft pedal down
        assert_eq!(
            st.process_message(
                1,
                ParsedMidiMessage::ControlChange {
                    channel: 2,
                    controller: 67,
                    value: 100,
                },
                &cfg,
                0,
            ),
            vec![DispatchAction::SoftPedal {
                track_idx: 0,
                down: true,
                channel: 2,
            }]
        );

        // Release all resets both pedals cleanly
        let released = st.release_all();
        assert!(released.contains(&DispatchAction::Sustain {
            track_idx: 0,
            down: false,
            channel: 1,
        }));
        assert!(released.contains(&DispatchAction::SoftPedal {
            track_idx: 0,
            down: false,
            channel: 1,
        }));
    }
}
