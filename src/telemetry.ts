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
