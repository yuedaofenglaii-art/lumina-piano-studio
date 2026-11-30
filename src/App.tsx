import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  buildChromaticMap,
  buildScale21Map,
  createEmptyDraftProject,
  createLyricalDemoProject,
  detectChordName,
  midiToName,
} from './musicTheory';
import { api } from './tauriApi';
import { audioTelemetry, midiActivity } from './telemetry';
import { TopBar } from './components/TopBar';
import { TabBar } from './components/TabBar';
import { StudioSidebar } from './components/StudioSidebar';
import { PlayView } from './components/PlayView';
import { ArrangerView } from './components/ArrangerView';
import { WaterfallCanvas } from './components/WaterfallCanvas';
import { PianoKeyboard } from './components/PianoKeyboard';
import { ConfirmCloseModal, type PendingClosePrompt } from './components/ConfirmCloseModal';
import type {
  AudioBackendInfo,
  AudioExportFormat,
  BankInfo,
  DspState,
  KeyboardLayoutMode,
  MidiInputConfig,
  MidiInputStatus,
  MidiUiEvent,
  NoteEvent,
  PedalEvent,
  ProjectData,
  ProjectTab,
  ScaleId,
  TrackConfig,
  TrackInstrument,
  WorkspaceAutosave,
} from './types';

const TRACK_COLORS = [
  '#e8b452',
  '#5bb5f0',
  '#7cd68b',
  '#d97cf0',
  '#f08a5b',
  '#64d8cb',
  '#f06292',
  '#a5b4fc',
];

const DEFAULT_DSP: DspState = {
  tone: 0.05,
  reverb_mix: 0.28,
  reverb_size: 0.68,
  resonance: 0.38,
  master_gain: 0.92,
};

const MIDI_CONFIG_STORAGE_KEY = 'lumina.midiInputConfig.v1';

