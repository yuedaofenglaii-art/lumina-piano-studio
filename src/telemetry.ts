export interface AudioTelemetry {
  currentBeat: number;
  isPlaying: boolean;
  peakL: number;
  peakR: number;
  soundingNotes: readonly number[];
}

type TelemetryListener = (t: AudioTelemetry) => void;
type RewindListener = () => void;

class TelemetryBus {
  private latest: AudioTelemetry = {
    currentBeat: 0,
    isPlaying: false,
    peakL: 0,
    peakR: 0,
    soundingNotes: [],
  };
  private listeners = new Set<TelemetryListener>();
  private rewindListeners = new Set<RewindListener>();

  get(): AudioTelemetry {
    return this.latest;
  }

  emit(next: AudioTelemetry): void {
    this.latest = next;
    this.listeners.forEach((fn) => fn(next));
  }

  subscribe(fn: TelemetryListener): () => void {
    this.listeners.add(fn);
    fn(this.latest);
    return () => {
      this.listeners.delete(fn);
    };
  }

  emitRewind(): void {
    this.rewindListeners.forEach((fn) => fn());
  }

  subscribeRewind(fn: RewindListener): () => void {
    this.rewindListeners.add(fn);
    return () => {
      this.rewindListeners.delete(fn);
    };
  }
}

export const audioTelemetry = new TelemetryBus();

export interface MidiActivitySnapshot {
  lastLabel: string;
  rawVelocity: number;
  mappedVelocity: number;
  sustainDown: boolean;
  softDown: boolean;
  pitchBend: number;
  seq: number;
}

type MidiActivityListener = (snap: MidiActivitySnapshot) => void;

class MidiActivityBus {
  private latest: MidiActivitySnapshot = {
    lastLabel: '等待 MIDI 键盘信号...',
    rawVelocity: 0,
    mappedVelocity: 0,
    sustainDown: false,
    softDown: false,
    pitchBend: 8192,
    seq: 0,
  };
  private listeners = new Set<MidiActivityListener>();

  get(): MidiActivitySnapshot {
    return this.latest;
  }

  emit(patch: Partial<Omit<MidiActivitySnapshot, 'seq'>>): void {
    this.latest = {
      ...this.latest,
      ...patch,
      seq: this.latest.seq + 1,
    };
    this.listeners.forEach((fn) => fn(this.latest));
  }

  subscribe(fn: MidiActivityListener): () => void {
    this.listeners.add(fn);
    fn(this.latest);
    return () => {
      this.listeners.delete(fn);
    };
  }
}

export const midiActivity = new MidiActivityBus();
