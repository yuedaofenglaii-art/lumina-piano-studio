export type TrackInstrument =
  | {
      kind: 'sfz';
      bank_id: string;
      felt: number;
    }
  | {
      kind: 'sf2';
      bank_id: string;
      bank: number;
      program: number;
      preset_name: string;
    };

export interface TrackConfig {
  id: string;
  name: string;
  instrument: TrackInstrument;
  volume: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  color: string;
}

export interface NoteEvent {
  id: string;
  track_idx: number;
  pitch: number;
  start_beat: number;
  duration_beats: number;
  velocity: number;
}

export interface PedalEvent {
  id: string;
  track_idx: number;
  start_beat: number;
  duration_beats: number;
}

export interface ProjectData {
  title: string;
  bpm: number;
  beats_per_bar: number;
  total_beats: number;
  loop_enabled: boolean;
  loop_start: number;
  loop_end: number;
  metronome_enabled: boolean;
  tracks: TrackConfig[];
  notes: NoteEvent[];
  pedals: PedalEvent[];
  dsp?: DspState;
}

export interface Sf2PresetInfo {
  bank: number;
  program: number;
  name: string;
}

export interface BankInfo {
  id: string;
  name: string;
  kind: 'sfz' | 'sf2';
  path: string;
  presets: Sf2PresetInfo[];
}

export type AudioOutputMode = 'shared_low_latency' | 'exclusive';

export type AudioExportFormat = 'wav24' | 'flac24' | 'mp3_320' | 'mp3_v0';

export interface AudioBackendInfo {
  mode: AudioOutputMode;
  backend_label: string;
  device_name: string;
  sample_rate: number;
  buffer_frames: number;
  latency_ms: number;
  is_bluetooth: boolean;
}

export interface EngineStatus {
  sample_rate: number;
  piano_ready: boolean;
  status_message: string;
  banks_version: number;
  is_playing: boolean;
  current_beat: number;
  peak_l: number;
  peak_r: number;
  sounding_notes: number[];
  audio_mode: AudioOutputMode;
  audio_backend: string;
  audio_device: string;
  buffer_frames: number;
  output_latency_ms: number;
  is_bluetooth: boolean;
}

export interface DspState {
  tone: number;
  reverb_mix: number;
  reverb_size: number;
  resonance: number;
  master_gain: number;
}

export interface ProjectTab {
  id: string;
  project: ProjectData;
  sourceKind: 'draft' | 'demo' | 'midi' | 'lumina';
  filePath?: string;
  dirty: boolean;
  activeTrackIdx: number;
  dsp?: DspState;
  lastSavedAt?: string;
}

export interface WorkspaceAutosave {
  tabs: ProjectTab[];
  activeTabId: string;
  autoSaveToDisk: boolean;
  savedAt: string;
}

export type KeyboardLayoutMode = 'scale21' | 'chromatic';
export type ScaleId = 'major' | 'minor' | 'pentatonic_major' | 'dorian';

export type MidiSelectionMode = 'all' | 'device' | 'disabled';

export type MidiVelocityCurve = 'soft' | 'linear' | 'piano_plus' | 'hard' | 'fixed';

export interface MidiInputConfig {
  mode: MidiSelectionMode;
  selected_device: string | null;
  channel_filter: number | null;
  transpose: number;
  velocity_curve: MidiVelocityCurve;
  fixed_velocity: number;
  invert_sustain: boolean;
}

export interface MidiDeviceInfo {
  id: string;
  name: string;
  connected: boolean;
}

export interface MidiInputStatus {
  available_devices: MidiDeviceInfo[];
  connected_devices: string[];
  config: MidiInputConfig;
  last_error: string | null;
}

export type MidiUiEventKind =
  | 'note_on'
  | 'note_off'
  | 'sustain'
  | 'soft_pedal'
  | 'pitch_bend'
  | 'panic';

export interface MidiUiEvent {
  kind: MidiUiEventKind;
  channel: number;
  pitch: number;
  raw_velocity: number;
  velocity: number;
  down: boolean;
  value: number;
  audio_beat: number;
  transport_playing: boolean;
}