function loadSavedMidiConfig(): MidiInputConfig | null {
  try {
    const raw = window.localStorage.getItem(MIDI_CONFIG_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<MidiInputConfig>;
    const mode =
      parsed.mode === 'all' || parsed.mode === 'device' || parsed.mode === 'disabled'
        ? parsed.mode
        : 'all';
    const curve =
      parsed.velocity_curve === 'soft' ||
      parsed.velocity_curve === 'linear' ||
      parsed.velocity_curve === 'piano_plus' ||
      parsed.velocity_curve === 'hard' ||
      parsed.velocity_curve === 'fixed'
        ? parsed.velocity_curve
        : 'linear';
    return {
      mode,
      selected_device:
        typeof parsed.selected_device === 'string' && parsed.selected_device.trim()
          ? parsed.selected_device
          : null,
      channel_filter:
        typeof parsed.channel_filter === 'number' &&
        parsed.channel_filter >= 1 &&
        parsed.channel_filter <= 16
          ? Math.round(parsed.channel_filter)
          : null,
      transpose:
        typeof parsed.transpose === 'number'
          ? Math.max(-12, Math.min(12, Math.round(parsed.transpose)))
          : 0,
      velocity_curve: curve,
      fixed_velocity:
        typeof parsed.fixed_velocity === 'number'
          ? Math.max(1, Math.min(127, Math.round(parsed.fixed_velocity)))
          : 96,
      invert_sustain: Boolean(parsed.invert_sustain),
    };
  } catch {
    return null;
  }
}

function createInitialTabs(): { tabs: ProjectTab[]; activeId: string } {
  const demoTab: ProjectTab = {
    id: 'tab-demo',
    project: createLyricalDemoProject(),
    sourceKind: 'demo',
    dirty: false,
    activeTrackIdx: 0,
    dsp: { ...DEFAULT_DSP },
  };
  const draftTab: ProjectTab = {
    id: 'tab-draft-1',
    project: createEmptyDraftProject(1),
    sourceKind: 'draft',
    dirty: false,
    activeTrackIdx: 0,
    dsp: { ...DEFAULT_DSP },
  };
  return { tabs: [demoTab, draftTab], activeId: demoTab.id };
}

function nowTimeLabel(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function normalizeFilePath(filePath: string): string {
  return filePath.replace(/\//g, '\\').toLowerCase();
}

function extractFileNameFromPath(filePath: string): string {
  const sepIdx = Math.max(filePath.lastIndexOf('\\'), filePath.lastIndexOf('/'));
  return (sepIdx >= 0 ? filePath.slice(sepIdx + 1) : filePath).trim();
}

function extractLuminaTitleFromPath(filePath: string): string {
  return extractFileNameFromPath(filePath).replace(/\.(lumina|json)$/i, '').trim();
}

function formatWindowTitle(
  tabTitleRaw: string,
  filePath: string | undefined,
  sourceKind: ProjectTab['sourceKind'],
  dirty: boolean,
): string {
  const devPrefix = import.meta.env.DEV ? '[DEV] ' : '';
  const appTitle = 'Lumina Piano Studio';
  const dirtyMark = dirty ? ' *' : '';
  const tabTitle = tabTitleRaw.trim() || '未命名工程';
  if ((sourceKind === 'lumina' || sourceKind === 'midi') && filePath) {
    const fileName = extractFileNameFromPath(filePath);
    const fileStem = fileName.replace(/\.(lumina|json|mid|midi)$/i, '').trim();
    if (fileName) {
      if (tabTitle === fileStem) {
        return `${devPrefix}${fileName}${dirtyMark} — ${appTitle}`;
      }
      return `${devPrefix}${tabTitle} (${fileName})${dirtyMark} — ${appTitle}`;
    }
  }
  return `${devPrefix}${tabTitle}${dirtyMark} — ${appTitle}`;
}

function hasUnsavedChanges(tab: ProjectTab): boolean {
  if (!tab.dirty) return false;
  if (
    tab.sourceKind === 'draft' &&
    tab.project.notes.length === 0 &&
    tab.project.pedals.length === 0 &&
    /^临时草稿\s+\d+$/.test(tab.project.title)
  ) {
    return false;
  }
  return true;
}

export function App() {
  const initial = useMemo(() => createInitialTabs(), []);
  const [viewMode, setViewMode] = useState<'play' | 'arrange'>('play');
  const [tabs, setTabs] = useState<ProjectTab[]>(initial.tabs);
  const [activeTabId, setActiveTabId] = useState<string>(initial.activeId);
  const [workspaceRestored, setWorkspaceRestored] = useState<boolean>(false);
  const [autosaveStatus, setAutosaveStatus] = useState<string>('工作区草稿自动备份');
  const [closePrompt, setClosePrompt] = useState<PendingClosePrompt | null>(null);
  const [isConfirmSaving, setIsConfirmSaving] = useState<boolean>(false);

  const [pianoReady, setPianoReady] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<string>('正在连接音频引擎...');
  const [audioBackend, setAudioBackend] = useState<AudioBackendInfo | null>(null);
  const [isSwitchingAudioMode, setIsSwitchingAudioMode] = useState<boolean>(false);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [banks, setBanks] = useState<BankInfo[]>([]);
  const [dsp, setDsp] = useState<DspState>(DEFAULT_DSP);

  // Per-tab Undo / Redo stacks
  const [historyMap, setHistoryMap] = useState<
    Record<string, { undo: ProjectData[]; redo: ProjectData[] }>
  >({});

  // Keyboard & Playing state
  const [layoutMode, setLayoutMode] = useState<KeyboardLayoutMode>('scale21');
  const [rootSemi, setRootSemi] = useState<number>(0);
  const [scaleId, setScaleId] = useState<ScaleId>('major');
  const [octaveOffset, setOctaveOffset] = useState<number>(0);
  const [baseVelocity, setBaseVelocity] = useState<number>(84);
  const [humanize, setHumanize] = useState<boolean>(true);
  const [highlightScale, setHighlightScale] = useState<boolean>(true);
  const [pianoCollapsed, setPianoCollapsed] = useState<boolean>(false);

  const [localActiveNotes, setLocalActiveNotes] = useState<Set<number>>(new Set());
  const [engineSoundingSet, setEngineSoundingSet] = useState<Set<number>>(new Set());
  const [sustainDown, setSustainDown] = useState<boolean>(false);
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [recordedCount, setRecordedCount] = useState<number>(0);
  const [exportingAudioFormat, setExportingAudioFormat] = useState<AudioExportFormat | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Native Rust (`midir`) MIDI input state
  const [midiStatus, setMidiStatus] = useState<MidiInputStatus | null>(null);
  const [isRefreshingMidi, setIsRefreshingMidi] = useState<boolean>(false);
  const [midiPopoverOpenSeq, setMidiPopoverOpenSeq] = useState<number>(0);

  const pressedKeysRef = useRef<Map<string, number>>(new Map());
  const spaceSustainHeldRef = useRef<boolean>(false);
  const prevConnectedMidiRef = useRef<string[] | null>(null);
  const midiConfigReqSeqRef = useRef<number>(0);
  const localNoteCountsRef = useRef<Map<number, number>>(new Map());
  const localNotesRafRef = useRef<number | null>(null);
  const recStartMsRef = useRef<number>(0);
  const recUsesTransportRef = useRef<boolean>(false);
  const recOpenNotesRef = useRef<Map<number, { startBeat: number; vel: number }>>(new Map());
  const recOpenPedalRef = useRef<number | null>(null);
  const arpTimersRef = useRef<number[]>([]);
  const activeArpPitchesRef = useRef<Set<number>>(new Set());
  const toastTimerRef = useRef<number | null>(null);
  const draftCounterRef = useRef<number>(2);
  const lastBanksVersionRef = useRef<number>(-1);
  const fetchingBanksRef = useRef<boolean>(false);
  const isSavingRef = useRef<boolean>(false);
  const projectBpmRef = useRef<number>(84);
  const rewindGuardUntilRef = useRef<number>(0);
  const beatSyncRef = useRef<{ beat: number; ms: number; playing: boolean; bpm: number }>({
    beat: 0,
    ms: 0,
    playing: false,
    bpm: 84,
  });

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0],
    [tabs, activeTabId],
  );
  const project = activeTab.project;
  useEffect(() => {
    projectBpmRef.current = project.bpm;
  }, [project.bpm]);

  // Keep OS window title & document title synchronized with the active tab / opened filename
  const activeTabTitle = activeTab.project.title;
  const activeTabFilePath = activeTab.filePath;
  const activeTabSourceKind = activeTab.sourceKind;
  const activeTabDirty = activeTab.dirty;
  useEffect(() => {
    const nextTitle = formatWindowTitle(
      activeTabTitle,
      activeTabFilePath,
      activeTabSourceKind,
      activeTabDirty,
    );
    document.title = nextTitle;
    try {
      getCurrentWindow().setTitle(nextTitle).catch(() => {});
    } catch {
      // ignore outside Tauri runtime
    }
  }, [activeTabTitle, activeTabFilePath, activeTabSourceKind, activeTabDirty]);
  const activeTrackIdx = Math.min(activeTab.activeTrackIdx, Math.max(0, project.tracks.length - 1));
  const activeTrackMuted = Boolean(project.tracks[activeTrackIdx]?.mute);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      arpTimersRef.current.forEach((id) => window.clearTimeout(id));
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (localNotesRafRef.current !== null) window.cancelAnimationFrame(localNotesRafRef.current);
    };
  }, []);

  // Ensure Rust engine starts clean (no stale playback or stuck notes across reloads) & silence on unload
  useEffect(() => {
    api.transportControl('stop').catch(() => {});
    api.allNotesOff().catch(() => {});
    const onBeforeUnload = () => {
      api.transportControl('stop').catch(() => {});
      api.allNotesOff().catch(() => {});
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Disable native WebView2 browser context menu in production build; keep enabled in DEV for inspection
  useEffect(() => {
    if (import.meta.env.DEV) return;
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        ((target.tagName === 'INPUT' &&
          !['range', 'checkbox', 'radio', 'button', 'submit', 'color'].includes(
            (target as HTMLInputElement).type.toLowerCase(),
          )) ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
    };
    window.addEventListener('contextmenu', onContextMenu);
    return () => window.removeEventListener('contextmenu', onContextMenu);
  }, []);

  // Load workspace autosave on startup
  useEffect(() => {
    let mounted = true;
    api
      .loadWorkspaceAutosave()
      .then((raw) => {
        if (!mounted || !raw) {
          setWorkspaceRestored(true);
          return;
        }
        try {
          const parsed = JSON.parse(raw) as WorkspaceAutosave;
          if (Array.isArray(parsed.tabs) && parsed.tabs.length > 0) {
            let maxDraftNum = 1;
            const normalizedTabs = parsed.tabs.map((t) => {
              const m = /^临时草稿\s+(\d+)$/.exec(t.project?.title ?? '');
              if (m) {
                maxDraftNum = Math.max(maxDraftNum, Number(m[1]));
              }
              if (t.sourceKind === 'lumina' && t.filePath && !t.dirty) {
                const fileStem = extractLuminaTitleFromPath(t.filePath);
                if (fileStem && t.project.title !== fileStem) {
                  return { ...t, project: { ...t.project, title: fileStem } };
                }
              }
              return t;
            });
            draftCounterRef.current = maxDraftNum + 1;
            setTabs(normalizedTabs);
            const targetId = normalizedTabs.some((t) => t.id === parsed.activeTabId)
              ? parsed.activeTabId
              : normalizedTabs[0].id;
            setActiveTabId(targetId);
            const active = normalizedTabs.find((t) => t.id === targetId);
            if (active?.dsp) setDsp(active.dsp);
            setAutosaveStatus(`已恢复上次工作区 (${parsed.savedAt ?? ''})`);
          }
        } catch {
          // ignore corrupted autosave
        } finally {
          setWorkspaceRestored(true);
        }
      })
      .catch(() => {
        setWorkspaceRestored(true);
      });
    return () => {
      mounted = false;
    };
  }, []);

  const tabsRef = useRef<ProjectTab[]>(tabs);
  const activeTabIdRef = useRef<string>(activeTabId);
  useEffect(() => {
    tabsRef.current = tabs;
    activeTabIdRef.current = activeTabId;
  }, [tabs, activeTabId]);

  const flushWorkspaceAutosave = useCallback(
    async (overrideTabs?: ProjectTab[], overrideActiveId?: string, silentStatus = false) => {
      const stamp = nowTimeLabel();
      const payload: WorkspaceAutosave = {
        tabs: overrideTabs ?? tabsRef.current,
        activeTabId: overrideActiveId ?? activeTabIdRef.current,
        autoSaveToDisk: false,
        savedAt: stamp,
      };
      try {
        await api.saveWorkspaceAutosave(JSON.stringify(payload));
        if (!silentStatus) {
          setAutosaveStatus(`工作区草稿已备份 ${stamp}`);
        }
      } catch {
        // ignore outside Tauri
      }
    },
    [],
  );

  // Background workspace recovery backup (1.5s debounce; never silently overwrites .lumina files)
  useEffect(() => {
    if (!workspaceRestored) return;
    const timer = window.setTimeout(() => {
      void flushWorkspaceAutosave(tabs, activeTabId);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [tabs, activeTabId, workspaceRestored, flushWorkspaceAutosave]);

  // Intercept OS window close to flush autosave & confirm unsaved .lumina files
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    try {
      const win = getCurrentWindow();
      win
        .onCloseRequested(async (event) => {
          event.preventDefault();
          await flushWorkspaceAutosave();
          const dirtyLumina = tabsRef.current.filter(
            (t) => t.sourceKind === 'lumina' && Boolean(t.filePath) && t.dirty,
          );
          if (dirtyLumina.length > 0) {
            setClosePrompt({ kind: 'window', dirtyTabs: dirtyLumina });
            return;
          }
          api.transportControl('stop').catch(() => {});
          api.allNotesOff().catch(() => {});
          await win.destroy();
        })
        .then((fn) => {
          unlisten = fn;
        })
        .catch(() => {});
    } catch {
      // ignore outside Tauri
    }
    return () => {
      unlisten?.();
    };
  }, [flushWorkspaceAutosave]);

  // Poll lightweight engine status; push fast VU/beat telemetry without triggering App re-renders!
  useEffect(() => {
    let mounted = true;
    const poll = async () => {
      try {
        const st = await api.getEngineStatus();
        if (!mounted) return;

        // Ignore stale in-flight poll snapshots that left Rust before a Stop/Rewind command landed
        const guardActive = performance.now() < rewindGuardUntilRef.current;
        const stalePreStop = guardActive && (st.is_playing || st.current_beat > 0.05);
        const effectiveBeat = stalePreStop ? 0 : st.current_beat;
        const effectivePlaying = stalePreStop ? false : st.is_playing;
        if (!stalePreStop && guardActive) {
          rewindGuardUntilRef.current = 0;
        }

        audioTelemetry.emit({
          currentBeat: effectiveBeat,
          isPlaying: effectivePlaying,
          peakL: st.peak_l,
          peakR: st.peak_r,
          soundingNotes: stalePreStop ? [] : st.sounding_notes,
        });

        setPianoReady(st.piano_ready);
        setStatusMessage(st.status_message);
        setIsPlaying(effectivePlaying);
        setAudioBackend((prev) => {
          if (
            prev &&
            prev.mode === st.audio_mode &&
            prev.backend_label === st.audio_backend &&
            prev.device_name === st.audio_device &&
            prev.sample_rate === st.sample_rate &&
            prev.buffer_frames === st.buffer_frames &&
            prev.is_bluetooth === st.is_bluetooth
          ) {
            return prev;
          }
          return {
            mode: st.audio_mode,
            backend_label: st.audio_backend,
            device_name: st.audio_device,
            sample_rate: st.sample_rate,
            buffer_frames: st.buffer_frames,
            latency_ms: st.output_latency_ms,
            is_bluetooth: st.is_bluetooth,
          };
        });

        beatSyncRef.current = {
          beat: st.current_beat,
          ms: performance.now(),
          playing: st.is_playing,
          bpm: projectBpmRef.current,
        };

        // Only update sounding Set if pitches actually changed (avoids 25fps 88-key re-renders!)
        setEngineSoundingSet((prev) => {
          if (prev.size === st.sounding_notes.length && st.sounding_notes.every((n) => prev.has(n))) {
            return prev;
          }
          return new Set(st.sounding_notes);
        });

        // Commit banks_version ONLY after getBanks() resolves while still mounted (prevents race dropping banks!)
        const ver = st.banks_version;
        if (ver !== lastBanksVersionRef.current && !fetchingBanksRef.current) {
          fetchingBanksRef.current = true;
          try {
            const nextBanks = await api.getBanks();
            if (mounted) {
              setBanks(nextBanks);
              lastBanksVersionRef.current = ver;
            }
          } finally {
            fetchingBanksRef.current = false;
          }
        }
      } catch {
        // ignore outside tauri
      }
    };
    poll();
    const intervalMs = isPlaying ? 40 : 120;
    const id = window.setInterval(poll, intervalMs);
    return () => {
      mounted = false;
      window.clearInterval(id);
    };
  }, [isPlaying]);

  // Sync active project to Rust sequencer (wait until workspaceRestored to avoid syncing placeholder demo first)
  useEffect(() => {
    if (!workspaceRestored) return;
    const t = window.setTimeout(() => {
      api.syncProject(project).catch(() => {});
    }, 30);
    return () => window.clearTimeout(t);
  }, [project, workspaceRestored]);

  // Sync DSP params
  useEffect(() => {
    api.setMasterDsp(dsp).catch(() => {});
  }, [dsp]);

  const handleDspChange = useCallback(
    (next: DspState) => {
      setDsp(next);
      setTabs((prev) =>
        prev.map((t) => (t.id === activeTabId ? { ...t, dsp: next, dirty: true } : t)),
      );
    },
    [activeTabId],
  );

  // Merge local keys + Rust sounding_notes (stable reference when unchanged)
  const mergedActiveNotes = useMemo(() => {
    if (engineSoundingSet.size === 0) return localActiveNotes;
    if (localActiveNotes.size === 0) return engineSoundingSet;
    const s = new Set<number>(localActiveNotes);
    for (const n of engineSoundingSet) {
      s.add(n);
    }
    return s;
  }, [localActiveNotes, engineSoundingSet]);

  const detectedChord = useMemo(
    () => detectChordName(Array.from(mergedActiveNotes)),
    [mergedActiveNotes],
  );

  // Undo / Redo helpers for current tab
  const currentHistory = historyMap[activeTabId] ?? { undo: [], redo: [] };

  const commitHistorySnapshot = useCallback(() => {
    setHistoryMap((prev) => {
      const cur = prev[activeTabId] ?? { undo: [], redo: [] };
      const nextUndo = [...cur.undo.slice(-39), structuredClone(project)];
      return { ...prev, [activeTabId]: { undo: nextUndo, redo: [] } };
    });
  }, [activeTabId, project]);

  const updateActiveProject = useCallback(
    (updater: (prev: ProjectData) => ProjectData, recordHistory = true) => {
      if (recordHistory) {
        commitHistorySnapshot();
      }
      setTabs((prev) =>
        prev.map((t) =>
          t.id === activeTabId ? { ...t, project: updater(t.project), dirty: true } : t,
        ),
      );
    },
    [activeTabId, commitHistorySnapshot],
  );

  const handleUndo = useCallback(() => {
    const cur = historyMap[activeTabId];
    if (!cur || cur.undo.length === 0) return;
    const prevProj = cur.undo[cur.undo.length - 1];
    setHistoryMap((m) => ({
      ...m,
      [activeTabId]: {
        undo: cur.undo.slice(0, -1),
        redo: [...cur.redo, structuredClone(project)],
      },
    }));
    setTabs((prev) =>
      prev.map((t) => (t.id === activeTabId ? { ...t, project: prevProj, dirty: true } : t)),
    );
  }, [activeTabId, historyMap, project]);

  const handleRedo = useCallback(() => {
    const cur = historyMap[activeTabId];
    if (!cur || cur.redo.length === 0) return;
    const nextProj = cur.redo[cur.redo.length - 1];
    setHistoryMap((m) => ({
      ...m,
      [activeTabId]: {
        undo: [...cur.undo, structuredClone(project)],
        redo: cur.redo.slice(0, -1),
      },
    }));
    setTabs((prev) =>
      prev.map((t) => (t.id === activeTabId ? { ...t, project: nextProj, dirty: true } : t)),
    );
  }, [activeTabId, historyMap, project]);

  const scheduleLocalNotesFlush = useCallback(() => {
    if (localNotesRafRef.current !== null) return;
    localNotesRafRef.current = window.requestAnimationFrame(() => {
      localNotesRafRef.current = null;
      setLocalActiveNotes(new Set(localNoteCountsRef.current.keys()));
    });
  }, []);

  const releaseAllLocalInputs = useCallback((sendEnginePanic = true) => {
    arpTimersRef.current.forEach((id) => window.clearTimeout(id));
    arpTimersRef.current = [];
    activeArpPitchesRef.current.clear();
    pressedKeysRef.current.clear();
    spaceSustainHeldRef.current = false;
    localNoteCountsRef.current.clear();
    if (localNotesRafRef.current !== null) {
      window.cancelAnimationFrame(localNotesRafRef.current);
      localNotesRafRef.current = null;
    }
    setLocalActiveNotes(new Set());
    setSustainDown(false);
    if (sendEnginePanic) {
      api.allNotesOff().catch(() => {});
    }
  }, []);

  const handleToggleAudioMode = useCallback(async () => {
    if (isSwitchingAudioMode || !audioBackend) return;
    const nextMode = audioBackend.mode === 'exclusive' ? 'shared_low_latency' : 'exclusive';
    setIsSwitchingAudioMode(true);
    try {
      const info = await api.setAudioMode(nextMode);
      setAudioBackend(info);
      showToast(
        info.mode === 'exclusive'
          ? `已切换至 WASAPI 独占极速模式 (${info.buffer_frames}帧 · ${info.latency_ms.toFixed(1)}ms)`
          : `已切回 ${info.backend_label} (${info.buffer_frames}帧 · ${info.latency_ms.toFixed(1)}ms)`,
      );
    } catch (e) {
      showToast(String(e));
    } finally {
      setIsSwitchingAudioMode(false);
    }
  }, [audioBackend, isSwitchingAudioMode, showToast]);

  const getRecBeat = useCallback(() => {
    if (recUsesTransportRef.current || beatSyncRef.current.playing) {
      const bs = beatSyncRef.current;
      const dtSec = bs.playing ? Math.max(0, (performance.now() - bs.ms) / 1000) : 0;
      return Math.max(0, bs.beat + (dtSec * Math.max(20, bs.bpm)) / 60);
    }
    const elapsedSec = (performance.now() - recStartMsRef.current) / 1000;
    return Math.max(0, (elapsedSec * project.bpm) / 60);
  }, [project.bpm]);

  const finishRecording = useCallback(
    (notify: boolean) => {
      if (!isRecording) return;
      const endBeat = getRecBeat();
      const flushedNotes: NoteEvent[] = [];
      recOpenNotesRef.current.forEach((openNote, pitch) => {
        const dur = Math.max(0.125, endBeat - openNote.startBeat);
        flushedNotes.push({
          id: `rec-${Date.now()}-${pitch}-${Math.random().toString(36).slice(2, 5)}`,
          track_idx: activeTrackIdx,
          pitch,
          start_beat: Math.round(openNote.startBeat * 16) / 16,
          duration_beats: Math.round(dur * 16) / 16,
          velocity: openNote.vel,
        });
      });
      let flushedPedal: PedalEvent | null = null;
      if (recOpenPedalRef.current !== null) {
        const startB = recOpenPedalRef.current;
        const dur = Math.max(0.25, endBeat - startB);
        flushedPedal = {
          id: `recp-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          track_idx: activeTrackIdx,
          start_beat: Math.round(startB * 16) / 16,
          duration_beats: Math.round(dur * 16) / 16,
        };
      }
      if (flushedNotes.length > 0 || flushedPedal) {
        setRecordedCount((c) => c + flushedNotes.length);
        updateActiveProject(
          (prev) => {
            const bpb = Math.max(1, prev.beats_per_bar || 4);
            let maxEnd = prev.total_beats;
            for (const n of flushedNotes) {
              maxEnd = Math.max(maxEnd, n.start_beat + n.duration_beats);
            }
            if (flushedPedal) {
              maxEnd = Math.max(maxEnd, flushedPedal.start_beat + flushedPedal.duration_beats);
            }
            return {
              ...prev,
              total_beats: maxEnd > prev.total_beats ? Math.ceil(maxEnd / bpb) * bpb : prev.total_beats,
              notes: flushedNotes.length > 0 ? [...prev.notes, ...flushedNotes] : prev.notes,
              pedals: flushedPedal ? [...prev.pedals, flushedPedal] : prev.pedals,
            };
          },
          false,
        );
      }
      setIsRecording(false);
      recUsesTransportRef.current = false;
      recOpenNotesRef.current.clear();
      recOpenPedalRef.current = null;
      if (notify) {
        showToast('录制已结束，可在编排室精修');
      }
    },
    [isRecording, getRecBeat, activeTrackIdx, updateActiveProject, showToast],
  );

  // Release sustain/held keys when switching views so neither Play nor Arranger leaves stuck notes
  const handleViewChange = useCallback(
    (nextView: 'play' | 'arrange') => {
      if (nextView === viewMode) return;
      releaseAllLocalInputs();
      setViewMode(nextView);
    },
    [viewMode, releaseAllLocalInputs],
  );

  // Tab Actions
  const handleSelectTab = (id: string) => {
    if (id === activeTabId) return;
    if (isRecording) finishRecording(false);
    api.transportControl('stop').catch(() => {});
    releaseAllLocalInputs();
    setActiveTabId(id);
    const target = tabs.find((t) => t.id === id);
    if (target?.dsp) setDsp(target.dsp);
    if (target) {
      api.syncProject(target.project).catch(() => {});
    }
  };

  const handleNewDraft = () => {
    if (isRecording) finishRecording(false);
    api.transportControl('stop').catch(() => {});
    releaseAllLocalInputs();
    const idx = draftCounterRef.current++;
    const newTab: ProjectTab = {
      id: `tab-draft-${Date.now()}`,
      project: createEmptyDraftProject(idx),
      sourceKind: 'draft',
      dirty: false,
      activeTrackIdx: 0,
      dsp: { ...dsp },
    };
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
    setViewMode('arrange');
  };

  const performCloseTab = useCallback(
    (id: string) => {
      const currentTabs = tabsRef.current;
      if (currentTabs.length <= 1) return;
      if (id === activeTabIdRef.current && isRecording) {
        finishRecording(false);
      }
      const idx = currentTabs.findIndex((t) => t.id === id);
      if (idx === -1) return;
      const nextTabs = currentTabs.filter((t) => t.id !== id);
      const nextActiveId =
        id === activeTabIdRef.current
          ? nextTabs[Math.max(0, idx - 1)].id
          : activeTabIdRef.current;

      setTabs(nextTabs);
      setHistoryMap((prev) => {
        if (!(id in prev)) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
      if (id === activeTabIdRef.current) {
        api.transportControl('stop').catch(() => {});
        releaseAllLocalInputs();
        const fallback = nextTabs[Math.max(0, idx - 1)];
        setActiveTabId(fallback.id);
        if (fallback.dsp) setDsp(fallback.dsp);
      }
      void flushWorkspaceAutosave(nextTabs, nextActiveId);
    },
    [isRecording, finishRecording, releaseAllLocalInputs, flushWorkspaceAutosave],
  );

  const handleCloseTab = (id: string) => {
    if (tabs.length <= 1) return;
    const target = tabs.find((t) => t.id === id);
    if (!target) return;
    if (hasUnsavedChanges(target)) {
      releaseAllLocalInputs();
      setClosePrompt({ kind: 'tab', tab: target });
      return;
    }
    performCloseTab(id);
  };

  const saveTabToDisk = useCallback(
    async (targetTab: ProjectTab, saveAs: boolean): Promise<boolean> => {
      if (isSavingRef.current) return false;
      isSavingRef.current = true;
      try {
        const latestTab = tabsRef.current.find((t) => t.id === targetTab.id) ?? targetTab;
        const existingLuminaPath =
          latestTab.sourceKind === 'lumina' && latestTab.filePath ? latestTab.filePath : undefined;

        let targetPath = saveAs ? undefined : existingLuminaPath;
        const pickedNewPath = !targetPath;
        if (!targetPath) {
          const picked = await api.pickSaveLuminaProject(
            latestTab.project.title || 'lumina-piece',
            latestTab.filePath,
          );
          if (!picked) return false;
          targetPath = picked;
        }

        const snapshotProject = latestTab.project;
        const snapshotDsp = latestTab.dsp ?? dsp;
        const stemTitle = pickedNewPath ? extractLuminaTitleFromPath(targetPath) : '';
        const nextTitle = stemTitle || snapshotProject.title;
        const projectToSave: ProjectData = {
          ...snapshotProject,
          title: nextTitle,
          dsp: snapshotDsp,
        };

        await api.saveLuminaProject(targetPath, projectToSave);

        const stamp = nowTimeLabel();
        const normalizedTarget = normalizeFilePath(targetPath);
        let detachedOtherTitle: string | null = null;
        const updatedTabs = tabsRef.current.map((t) => {
          if (t.id === latestTab.id) {
            const noConcurrentEdit = t.project === snapshotProject && t.dsp === latestTab.dsp;
            const nextProject = noConcurrentEdit
              ? projectToSave
              : { ...t.project, title: nextTitle };
            return {
              ...t,
              project: nextProject,
              sourceKind: 'lumina' as const,
              filePath: targetPath,
              dsp: t.dsp ?? snapshotDsp,
              dirty: !noConcurrentEdit,
              lastSavedAt: stamp,
            };
          }
          if (
            t.sourceKind === 'lumina' &&
            t.filePath &&
            normalizeFilePath(t.filePath) === normalizedTarget
          ) {
            detachedOtherTitle = t.project.title;
            return {
              ...t,
              sourceKind: 'draft' as const,
              filePath: undefined,
              dirty: true,
            };
          }
          return t;
        });

        tabsRef.current = updatedTabs;
        setTabs(updatedTabs);
        setAutosaveStatus(`已保存 ${stamp}`);
        void flushWorkspaceAutosave(updatedTabs, activeTabIdRef.current, true);

        const sepIdx = Math.max(targetPath.lastIndexOf('\\'), targetPath.lastIndexOf('/'));
        const savedFileName = sepIdx >= 0 ? targetPath.slice(sepIdx + 1) : targetPath;
        showToast(
          detachedOtherTitle
            ? `已保存工程: ${savedFileName}（已解除旧标签「${detachedOtherTitle}」的文件绑定）`
            : `已保存工程: ${savedFileName}`,
        );
        return true;
      } catch (e) {
        showToast(`保存失败: ${String(e)}`);
        return false;
      } finally {
        isSavingRef.current = false;
      }
    },
    [dsp, flushWorkspaceAutosave, showToast],
  );

  const handleConfirmSaveAndClose = useCallback(async () => {
    if (!closePrompt || isConfirmSaving) return;
    setIsConfirmSaving(true);
    try {
      if (closePrompt.kind === 'tab') {
        const ok = await saveTabToDisk(closePrompt.tab, false);
        if (ok) {
          setClosePrompt(null);
          performCloseTab(closePrompt.tab.id);
        }
      } else {
        let allSaved = true;
        for (const t of closePrompt.dirtyTabs) {
          const ok = await saveTabToDisk(t, false);
          if (!ok) {
            allSaved = false;
            break;
          }
        }
        if (allSaved) {
          await flushWorkspaceAutosave();
          setClosePrompt(null);
          api.transportControl('stop').catch(() => {});
          api.allNotesOff().catch(() => {});
          try {
            await getCurrentWindow().destroy();
          } catch {
            // ignore outside Tauri
          }
        }
      }
    } finally {
      setIsConfirmSaving(false);
    }
  }, [closePrompt, isConfirmSaving, saveTabToDisk, performCloseTab, flushWorkspaceAutosave]);

  const handleConfirmDiscardAndClose = useCallback(async () => {
    if (!closePrompt || isConfirmSaving) return;
    if (closePrompt.kind === 'tab') {
      const id = closePrompt.tab.id;
      setClosePrompt(null);
      performCloseTab(id);
    } else {
      setIsConfirmSaving(true);
      try {
        await flushWorkspaceAutosave();
        setClosePrompt(null);
        api.transportControl('stop').catch(() => {});
        api.allNotesOff().catch(() => {});
        try {
          await getCurrentWindow().destroy();
        } catch {
          // ignore outside Tauri
        }
      } finally {
        setIsConfirmSaving(false);
      }
    }
  }, [closePrompt, isConfirmSaving, performCloseTab, flushWorkspaceAutosave]);

  const handleConfirmCancel = useCallback(() => {
    if (!isConfirmSaving) {
      setClosePrompt(null);
    }
  }, [isConfirmSaving]);

  const handleRenameTab = (id: string, title: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.id === id && t.project.title !== title
          ? { ...t, project: { ...t.project, title }, dirty: true }
          : t,
      ),
    );
  };

  const handleSaveAsProject = useCallback(async () => {
    await saveTabToDisk(activeTab, true);
  }, [activeTab, saveTabToDisk]);

  const handleSaveProject = useCallback(async () => {
    await saveTabToDisk(activeTab, false);
  }, [activeTab, saveTabToDisk]);

  const handleOpenProject = async () => {
    try {
      const path = await api.pickLuminaProjectFile();
      if (!path) return;
      const normalizedPath = normalizeFilePath(path);
      const existing = tabs.find(
        (t) => t.sourceKind === 'lumina' && t.filePath && normalizeFilePath(t.filePath) === normalizedPath,
      );
      if (existing) {
        handleSelectTab(existing.id);
        return;
      }
      const loaded = await api.loadLuminaProject(path);
      const fileStem = extractLuminaTitleFromPath(path);
      const rawTitle = loaded.title?.trim() ?? '';
      const resolvedTitle = fileStem || rawTitle || '未命名工程';
      const normalizedProject: ProjectData =
        resolvedTitle === loaded.title ? loaded : { ...loaded, title: resolvedTitle };
      const loadedDsp: DspState = loaded.dsp ? { ...DEFAULT_DSP, ...loaded.dsp } : { ...DEFAULT_DSP };
      const newTab: ProjectTab = {
        id: `tab-lumina-${Date.now()}`,
        project: normalizedProject,
        sourceKind: 'lumina',
        filePath: path,
        dirty: false,
        activeTrackIdx: 0,
        dsp: loadedDsp,
      };
      if (isRecording) finishRecording(false);
      api.transportControl('stop').catch(() => {});
      releaseAllLocalInputs();
      setDsp(loadedDsp);
      setTabs((prev) => [...prev, newTab]);
      setActiveTabId(newTab.id);
      setViewMode('arrange');
      showToast(`已打开工程: ${normalizedProject.title}`);
    } catch (e) {
      showToast(`打开失败: ${String(e)}`);
    }
  };

  // Keymap computation
  const keyMap = useMemo(() => {
    return layoutMode === 'scale21'
      ? buildScale21Map(rootSemi, octaveOffset, scaleId)
      : buildChromaticMap(octaveOffset);
  }, [layoutMode, rootSemi, octaveOffset, scaleId]);

  const keyLabelsByMidi = useMemo(() => {
    const res: Record<number, string> = {};
    for (const item of Object.values(keyMap)) {
      res[item.pitch] = item.label;
    }
    return res;
  }, [keyMap]);

  const markLocalNoteOn = useCallback(
    (pitch: number, vel: number, skipRecord = false, beatOverride?: number) => {
      const prevCount = localNoteCountsRef.current.get(pitch) ?? 0;
      localNoteCountsRef.current.set(pitch, prevCount + 1);
      if (prevCount === 0) {
        scheduleLocalNotesFlush();
      }

      if (isRecording && !skipRecord) {
        const b = beatOverride !== undefined ? beatOverride : getRecBeat();
        recOpenNotesRef.current.set(pitch, { startBeat: b, vel });
      }
    },
    [isRecording, getRecBeat, scheduleLocalNotesFlush],
  );

  const markLocalNoteOff = useCallback(
    (pitch: number, skipRecord = false, beatOverride?: number): boolean => {
      const prevCount = localNoteCountsRef.current.get(pitch) ?? 0;
      const nextCount = Math.max(0, prevCount - 1);
      let becameZero = false;
      if (nextCount === 0) {
        localNoteCountsRef.current.delete(pitch);
        scheduleLocalNotesFlush();
        becameZero = true;
      } else {
        localNoteCountsRef.current.set(pitch, nextCount);
      }

      if (isRecording && !skipRecord) {
        const openNote = recOpenNotesRef.current.get(pitch);
        if (openNote) {
          recOpenNotesRef.current.delete(pitch);
          const endBeat = beatOverride !== undefined ? beatOverride : getRecBeat();
          const dur = Math.max(0.125, endBeat - openNote.startBeat);
          const newNote: NoteEvent = {
            id: `rec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            track_idx: activeTrackIdx,
            pitch,
            start_beat: Math.round(openNote.startBeat * 16) / 16,
            duration_beats: Math.round(dur * 16) / 16,
            velocity: openNote.vel,
          };
          setRecordedCount((c) => c + 1);
          updateActiveProject(
            (prev) => ({
              ...prev,
              total_beats: Math.max(
                prev.total_beats,
                Math.ceil((newNote.start_beat + dur) / Math.max(1, prev.beats_per_bar || 4)) *
                  Math.max(1, prev.beats_per_bar || 4),
              ),
              notes: [...prev.notes, newNote],
            }),
            false,
          );
        }
      }
      return becameZero;
    },
    [activeTrackIdx, isRecording, getRecBeat, updateActiveProject, scheduleLocalNotesFlush],
  );

  const handleNoteOn = useCallback(
    (pitch: number, customVel?: number, skipRecord = false) => {
      let vel = customVel ?? baseVelocity;
      if (humanize && customVel === undefined) {
        vel += Math.round((Math.random() - 0.5) * 12);
      }
      vel = Math.max(12, Math.min(127, vel));

      api.noteOn(activeTrackIdx, pitch, vel).catch(() => {});
      markLocalNoteOn(pitch, vel, skipRecord);
    },
    [activeTrackIdx, baseVelocity, humanize, markLocalNoteOn],
  );

  const handleNoteOff = useCallback(
    (pitch: number, skipRecord = false) => {
      if (markLocalNoteOff(pitch, skipRecord)) {
        api.noteOff(activeTrackIdx, pitch).catch(() => {});
      }
    },
    [activeTrackIdx, markLocalNoteOff],
  );

  const applySustainUiAndRecord = useCallback(
    (down: boolean, beatOverride?: number) => {
      setSustainDown(down);
      if (isRecording) {
        const b = beatOverride !== undefined ? beatOverride : getRecBeat();
        if (down && recOpenPedalRef.current === null) {
          recOpenPedalRef.current = b;
        } else if (!down && recOpenPedalRef.current !== null) {
          const startB = recOpenPedalRef.current;
          recOpenPedalRef.current = null;
          const dur = Math.max(0.25, b - startB);
          const ped: PedalEvent = {
            id: `recp-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            track_idx: activeTrackIdx,
            start_beat: Math.round(startB * 16) / 16,
            duration_beats: Math.round(dur * 16) / 16,
          };
          updateActiveProject((prev) => ({ ...prev, pedals: [...prev.pedals, ped] }), false);
        }
      }
    },
    [activeTrackIdx, isRecording, getRecBeat, updateActiveProject],
  );

  const handleToggleSustain = useCallback(
    (down: boolean) => {
      api.setSustain(activeTrackIdx, down).catch(() => {});
      applySustainUiAndRecord(down);
    },
    [activeTrackIdx, applySustainUiAndRecord],
  );

  // Release only computer QWERTY / chord-pad inputs on window blur so hardware MIDI keyboards
  // keep playing seamlessly while reading external PDF sheet music in another window.
  const releaseComputerKeyboardInputs = useCallback(() => {
    if (arpTimersRef.current.length > 0 || activeArpPitchesRef.current.size > 0) {
      api.releaseChord(activeTrackIdx).catch(() => {});
      arpTimersRef.current.forEach((id) => window.clearTimeout(id));
      arpTimersRef.current = [];
      activeArpPitchesRef.current.forEach((p) => {
        markLocalNoteOff(p);
      });
      activeArpPitchesRef.current.clear();
    }
    if (pressedKeysRef.current.size > 0) {
      const heldPitches = Array.from(pressedKeysRef.current.values());
      pressedKeysRef.current.clear();
      heldPitches.forEach((pitch) => {
        handleNoteOff(pitch);
      });
    }
    if (spaceSustainHeldRef.current) {
      spaceSustainHeldRef.current = false;
      handleToggleSustain(false);
    }
  }, [activeTrackIdx, handleNoteOff, handleToggleSustain, markLocalNoteOff]);

  // Sync active live track to Rust native MIDI manager
  useEffect(() => {
    api.setMidiActiveTrack(activeTrackIdx).catch(() => {});
  }, [activeTrackIdx]);

  // Keep latest UI & recording handlers in ref for native Rust `midi-input-batch` listener
  const nativeMidiHandlersRef = useRef({
    markLocalNoteOn,
    markLocalNoteOff,
    applySustainUiAndRecord,
    releaseAllLocalInputs,
  });
  useEffect(() => {
    nativeMidiHandlersRef.current = {
      markLocalNoteOn,
      markLocalNoteOff,
      applySustainUiAndRecord,
      releaseAllLocalInputs,
    };
  }, [markLocalNoteOn, markLocalNoteOff, applySustainUiAndRecord, releaseAllLocalInputs]);

  const applyMidiStatusUpdate = useCallback(
    (next: MidiInputStatus, announceHotplug: boolean) => {
      setMidiStatus(next);
      const prevList = prevConnectedMidiRef.current;
      prevConnectedMidiRef.current = next.connected_devices;
      if (!announceHotplug || prevList === null) return;

      const added = next.connected_devices.filter((d) => !prevList.includes(d));
      const removed = prevList.filter((d) => !next.connected_devices.includes(d));
      if (added.length > 0) {
        showToast(`已自动连接 MIDI 键盘: ${added.join(', ')}`);
      } else if (removed.length > 0) {
        showToast(`MIDI 设备已断开: ${removed.join(', ')}`);
      }
    },
    [showToast],
  );

  // Initialize native Rust MIDI input manager & subscribe to zero-IPC batch events + hot-plug status
  useEffect(() => {
    let mounted = true;
    let unlistenBatch: (() => void) | null = null;
    let unlistenStatus: (() => void) | null = null;

    const init = async () => {
      try {
        unlistenBatch = await api.onMidiInputBatch((events: MidiUiEvent[]) => {
          const h = nativeMidiHandlersRef.current;
          for (const ev of events) {
            const beatOverride = ev.transport_playing ? ev.audio_beat : undefined;
            if (ev.kind === 'note_on') {
              // Audio already fired directly inside Rust `midir` callback; only update UI & recording!
              h.markLocalNoteOn(ev.pitch, ev.velocity, false, beatOverride);
              const velLabel =
                ev.raw_velocity !== ev.velocity
                  ? `${ev.raw_velocity}→${ev.velocity}`
                  : `${ev.velocity}`;
              midiActivity.emit({
                lastLabel: `${midiToName(ev.pitch)} · 力度 ${velLabel} · Ch${ev.channel}`,
                rawVelocity: ev.raw_velocity,
                mappedVelocity: ev.velocity,
              });
            } else if (ev.kind === 'note_off') {
              h.markLocalNoteOff(ev.pitch, false, beatOverride);
            } else if (ev.kind === 'sustain') {
              h.applySustainUiAndRecord(ev.down, beatOverride);
              midiActivity.emit({
                sustainDown: ev.down,
                lastLabel: `延音踏板 ${ev.down ? 'ON' : 'OFF'} · Ch${ev.channel}`,
              });
            } else if (ev.kind === 'soft_pedal') {
              midiActivity.emit({
                softDown: ev.down,
                lastLabel: `弱音踏板 ${ev.down ? 'ON' : 'OFF'} · Ch${ev.channel}`,
              });
            } else if (ev.kind === 'pitch_bend') {
              midiActivity.emit({ pitchBend: ev.value });
            } else if (ev.kind === 'panic') {
              h.releaseAllLocalInputs(false);
              midiActivity.emit({
                sustainDown: false,
                softDown: false,
                pitchBend: 8192,
                lastLabel: 'MIDI 急停 (All Notes Off)',
              });
            }
          }
        });

        unlistenStatus = await api.onMidiStatusChanged((st) => {
          if (mounted) applyMidiStatusUpdate(st, true);
        });

        const savedCfg = loadSavedMidiConfig();
        const initialStatus = savedCfg
          ? await api.setMidiInputConfig(savedCfg)
          : await api.getMidiInputStatus();
        if (mounted) {
          applyMidiStatusUpdate(initialStatus, false);
        }
      } catch {
        // ignore outside Tauri runtime
      }
    };

    void init();
    return () => {
      mounted = false;
      unlistenBatch?.();
      unlistenStatus?.();
    };
  }, [applyMidiStatusUpdate]);

  const handleRefreshMidi = useCallback(async () => {
    setIsRefreshingMidi(true);
    try {
      const st = await api.refreshMidiDevices();
      applyMidiStatusUpdate(st, false);
      if (st.config.mode === 'disabled') {
        showToast('MIDI 输入当前已关闭，可在面板中选择设备开启');
      } else if (st.connected_devices.length > 0) {
        showToast(`已连接 ${st.connected_devices.length} 台 MIDI 设备: ${st.connected_devices.join(', ')}`);
      } else {
        showToast('未检测到已接入的 MIDI 键盘（插入 USB / 蓝牙电钢后会自动连接）');
      }
    } catch (e) {
      showToast(`扫描 MIDI 设备失败: ${String(e)}`);
    } finally {
      setIsRefreshingMidi(false);
    }
  }, [applyMidiStatusUpdate, showToast]);

  const handleUpdateMidiConfig = useCallback(
    async (next: MidiInputConfig) => {
      const reqSeq = ++midiConfigReqSeqRef.current;
      // Optimistically update local config so sliders & steppers respond instantaneously
      setMidiStatus((prev) => (prev ? { ...prev, config: next } : prev));
      try {
        window.localStorage.setItem(MIDI_CONFIG_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
      try {
        const st = await api.setMidiInputConfig(next);
        if (reqSeq === midiConfigReqSeqRef.current) {
          applyMidiStatusUpdate(st, false);
        }
      } catch (e) {
        if (reqSeq === midiConfigReqSeqRef.current) {
          showToast(`更新 MIDI 设置失败: ${String(e)}`);
        }
      }
    },
    [applyMidiStatusUpdate, showToast],
  );

  const triggerStopAndRewind = useCallback(() => {
    rewindGuardUntilRef.current = performance.now() + 200;
    api.transportControl('stop').catch(() => {});
    const prev = audioTelemetry.get();
    audioTelemetry.emit({
      ...prev,
      currentBeat: 0,
      isPlaying: false,
      soundingNotes: [],
    });
    audioTelemetry.emitRewind();
    setIsPlaying(false);
  }, []);

  // Global Keyboard Shortcuts (Ctrl+S, Ctrl+Z, Ctrl+Y, Spacebar Play/Sustain, Piano QWERTY, [ / ] Velocity, Esc Panic)
  useEffect(() => {
    const isTypingTarget = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      if (el.isContentEditable) return true;
      const tag = el.tagName.toLowerCase();
      if (tag === 'textarea' || tag === 'select') return true;
      if (tag === 'input') {
        const type = (el as HTMLInputElement).type.toLowerCase();
        return !['range', 'checkbox', 'radio', 'button', 'submit'].includes(type);
      }
      return false;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      // Prevent Windows Alt key from focusing native titlebar menu and triggering blur
      if (e.key === 'Alt') {
        e.preventDefault();
        return;
      }

      // Block WebView2 browser reload / print / find defaults
      if (e.key === 'F5') {
        e.preventDefault();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && ['r', 'p', 'f', 'g'].includes(e.key.toLowerCase())) {
        e.preventDefault();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (e.shiftKey) void handleSaveAsProject();
        else void handleSaveProject();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !isTypingTarget(e.target)) {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y' && !isTypingTarget(e.target)) {
        e.preventDefault();
        handleRedo();
        return;
      }

      if (isTypingTarget(e.target)) return;
      if (e.repeat) return;

      // Arranger transport shortcuts handled by physical `e.code` BEFORE IME `e.key === 'Process'` guard
      // so Chinese IME on Windows never silently drops Space / Shift+Space / Backquote (`) / Ctrl+← / Home.
      if (viewMode === 'arrange') {
        if ((e.ctrlKey || e.metaKey) && e.code === 'ArrowLeft') {
          e.preventDefault();
          triggerStopAndRewind();
          return;
        }
        if (!e.ctrlKey && !e.metaKey && !e.altKey) {
          if (e.code === 'Space') {
            e.preventDefault();
            if (e.shiftKey) {
              triggerStopAndRewind();
            } else {
              rewindGuardUntilRef.current = 0;
              api.transportControl(isPlaying ? 'pause' : 'play').catch(() => {});
            }
            return;
          }
          if (e.code === 'Home' || e.code === 'Backquote') {
            e.preventDefault();
            triggerStopAndRewind();
            return;
          }
        }
      }

      if (e.isComposing || e.key === 'Process') return;
      if (e.ctrlKey || e.metaKey) return;

      if (e.code === 'Escape') {
        e.preventDefault();
        releaseAllLocalInputs();
        showToast('已急停所有发声');
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        spaceSustainHeldRef.current = true;
        handleToggleSustain(true);
        return;
      }
      if (e.code === 'Minus') {
        setOctaveOffset((o) => Math.max(-2, o - 1));
        return;
      }
      if (e.code === 'Equal') {
        setOctaveOffset((o) => Math.min(2, o + 1));
        return;
      }
      if (e.code === 'BracketLeft') {
        setBaseVelocity((v) => {
          const next = Math.max(25, v - 8);
          showToast(`基础力度: ${next}`);
          return next;
        });
        return;
      }
      if (e.code === 'BracketRight') {
        setBaseVelocity((v) => {
          const next = Math.min(124, v + 8);
          showToast(`基础力度: ${next}`);
          return next;
        });
        return;
      }

      const mapped = keyMap[e.code];
      if (mapped) {
        e.preventDefault();
        if (pressedKeysRef.current.has(e.code)) return;
        let vel = baseVelocity;
        if (e.shiftKey) vel = Math.max(24, baseVelocity - 34);
        else if (e.altKey) vel = Math.min(127, baseVelocity + 32);
        if (humanize) vel += Math.round((Math.random() - 0.5) * 12);

        pressedKeysRef.current.set(e.code, mapped.pitch);
        handleNoteOn(mapped.pitch, Math.max(12, Math.min(127, vel)));
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt') {
        e.preventDefault();
        return;
      }
      if (e.code === 'Space' && viewMode === 'play') {
        e.preventDefault();
        spaceSustainHeldRef.current = false;
        handleToggleSustain(false);
        return;
      }
      const pitch = pressedKeysRef.current.get(e.code);
      if (pitch !== undefined) {
        pressedKeysRef.current.delete(e.code);
        handleNoteOff(pitch);
      }
    };

    const onBlur = () => {
      releaseComputerKeyboardInputs();
    };
    const onVisibilityChange = () => {
      if (document.hidden) releaseComputerKeyboardInputs();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [
    keyMap,
    baseVelocity,
    humanize,
    viewMode,
    isPlaying,
    handleNoteOn,
    handleNoteOff,
    handleToggleSustain,
    handleSaveProject,
    handleSaveAsProject,
    handleUndo,
    handleRedo,
    releaseAllLocalInputs,
    releaseComputerKeyboardInputs,
    triggerStopAndRewind,
    showToast,
  ]);

  // Chord Pads: single atomic IPC to Rust sample-accurate chord/arpeggio scheduler
  const triggerChordOn = useCallback(
    (pitches: number[], arp: boolean) => {
      const velocities = pitches.map((_, idx) =>
        Math.max(40, Math.min(127, baseVelocity - 14 + idx * 3)),
      );
      const arpStepMs = arp ? 72 : 0;

      // Fire audio atomically first (zero setTimeout(0) delay, zero multi-IPC buffer split)
      api.triggerChord(activeTrackIdx, pitches, velocities, arpStepMs).catch(() => {});

      arpTimersRef.current.forEach((id) => window.clearTimeout(id));
      arpTimersRef.current = [];
      activeArpPitchesRef.current.forEach((p) => {
        markLocalNoteOff(p);
      });
      activeArpPitchesRef.current.clear();

      pitches.forEach((p, idx) => {
        const vel = velocities[idx];
        const delay = arp ? idx * 72 : 0;
        if (delay === 0) {
          activeArpPitchesRef.current.add(p);
          markLocalNoteOn(p, vel);
        } else {
          // UI highlight & recording timer only; actual audio timing is sample-accurate in Rust
          const tid = window.setTimeout(() => {
            arpTimersRef.current = arpTimersRef.current.filter((id) => id !== tid);
            activeArpPitchesRef.current.add(p);
            markLocalNoteOn(p, vel);
          }, delay);
          arpTimersRef.current.push(tid);
        }
      });
    },
    [activeTrackIdx, baseVelocity, markLocalNoteOn, markLocalNoteOff],
  );

  const triggerChordOff = useCallback(
    (_pitches: number[]) => {
      api.releaseChord(activeTrackIdx).catch(() => {});
      arpTimersRef.current.forEach((id) => window.clearTimeout(id));
      arpTimersRef.current = [];
      activeArpPitchesRef.current.forEach((p) => {
        markLocalNoteOff(p);
      });
      activeArpPitchesRef.current.clear();
    },
    [activeTrackIdx, markLocalNoteOff],
  );

  // Track Management
  const setActiveTrackForTab = useCallback(
    (idx: number) => {
      if (idx !== activeTrackIdx) {
        releaseAllLocalInputs();
      }
      setTabs((prev) =>
        prev.map((t) => (t.id === activeTabId ? { ...t, activeTrackIdx: idx } : t)),
      );
    },
    [activeTrackIdx, activeTabId, releaseAllLocalInputs],
  );

  const handleAddTrack = useCallback(() => {
    if (project.tracks.length >= 8) return;
    const idx = project.tracks.length;
    const presetProg = idx === 2 ? 4 : idx === 3 ? 46 : idx === 4 ? 24 : 89;
    const presetName =
      idx === 2
        ? 'Electric Piano 1'
        : idx === 3
          ? 'Orchestral Harp'
          : idx === 4
            ? 'Nylon Guitar'
            : 'Warm Pad';
    const newTrack: TrackConfig = {
      id: `track-${Date.now()}`,
      name: `轨道 ${idx + 1}`,
      instrument: {
        kind: 'sf2',
        bank_id: 'builtin-generaluser',
        bank: 0,
        program: presetProg,
        preset_name: presetName,
      },
      volume: 0.78,
      pan: 0,
      mute: false,
      solo: false,
      color: TRACK_COLORS[idx % TRACK_COLORS.length],
    };
    updateActiveProject((prev) => ({ ...prev, tracks: [...prev.tracks, newTrack] }));
    setActiveTrackForTab(idx);
    api.setTrackInstrument(idx, newTrack.instrument).catch(() => {});
  }, [project.tracks.length, updateActiveProject, setActiveTrackForTab]);

  const handleRemoveTrack = useCallback(
    (idx: number) => {
      if (project.tracks.length <= 1) return;
      releaseAllLocalInputs();
      updateActiveProject((prev) => ({
        ...prev,
        tracks: prev.tracks.filter((_, i) => i !== idx),
        notes: prev.notes
          .filter((n) => n.track_idx !== idx)
          .map((n) => (n.track_idx > idx ? { ...n, track_idx: n.track_idx - 1 } : n)),
        pedals: prev.pedals
          .filter((p) => p.track_idx !== idx)
          .map((p) => (p.track_idx > idx ? { ...p, track_idx: p.track_idx - 1 } : p)),
      }));
      setActiveTrackForTab(Math.max(0, activeTrackIdx >= idx ? activeTrackIdx - 1 : activeTrackIdx));
    },
    [project.tracks.length, activeTrackIdx, releaseAllLocalInputs, updateActiveProject, setActiveTrackForTab],
  );

  const handleUpdateTrack = useCallback(
    (idx: number, patch: Partial<TrackConfig>) => {
      updateActiveProject(
        (prev) => ({
          ...prev,
          tracks: prev.tracks.map((t, i) => (i === idx ? { ...t, ...patch } : t)),
        }),
        false,
      );
    },
    [updateActiveProject],
  );

  const handleSetTrackInstrument = useCallback(
    (idx: number, instrument: TrackInstrument) => {
      updateActiveProject(
        (prev) => ({
          ...prev,
          tracks: prev.tracks.map((t, i) => (i === idx ? { ...t, instrument } : t)),
        }),
        false,
      );
      api.setTrackInstrument(idx, instrument).catch(() => {});
    },
    [updateActiveProject],
  );

  // File Import/Export
  const handleImportSoundfont = useCallback(async () => {
    try {
      const path = await api.pickSoundfontFile();
      if (!path) return;
      showToast('正在加载音色库，请稍候...');
      const bank = await api.importSoundfont(path);
      const nextBanks = await api.getBanks();
      setBanks(nextBanks);
      showToast(`已导入音色库: ${bank.name}`);
    } catch (e) {
      showToast(`导入失败: ${String(e)}`);
    }
  }, [showToast]);

  const handleImportMidi = useCallback(async () => {
    try {
      const path = await api.pickMidiFile();
      if (!path) return;
      const loaded = await api.importMidi(path);
      const newTab: ProjectTab = {
        id: `tab-midi-${Date.now()}`,
        project: loaded,
        sourceKind: 'midi',
        filePath: path,
        dirty: false,
        activeTrackIdx: 0,
        dsp: { ...dsp },
      };
      if (isRecording) finishRecording(false);
      api.transportControl('stop').catch(() => {});
      releaseAllLocalInputs();
      setTabs((prev) => [...prev, newTab]);
      setActiveTabId(newTab.id);
      setViewMode('arrange');
      showToast(`已在新标签页打开 MIDI: ${loaded.title} (${loaded.notes.length} 音)`);
    } catch (e) {
      showToast(`MIDI 导入失败: ${String(e)}`);
    }
  }, [dsp, isRecording, finishRecording, releaseAllLocalInputs, showToast]);

  const handleExportMidi = useCallback(async () => {
    try {
      const path = await api.pickSaveMidi(project.title || 'piano-piece', activeTab.filePath);
      if (!path) return;
      await api.exportMidi(path, project);
      showToast('MIDI 工程已保存');
    } catch (e) {
      showToast(`导出失败: ${String(e)}`);
    }
  }, [project, activeTab.filePath, showToast]);

  const handleExportAudio = useCallback(
    async (format: AudioExportFormat) => {
      const labelMap: Record<AudioExportFormat, string> = {
        mp3_320: 'MP3 (320 kbps)',
        mp3_v0: 'MP3 (V0 VBR)',
        flac24: 'FLAC 无损音频 (24-bit)',
        wav24: 'WAV 无损音频 (24-bit)',
      };
      const label = labelMap[format];
      try {
        const path = await api.pickSaveAudio(
          project.title || 'piano-piece',
          format,
          activeTab.filePath,
        );
        if (!path) return;
        setExportingAudioFormat(format);
        await api.exportAudio(path, project, format);
        showToast(`${label} 已导出完成！`);
      } catch (e) {
        showToast(`${label} 导出失败: ${String(e)}`);
      } finally {
        setExportingAudioFormat(null);
      }
    },
    [project, activeTab.filePath, showToast],
  );

  const handleToggleRecord = useCallback(() => {
    if (!isRecording) {
      commitHistorySnapshot();
      const useTransport = Boolean(isPlaying || project.metronome_enabled);
      recUsesTransportRef.current = useTransport;
      recStartMsRef.current = performance.now();
      recOpenNotesRef.current.clear();
      recOpenPedalRef.current = null;
      setRecordedCount(0);
      setIsRecording(true);
      if (project.metronome_enabled && !isPlaying) {
        api.transportControl('play').catch(() => {});
      }
      showToast(
        useTransport
          ? '开始同步录制（对齐节拍/伴奏），弹奏完成后再次点击停止'
          : '开始自由录制实时演奏，弹奏完成后再次点击停止',
      );
    } else {
      finishRecording(true);
    }
  }, [isRecording, isPlaying, project.metronome_enabled, commitHistorySnapshot, finishRecording, showToast]);

  const handleToggleAudioModeClick = useCallback(() => {
    void handleToggleAudioMode();
  }, [handleToggleAudioMode]);

  const handlePlayPause = useCallback(() => {
    rewindGuardUntilRef.current = 0;
    api.transportControl(isPlaying ? 'pause' : 'play').catch(() => {});
  }, [isPlaying]);

  const handleStop = useCallback(() => {
    triggerStopAndRewind();
  }, [triggerStopAndRewind]);

  const handleBpmChange = useCallback(
    (bpm: number) => updateActiveProject((p) => ({ ...p, bpm }), false),
    [updateActiveProject],
  );

  const handleToggleLoop = useCallback(
    () => updateActiveProject((p) => ({ ...p, loop_enabled: !p.loop_enabled }), false),
    [updateActiveProject],
  );

  const handleResetLoop = useCallback(() => {
    updateActiveProject(
      (p) => ({ ...p, loop_enabled: false, loop_start: 0, loop_end: p.total_beats }),
      false,
    );
    showToast('已重置循环播放区间');
  }, [updateActiveProject, showToast]);

  const handleToggleMetronome = useCallback(
    () => updateActiveProject((p) => ({ ...p, metronome_enabled: !p.metronome_enabled }), false),
    [updateActiveProject],
  );

  const handleGoToArranger = useCallback(() => {
    handleViewChange('arrange');
  }, [handleViewChange]);

  const handleConnectMidiClick = useCallback(() => {
    setMidiPopoverOpenSeq((n) => n + 1);
    void handleRefreshMidi();
  }, [handleRefreshMidi]);

  const handleRefreshMidiClick = useCallback(() => {
    void handleRefreshMidi();
  }, [handleRefreshMidi]);

  const handleUpdateMidiConfigClick = useCallback(
    (next: MidiInputConfig) => {
      void handleUpdateMidiConfig(next);
    },
    [handleUpdateMidiConfig],
  );

  const handlePianoNoteOn = useCallback(
    (p: number, v?: number) => handleNoteOn(p, v),
    [handleNoteOn],
  );

  const handlePianoNoteOff = useCallback((p: number) => handleNoteOff(p), [handleNoteOff]);

  const handlePanic = useCallback(() => {
    releaseAllLocalInputs();
    showToast('已急停所有发声');
  }, [releaseAllLocalInputs, showToast]);

  const handleTogglePianoCollapse = useCallback(() => {
    setPianoCollapsed((c) => !c);
  }, []);

  const handleAuditionNote = useCallback(
    (p: number, v?: number) => handleNoteOn(p, v ?? 84, true),
    [handleNoteOn],
  );

  const handleAuditionNoteOff = useCallback((p: number) => handleNoteOff(p, true), [handleNoteOff]);

  const handleLoadDemo = useCallback(() => {
    updateActiveProject(() => createLyricalDemoProject());
    setActiveTrackForTab(0);
    showToast('已载入内置示例《星空下的练习曲》');
  }, [updateActiveProject, setActiveTrackForTab, showToast]);

  const handleSeek = useCallback((beat: number) => {
    api.transportControl('seek', beat).catch(() => {});
  }, []);

  const activeColor = project.tracks[activeTrackIdx]?.color ?? '#e8b452';

  return (
    <div className="studio-shell">
      <TopBar
        viewMode={viewMode}
        onViewChange={handleViewChange}
        pianoReady={pianoReady}
        statusMessage={statusMessage}
        audioBackend={audioBackend}
        isSwitchingAudioMode={isSwitchingAudioMode}
        onToggleAudioMode={handleToggleAudioModeClick}
        midiStatus={midiStatus}
        isRefreshingMidi={isRefreshingMidi}
        onRefreshMidi={handleRefreshMidiClick}
        onUpdateMidiConfig={handleUpdateMidiConfigClick}
        midiPopoverOpenSeq={midiPopoverOpenSeq}
        isPlaying={isPlaying}
        project={project}
        isRecording={isRecording}
        onToggleRecord={handleToggleRecord}
        onPlayPause={handlePlayPause}
        onStop={handleStop}
        onBpmChange={handleBpmChange}
        onToggleLoop={handleToggleLoop}
        onResetLoop={handleResetLoop}
        onToggleMetronome={handleToggleMetronome}
        onImportMidi={handleImportMidi}
        onExportMidi={handleExportMidi}
        onExportAudio={handleExportAudio}
        exportingAudioFormat={exportingAudioFormat}
      />

      <TabBar
        tabs={tabs}
        activeTabId={activeTabId}
        onSelectTab={handleSelectTab}
        onNewDraft={handleNewDraft}
        onCloseTab={handleCloseTab}
        onRenameTab={handleRenameTab}
        onOpenProject={handleOpenProject}
        onSaveProject={handleSaveProject}
        onSaveAsProject={handleSaveAsProject}
        autosaveStatus={autosaveStatus}
      />

      <div className="studio-body">
        <StudioSidebar
          tracks={project.tracks}
          activeTrackIdx={activeTrackIdx}
          onSelectTrack={setActiveTrackForTab}
          onAddTrack={handleAddTrack}
          onRemoveTrack={handleRemoveTrack}
          onUpdateTrack={handleUpdateTrack}
          onSetTrackInstrument={handleSetTrackInstrument}
          banks={banks}
          engineReady={pianoReady}
          onImportSoundfont={handleImportSoundfont}
          dsp={dsp}
          onDspChange={handleDspChange}
        />

        <main className="studio-workspace">
          {viewMode === 'play' ? (
            <>
              <PlayView
                layoutMode={layoutMode}
                onLayoutModeChange={setLayoutMode}
                rootSemi={rootSemi}
                onRootChange={setRootSemi}
                scaleId={scaleId}
                onScaleChange={setScaleId}
                octaveOffset={octaveOffset}
                onOctaveChange={setOctaveOffset}
                baseVelocity={baseVelocity}
                onVelocityChange={setBaseVelocity}
                humanize={humanize}
                onHumanizeChange={setHumanize}
                highlightScale={highlightScale}
                onHighlightScaleChange={setHighlightScale}
                activeNotes={mergedActiveNotes}
                onTriggerChordOn={triggerChordOn}
                onTriggerChordOff={triggerChordOff}
                isRecording={isRecording}
                recordedCount={recordedCount}
                onGoToArranger={handleGoToArranger}
                midiConnected={(midiStatus?.config.mode ?? 'all') !== 'disabled'}
                midiDeviceNames={midiStatus?.connected_devices ?? []}
                onConnectMidi={handleConnectMidiClick}
              />
              <WaterfallCanvas
                tabId={activeTabId}
                project={project}
                isPlaying={isPlaying}
                activeNotes={mergedActiveNotes}
                liveActiveNotes={localActiveNotes}
                detectedChord={detectedChord}
                accentColor={activeColor}
              />
            </>
          ) : (
            <ArrangerView
              tabId={activeTabId}
              project={project}
              activeTrackIdx={activeTrackIdx}
              isPlaying={isPlaying}
              liveActiveNotes={localActiveNotes}
              rootSemi={rootSemi}
              scaleId={scaleId}
              canUndo={currentHistory.undo.length > 0}
              canRedo={currentHistory.redo.length > 0}
              onUndo={handleUndo}
              onRedo={handleRedo}
              onUpdateProject={updateActiveProject}
              onCommitHistorySnapshot={commitHistorySnapshot}
              onAuditionNote={handleAuditionNote}
              onAuditionNoteOff={handleAuditionNoteOff}
              onLoadDemo={handleLoadDemo}
              onSeek={handleSeek}
            />
          )}

          <PianoKeyboard
            activeNotes={mergedActiveNotes}
            keyLabels={keyLabelsByMidi}
            sustainDown={sustainDown}
            onNoteOn={handlePianoNoteOn}
            onNoteOff={handlePianoNoteOff}
            onToggleSustain={handleToggleSustain}
            onPanic={handlePanic}
            rootSemi={rootSemi}
            scaleId={scaleId}
            highlightScale={highlightScale}
            accentColor={activeColor}
            isTrackMuted={activeTrackMuted}
            spaceIsSustain={viewMode === 'play'}
            collapsed={viewMode === 'arrange' && pianoCollapsed}
            onToggleCollapse={viewMode === 'arrange' ? handleTogglePianoCollapse : undefined}
          />
        </main>
      </div>

      <ConfirmCloseModal
        prompt={closePrompt}
        busy={isConfirmSaving}
        onSaveAndClose={() => void handleConfirmSaveAndClose()}
        onDiscardAndClose={() => void handleConfirmDiscardAndClose()}
        onCancel={handleConfirmCancel}
      />

      {toast && <div className="studio-toast">{toast}</div>}
    </div>
  );
}

export default App;
