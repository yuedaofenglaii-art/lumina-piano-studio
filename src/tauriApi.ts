import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import type {
  AudioBackendInfo,
  AudioExportFormat,
  AudioOutputMode,
  BankInfo,
  DspState,
  EngineStatus,
  MidiInputConfig,
  MidiInputStatus,
  MidiUiEvent,
  ProjectData,
  TrackInstrument,
} from './types';

function sanitizeFileName(raw: string, fallback: string): string {
  const withoutCtrl = Array.from(raw, (ch) => (ch.charCodeAt(0) < 32 ? '_' : ch)).join('');
  const cleaned = withoutCtrl
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!cleaned || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

function buildDefaultSavePath(
  defaultName: string,
  ext: string,
  fallback: string,
  currentFilePath?: string,
): string {
  const safeBase = sanitizeFileName(defaultName, fallback).replace(
    new RegExp(`\\.${ext}$`, 'i'),
    '',
  );
  const fileName = `${safeBase || fallback}.${ext}`;
  if (currentFilePath) {
    const sepIdx = Math.max(currentFilePath.lastIndexOf('\\'), currentFilePath.lastIndexOf('/'));
    if (sepIdx >= 0) {
      return `${currentFilePath.slice(0, sepIdx + 1)}${fileName}`;
    }
  }
  return fileName;
}

export const api = {
  getEngineStatus: () => invoke<EngineStatus>('get_engine_status'),
  setAudioMode: (mode: AudioOutputMode) => invoke<AudioBackendInfo>('set_audio_mode', { mode }),
  getBanks: () => invoke<BankInfo[]>('get_banks'),

  noteOn: (trackIdx: number, pitch: number, velocity: number) =>
    invoke<void>('note_on', { trackIdx, pitch, velocity }),

  noteOff: (trackIdx: number, pitch: number) =>
    invoke<void>('note_off', { trackIdx, pitch }),

  triggerChord: (trackIdx: number, pitches: number[], velocities: number[], arpStepMs: number) =>
    invoke<void>('trigger_chord', { trackIdx, pitches, velocities, arpStepMs }),

  releaseChord: (trackIdx: number) =>
    invoke<void>('release_chord', { trackIdx }),

  setSustain: (trackIdx: number, down: boolean) =>
    invoke<void>('set_sustain', { trackIdx, down }),

  allNotesOff: () => invoke<void>('all_notes_off'),

  getMidiInputStatus: () => invoke<MidiInputStatus>('get_midi_input_status'),

  refreshMidiDevices: () => invoke<MidiInputStatus>('refresh_midi_devices'),

  setMidiInputConfig: (config: MidiInputConfig) =>
    invoke<MidiInputStatus>('set_midi_input_config', { config }),

  setMidiActiveTrack: (trackIdx: number) =>
    invoke<void>('set_midi_active_track', { trackIdx }),

  onMidiInputBatch: (handler: (events: MidiUiEvent[]) => void): Promise<UnlistenFn> =>
    listen<MidiUiEvent[]>('midi-input-batch', (ev) => handler(ev.payload)),

  onMidiStatusChanged: (handler: (status: MidiInputStatus) => void): Promise<UnlistenFn> =>
    listen<MidiInputStatus>('midi-status-changed', (ev) => handler(ev.payload)),

  setTrackInstrument: (trackIdx: number, instrument: TrackInstrument) =>
    invoke<void>('set_track_instrument', { trackIdx, instrument }),

  setMasterDsp: (dsp: DspState) =>
    invoke<void>('set_master_dsp', {
      tone: dsp.tone,
      reverbMix: dsp.reverb_mix,
      reverbSize: dsp.reverb_size,
      resonance: dsp.resonance,
      masterGain: dsp.master_gain,
    }),

  syncProject: (project: ProjectData) =>
    invoke<void>('sync_project', { project }),

  transportControl: (action: 'play' | 'pause' | 'stop' | 'seek', beat?: number) =>
    invoke<void>('transport_control', { action, beat: beat ?? null }),

  importSoundfont: (path: string) =>
    invoke<BankInfo>('import_soundfont', { path }),

  importMidi: (path: string) =>
    invoke<ProjectData>('import_midi', { path }),

  exportMidi: (path: string, project: ProjectData) =>
    invoke<void>('export_midi', { path, project }),

  exportWav: (path: string, project: ProjectData) =>
    invoke<void>('export_wav', { path, project }),

  exportAudio: (path: string, project: ProjectData, format: AudioExportFormat) =>
    invoke<void>('export_audio', { path, project, format }),

  saveWorkspaceAutosave: (jsonData: string) =>
    invoke<void>('save_workspace_autosave', { jsonData }),

  loadWorkspaceAutosave: () =>
    invoke<string | null>('load_workspace_autosave'),

  saveLuminaProject: (path: string, project: ProjectData) =>
    invoke<void>('save_lumina_project', { path, project }),

  loadLuminaProject: (path: string) =>
    invoke<ProjectData>('load_lumina_project', { path }),

  pickSoundfontFile: () =>
    open({
      title: '导入音色库 (.sf2 / .sfz)',
      multiple: false,
      filters: [{ name: '音色库文件', extensions: ['sf2', 'sfz'] }],
    }),

  pickMidiFile: () =>
    open({
      title: '导入 MIDI 乐曲',
      multiple: false,
      filters: [{ name: 'MIDI 文件', extensions: ['mid', 'midi'] }],
    }),

  pickLuminaProjectFile: () =>
    open({
      title: '打开 Lumina 工程文件 (.lumina)',
      multiple: false,
      filters: [{ name: 'Lumina 工程', extensions: ['lumina', 'json'] }],
    }),

  pickSaveLuminaProject: (defaultName: string, currentFilePath?: string) =>
    save({
      title: '保存 Lumina 工程 (.lumina)',
      defaultPath: buildDefaultSavePath(defaultName, 'lumina', 'lumina-piece', currentFilePath),
      filters: [{ name: 'Lumina 工程', extensions: ['lumina'] }],
    }),

  pickSaveWav: (defaultName: string, currentFilePath?: string) =>
    save({
      title: '导出高保真 WAV 音频',
      defaultPath: buildDefaultSavePath(defaultName, 'wav', 'piano-piece', currentFilePath),
      filters: [{ name: 'WAV 无损音频', extensions: ['wav'] }],
    }),

  pickSaveAudio: (
    defaultName: string,
    format: AudioExportFormat,
    currentFilePath?: string,
  ) => {
    const meta: Record<
      AudioExportFormat,
      { title: string; ext: string; filterName: string }
    > = {
      mp3_320: {
        title: '导出 MP3 音频 (320 kbps 极高音质)',
        ext: 'mp3',
        filterName: 'MP3 音频',
      },
      mp3_v0: {
        title: '导出 MP3 音频 (V0 VBR 便携高质)',
        ext: 'mp3',
        filterName: 'MP3 音频',
      },
      flac24: {
        title: '导出 FLAC 无损压缩音频 (24-bit)',
        ext: 'flac',
        filterName: 'FLAC 无损音频',
      },
      wav24: {
        title: '导出高保真 WAV 音频 (24-bit)',
        ext: 'wav',
        filterName: 'WAV 无损音频',
      },
    };
    const cfg = meta[format];
    return save({
      title: cfg.title,
      defaultPath: buildDefaultSavePath(defaultName, cfg.ext, 'piano-piece', currentFilePath),
      filters: [{ name: cfg.filterName, extensions: [cfg.ext] }],
    });
  },

  pickSaveMidi: (defaultName: string, currentFilePath?: string) =>
    save({
      title: '导出 MIDI 工程',
      defaultPath: buildDefaultSavePath(defaultName, 'mid', 'piano-piece', currentFilePath),
      filters: [{ name: 'MIDI 文件', extensions: ['mid'] }],
    }),
};
