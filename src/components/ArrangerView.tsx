import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Pencil,
  Eraser,
  Sparkles,
  Trash2,
  BookOpen,
  Plus,
  ZoomIn,
  ZoomOut,
  MousePointer2,
  Undo2,
  Redo2,
  Wand2,
  Copy,
  AlignCenterHorizontal,
  ArrowUp,
  ArrowDown,
  Check,
  RotateCcw,
  X,
} from 'lucide-react';
import { CHORD_STAMPS, isBlackKey, isPitchInScale, midiToName } from '../musicTheory';
import { audioTelemetry } from '../telemetry';
import { NumericInput } from './NumericInput';
import type { NoteEvent, PedalEvent, ProjectData, ScaleId } from '../types';

interface ArrangerViewProps {
  tabId: string;
  project: ProjectData;
  activeTrackIdx: number;
  isPlaying: boolean;
  liveActiveNotes: Set<number>;
  rootSemi: number;
  scaleId: ScaleId;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onUpdateProject: (updater: (prev: ProjectData) => ProjectData, recordHistory?: boolean) => void;
  onCommitHistorySnapshot: () => void;
  onAuditionNote: (pitch: number, vel?: number) => void;
  onAuditionNoteOff: (pitch: number) => void;
  onLoadDemo: () => void;
  onSeek: (beat: number) => void;
}

type ToolMode = 'draw' | 'select' | 'chord' | 'erase';

const MIN_PITCH = 21; // A0 (full 88-key range)
const MAX_PITCH = 108; // C8
const ROW_HEIGHT = 18;
const NOTE_STEP_NAMES = ['C', '', 'D', '', 'E', 'F', '', 'G', '', 'A', '', 'B'];
const DURATION_QUICK_PRESETS: Array<{ label: string; beats: number }> = [
  { label: '¼', beats: 0.25 },
  { label: '½', beats: 0.5 },
  { label: '1', beats: 1 },
  { label: '1.5', beats: 1.5 },
  { label: '2', beats: 2 },
  { label: '4', beats: 4 },
];

function formatShortBeats(beats: number): string {
  const r = Math.round(beats * 100) / 100;
  if (Math.abs(r - 0.125) < 0.01) return '⅛拍';
  if (Math.abs(r - 0.25) < 0.01) return '¼拍';
  if (Math.abs(r - 0.5) < 0.01) return '½拍';
  if (Math.abs(r - 0.75) < 0.01) return '¾拍';
  return `${Number(r.toFixed(2))}拍`;
}

function describeMusicalDuration(beats: number): string | null {
  const table: Array<[number, string]> = [
    [4, '全音符'],
    [3, '附点二分'],
    [2, '二分音符'],
    [1.5, '附点四分'],
    [1, '四分音符'],
    [0.75, '附点八分'],
    [0.5, '八分音符'],
    [0.375, '附点十六分'],
    [0.25, '十六分音符'],
    [0.125, '三十二分'],
  ];
  for (const [b, name] of table) {
    if (Math.abs(beats - b) < 0.015) return name;
  }
  return null;
}

function formatDurationSec(beats: number, bpm: number): string {
  const sec = (beats * 60) / Math.max(20, bpm);
  if (sec < 1) return `${Math.round(sec * 1000)}ms`;
  return `${sec.toFixed(2)}s`;
}

function formatBarBeat(beat: number, bpb: number): string {
  const safe = Math.max(0, beat);
  const bar = Math.floor(safe / bpb) + 1;
  const inBar = (safe % bpb) + 1;
  return `${bar}小节 ${Number(inBar.toFixed(2))}拍`;
}

let arrangerEventSeq = 0;
function nextEventId(prefix: string): string {
  arrangerEventSeq += 1;
  return `${prefix}-${Date.now()}-${arrangerEventSeq}`;
}

function isPointerOnScrollbar(el: HTMLElement, clientX: number, clientY: number): boolean {
  const rect = el.getBoundingClientRect();
  const relX = clientX - rect.left - el.clientLeft;
  const relY = clientY - rect.top - el.clientTop;
  return relX < 0 || relX >= el.clientWidth || relY < 0 || relY >= el.clientHeight;
}

export const ArrangerView: React.FC<ArrangerViewProps> = React.memo(({
  tabId,
  project,
  activeTrackIdx,
  isPlaying,
  liveActiveNotes,
  rootSemi,
  scaleId,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onUpdateProject,
  onCommitHistorySnapshot,
  onAuditionNote,
  onAuditionNoteOff,
  onLoadDemo,
  onSeek,
}) => {
  const [tool, setTool] = useState<ToolMode>('draw');
  const [snapBeats, setSnapBeats] = useState<number>(0.25);
  const [pxPerBeat, setPxPerBeat] = useState<number>(64);
  const [chordStampId, setChordStampId] = useState<string>('maj7');
  const [stampArpeggiate, setStampArpeggiate] = useState<boolean>(false);
  const [autoFollow, setAutoFollow] = useState<boolean>(true);
  const trackScopeKey = `${tabId}:${activeTrackIdx}`;
  const [selectionState, setSelectionState] = useState<{ scope: string; ids: Set<string> }>({
    scope: trackScopeKey,
    ids: new Set(),
  });
  const setSelectedIds = useCallback(
    (next: Set<string> | ((prev: Set<string>) => Set<string>)) => {
      setSelectionState((prev) => {
        const currentIds = prev.scope === trackScopeKey ? prev.ids : new Set<string>();
        const nextIds = typeof next === 'function' ? next(currentIds) : next;
        return { scope: trackScopeKey, ids: nextIds };
      });
    },
    [trackScopeKey],
  );
  const [justConfirmed, setJustConfirmed] = useState<boolean>(false);
  const [hoveredNoteId, setHoveredNoteId] = useState<string | null>(null);
  const [activeHudNoteId, setActiveHudNoteId] = useState<string | null>(null);
  const [hoverInfo, setHoverInfo] = useState<{
    pitch: number;
    bar: number;
    beatInBar: number;
  } | null>(null);
  const [scrubBeatPreview, setScrubBeatPreview] = useState<number | null>(null);
  const [velDragReadout, setVelDragReadout] = useState<string | null>(null);
  const [velHoverId, setVelHoverId] = useState<string | null>(null);
  const [viewportPitchRange, setViewportPitchRange] = useState<{ min: number; max: number }>({
    min: 48,
    max: 84,
  });
  const [marqueeBox, setMarqueeBox] = useState<{
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);
  const [isPanning, setIsPanning] = useState<boolean>(false);

  const prContainerRef = useRef<HTMLDivElement>(null);
  const pitchScrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const velRef = useRef<HTMLDivElement>(null);
  const pedalRef = useRef<HTMLDivElement>(null);
  const headerLaneRef = useRef<HTMLDivElement>(null);
  const pendingZoomScrollRef = useRef<{ anchorBeat: number; relX: number } | null>(null);
  const pxPerBeatRef = useRef<number>(pxPerBeat);
  useEffect(() => {
    pxPerBeatRef.current = pxPerBeat;
  }, [pxPerBeat]);
  const playheadHeadRef = useRef<HTMLDivElement>(null);
  const playheadGridRef = useRef<HTMLDivElement>(null);
  const playheadVelRef = useRef<HTMLDivElement>(null);
  const playheadPedalRef = useRef<HTMLDivElement>(null);
  const pitchCellRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const pitchLabelRefs = useRef<Map<number, HTMLSpanElement>>(new Map());
  const rowElRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const prevSoundingSetRef = useRef<Set<number>>(new Set());
  const liveNotesRef = useRef<Set<number>>(liveActiveNotes);
  const hoverPitchRef = useRef<number | null>(null);
  useEffect(() => {
    hoverPitchRef.current = hoverInfo?.pitch ?? null;
  }, [hoverInfo]);
  const playheadAnimRef = useRef<{
    anchorBeat: number;
    anchorMs: number;
    displayBeat: number;
    wasPlaying: boolean;
  }>({
    anchorBeat: audioTelemetry.get().currentBeat,
    anchorMs: 0,
    displayBeat: audioTelemetry.get().currentBeat,
    wasPlaying: false,
  });
  const confirmTimerRef = useRef<number | null>(null);
  const isScrubbingPlayheadRef = useRef<boolean>(false);
  const lastSeekEmitMsRef = useRef<number>(0);
  const clipboardRef = useRef<NoteEvent[]>([]);
  const lastAuditionPitchRef = useRef<number | null>(null);
  const auditionSidebarPitchRef = useRef<number | null>(null);
  const activeChordAuditionRef = useRef<Set<number>>(new Set());
  const onAuditionNoteOffRef = useRef(onAuditionNoteOff);
  useEffect(() => {
    onAuditionNoteOffRef.current = onAuditionNoteOff;
  }, [onAuditionNoteOff]);
  const isErasingRef = useRef<boolean>(false);
  const pendingHistoryRef = useRef<boolean>(false);
  const chordTimersRef = useRef<number[]>([]);

  const latestProjectRef = useRef(project);
  const latestActiveTrackRef = useRef(activeTrackIdx);
  useEffect(() => {
    latestProjectRef.current = project;
    latestActiveTrackRef.current = activeTrackIdx;
  }, [project, activeTrackIdx]);

  const dragStateRef = useRef<{
    type:
      | 'pan'
      | 'move'
      | 'resize'
      | 'marquee'
      | 'velocity'
      | 'seek'
      | 'pedal-create'
      | 'pedal-move'
      | 'pedal-resize'
      | 'loop-start'
      | 'loop-end'
      | 'loop-paint';
    startX: number;
    startY: number;
    startGridX: number;
    startGridY: number;
    anchorPitch: number;
    hasDragged?: boolean;
    origScrollLeft?: number;
    origScrollTop?: number;
    baseSelectedIds?: Set<string>;
    origNotes?: Map<string, { start_beat: number; pitch: number; duration_beats: number }>;
    lastDxBeats?: number;
    lastDyRows?: number;
    velTargetIds?: Set<string> | null;
    pedalId?: string;
    origPedalBeat?: number;
    origPedalDur?: number;
    origLoopStart?: number;
    origLoopEnd?: number;
    anchorBeat?: number;
  } | null>(null);

  const pitchesDesc = useMemo(() => {
    const arr: number[] = [];
    for (let p = MAX_PITCH; p >= MIN_PITCH; p--) arr.push(p);
    return arr;
  }, []);

  const bpb = Math.max(1, project.beats_per_bar || 4);
  const totalWidth = project.total_beats * pxPerBeat;
  const totalHeight = pitchesDesc.length * ROW_HEIGHT;
  const activeTrack = project.tracks[activeTrackIdx] ?? project.tracks[0];
  const trackColor = activeTrack?.color ?? '#e8b452';

  const activeNotes = useMemo(
    () => project.notes.filter((n) => n.track_idx === activeTrackIdx),
    [project.notes, activeTrackIdx],
  );
  const ghostNotes = useMemo(
    () => project.notes.filter((n) => n.track_idx !== activeTrackIdx),
    [project.notes, activeTrackIdx],
  );
  const activePedals = useMemo(
    () => project.pedals.filter((p) => p.track_idx === activeTrackIdx),
    [project.pedals, activeTrackIdx],
  );
  const activeNoteIdSet = useMemo(
    () => new Set(activeNotes.map((n) => n.id)),
    [activeNotes],
  );
  const effectiveSelectedIds = useMemo(() => {
    if (selectionState.scope !== trackScopeKey || selectionState.ids.size === 0) {
      return new Set<string>();
    }
    let allValid = true;
    for (const id of selectionState.ids) {
      if (!activeNoteIdSet.has(id)) {
        allValid = false;
        break;
      }
    }
    if (allValid) return selectionState.ids;
    const filtered = new Set<string>();
    for (const id of selectionState.ids) {
      if (activeNoteIdSet.has(id)) filtered.add(id);
    }
    return filtered;
  }, [selectionState, trackScopeKey, activeNoteIdSet]);

  const ensureHistoryOnce = useCallback(() => {
    if (pendingHistoryRef.current) {
      pendingHistoryRef.current = false;
      onCommitHistorySnapshot();
    }
  }, [onCommitHistorySnapshot]);

  // Clean up chord & sidebar audition notes cleanly on unmount or pointer release
  const releaseSidebarAudition = useCallback(() => {
    if (auditionSidebarPitchRef.current !== null) {
      onAuditionNoteOffRef.current(auditionSidebarPitchRef.current);
      auditionSidebarPitchRef.current = null;
    }
  }, []);

  const resetTransientInteractions = useCallback(() => {
    releaseSidebarAudition();
    if (lastAuditionPitchRef.current !== null) {
      onAuditionNoteOffRef.current(lastAuditionPitchRef.current);
      lastAuditionPitchRef.current = null;
    }
    isErasingRef.current = false;
    pendingHistoryRef.current = false;
    isScrubbingPlayheadRef.current = false;
    dragStateRef.current = null;
    setIsPanning(false);
    setMarqueeBox(null);
    setScrubBeatPreview(null);
    setVelDragReadout(null);
    setActiveHudNoteId(null);
  }, [releaseSidebarAudition]);

  useEffect(() => {
    const activeChordSet = activeChordAuditionRef.current;
    window.addEventListener('pointerup', releaseSidebarAudition);
    window.addEventListener('pointercancel', releaseSidebarAudition);
    window.addEventListener('blur', resetTransientInteractions);
    window.addEventListener('contextmenu', releaseSidebarAudition);
    return () => {
      window.removeEventListener('pointerup', releaseSidebarAudition);
      window.removeEventListener('pointercancel', releaseSidebarAudition);
      window.removeEventListener('blur', resetTransientInteractions);
      window.removeEventListener('contextmenu', releaseSidebarAudition);
      chordTimersRef.current.forEach((id) => window.clearTimeout(id));
      chordTimersRef.current = [];
      if (lastAuditionPitchRef.current !== null) {
        onAuditionNoteOffRef.current(lastAuditionPitchRef.current);
        lastAuditionPitchRef.current = null;
      }
      if (auditionSidebarPitchRef.current !== null) {
        onAuditionNoteOffRef.current(auditionSidebarPitchRef.current);
        auditionSidebarPitchRef.current = null;
      }
      activeChordSet.forEach((p) => onAuditionNoteOffRef.current(p));
      activeChordSet.clear();
      if (confirmTimerRef.current !== null) {
        window.clearTimeout(confirmTimerRef.current);
      }
    };
  }, [releaseSidebarAudition, resetTransientInteractions]);

  const confirmSelection = useCallback(() => {
    setSelectedIds(new Set());
    setActiveHudNoteId(null);
    setJustConfirmed(true);
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
    }
    confirmTimerRef.current = window.setTimeout(() => {
      setJustConfirmed(false);
    }, 1400);
  }, [setSelectedIds]);

  const syncHorizontalScroll = useCallback((scrollLeft: number) => {
    if (headerLaneRef.current) headerLaneRef.current.scrollLeft = scrollLeft;
    if (velRef.current) velRef.current.scrollLeft = scrollLeft;
    if (pedalRef.current) pedalRef.current.scrollLeft = scrollLeft;
  }, []);

  const syncVisiblePitchRange = useCallback(() => {
    const el = gridRef.current;
    if (!el) return;
    const topRow = Math.floor(el.scrollTop / ROW_HEIGHT);
    const botRow = Math.ceil((el.scrollTop + el.clientHeight) / ROW_HEIGHT);
    const maxP = MAX_PITCH - Math.max(0, topRow);
    const minP = MAX_PITCH - Math.min(pitchesDesc.length - 1, botRow);
    setViewportPitchRange((prev) =>
      prev.min === minP && prev.max === maxP ? prev : { min: minP, max: maxP },
    );
    if (prContainerRef.current) {
      const sbW = Math.max(0, el.offsetWidth - el.clientWidth);
      const sbH = Math.max(0, el.offsetHeight - el.clientHeight);
      prContainerRef.current.style.setProperty('--pr-sb-w', `${sbW}px`);
      prContainerRef.current.style.setProperty('--pr-sb-h', `${sbH}px`);
    }
  }, [pitchesDesc.length]);

  const scrollToPitch = useCallback((pitch: number) => {
    const el = gridRef.current;
    if (!el) return;
    const row = MAX_PITCH - Math.max(MIN_PITCH, Math.min(MAX_PITCH, pitch));
    const targetY = Math.max(0, row * ROW_HEIGHT - el.clientHeight * 0.45);
    el.scrollTop = targetY;
    if (pitchScrollRef.current) {
      pitchScrollRef.current.scrollTop = targetY;
    }
    syncVisiblePitchRange();
  }, [syncVisiblePitchRange]);

  // Auto-center vertical scroll around track average pitch (or C4=60) on tab switch
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const tNotes = latestProjectRef.current.notes.filter(
      (n) => n.track_idx === latestActiveTrackRef.current,
    );
    const targetPitch =
      tNotes.length > 0
        ? Math.round(tNotes.reduce((s, n) => s + n.pitch, 0) / tNotes.length)
        : 60;
    const row = MAX_PITCH - Math.max(MIN_PITCH, Math.min(MAX_PITCH, targetPitch));
    const targetY = Math.max(0, row * ROW_HEIGHT - el.clientHeight * 0.45);
    el.scrollTop = targetY;
    if (pitchScrollRef.current) {
      pitchScrollRef.current.scrollTop = targetY;
    }
    syncVisiblePitchRange();
  }, [tabId, syncVisiblePitchRange]);

  // Keep horizontal lanes aligned (and apply cursor-anchored zoom scroll) when zoom or length changes
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const pending = pendingZoomScrollRef.current;
    if (pending) {
      pendingZoomScrollRef.current = null;
      const nextLeft = Math.max(0, pending.anchorBeat * pxPerBeat - pending.relX);
      el.scrollLeft = nextLeft;
    }
    syncHorizontalScroll(el.scrollLeft);
    syncVisiblePitchRange();
  }, [pxPerBeat, project.total_beats, syncHorizontalScroll, syncVisiblePitchRange]);

  // Helper to update all 4 GPU-accelerated playheads synchronously
  const applyPlayheadPx = useCallback((px: number) => {
    const tx = `translate3d(${px}px, 0, 0)`;
    if (playheadHeadRef.current) playheadHeadRef.current.style.transform = tx;
    if (playheadGridRef.current) playheadGridRef.current.style.transform = tx;
    if (playheadVelRef.current) playheadVelRef.current.style.transform = tx;
    if (playheadPedalRef.current) playheadPedalRef.current.style.transform = tx;
  }, []);

  // Subscribe directly to audioTelemetry for zero-re-render playhead anchoring, rewind scroll, & pitch highlights
  const syncSoundingDom = useCallback((engineNotes: readonly number[], liveNotes: Set<number>) => {
    const nextSet = new Set<number>(liveNotes);
    for (let i = 0; i < engineNotes.length; i++) {
      nextSet.add(engineNotes[i]);
    }
    const prevSet = prevSoundingSetRef.current;
    const hoverPitch = hoverPitchRef.current;

    const updatePitch = (p: number, active: boolean) => {
      const cell = pitchCellRefs.current.get(p);
      if (cell) cell.classList.toggle('active-pitch', active);
      const row = rowElRefs.current.get(p);
      if (row) row.classList.toggle('active-row', active);
      if (isBlackKey(p)) {
        const span = pitchLabelRefs.current.get(p);
        if (span) {
          span.textContent = active || hoverPitch === p ? midiToName(p) : '';
        }
      }
    };

    for (const p of prevSet) {
      if (!nextSet.has(p)) updatePitch(p, false);
    }
    for (const p of nextSet) {
      if (!prevSet.has(p)) updatePitch(p, true);
    }
    prevSoundingSetRef.current = nextSet;
  }, []);

  useEffect(() => {
    liveNotesRef.current = liveActiveNotes;
    syncSoundingDom(audioTelemetry.get().soundingNotes, liveActiveNotes);
  }, [liveActiveNotes, syncSoundingDom]);

  useEffect(() => {
    const syncAnchor = (beat: number, playing: boolean) => {
      if (isScrubbingPlayheadRef.current) return;
      const now = performance.now();
      const anim = playheadAnimRef.current;
      if (!playing) {
        anim.anchorBeat = beat;
        anim.anchorMs = now;
        anim.displayBeat = beat;
        anim.wasPlaying = false;
        applyPlayheadPx(beat * pxPerBeat);
        return;
      }

      const dtSec = anim.wasPlaying ? Math.max(0, (now - anim.anchorMs) / 1000) : 0;
      const estBeat = anim.anchorBeat + (dtSec * Math.max(20, project.bpm)) / 60;
      const diff = beat - estBeat;

      // Snap on playback start, loop wrap, or seek; gently blend out IPC polling jitter otherwise
      if (!anim.wasPlaying || Math.abs(diff) > 0.28 || beat < estBeat - 0.15) {
        anim.anchorBeat = beat;
        anim.displayBeat = beat;
      } else {
        anim.anchorBeat = estBeat + diff * 0.35;
        anim.displayBeat = anim.anchorBeat;
      }
      anim.anchorMs = now;
      anim.wasPlaying = true;
      applyPlayheadPx(anim.displayBeat * pxPerBeat);
    };

    const unsubTelemetry = audioTelemetry.subscribe((t) => {
      syncAnchor(t.currentBeat, t.isPlaying);
      syncSoundingDom(t.soundingNotes, liveNotesRef.current);
    });
    const unsubRewind = audioTelemetry.subscribeRewind(() => {
      const anim = playheadAnimRef.current;
      anim.anchorBeat = 0;
      anim.anchorMs = performance.now();
      anim.displayBeat = 0;
      anim.wasPlaying = false;
      applyPlayheadPx(0);
      if (gridRef.current) gridRef.current.scrollLeft = 0;
      if (headerLaneRef.current) headerLaneRef.current.scrollLeft = 0;
      if (velRef.current) velRef.current.scrollLeft = 0;
      if (pedalRef.current) pedalRef.current.scrollLeft = 0;
    });
    return () => {
      unsubTelemetry();
      unsubRewind();
    };
  }, [pxPerBeat, project.bpm, applyPlayheadPx, syncSoundingDom]);

  // Smooth 60-144fps rAF playhead glide & continuous scroll-follow during playback
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;

    const tick = (now: number) => {
      const anim = playheadAnimRef.current;
      const dtSec = Math.max(0, (now - anim.anchorMs) / 1000);
      let beat = anim.anchorBeat + (dtSec * Math.max(20, project.bpm)) / 60;

      if (project.loop_enabled && project.loop_end > project.loop_start) {
        if (beat >= project.loop_end) {
          const span = project.loop_end - project.loop_start;
          beat = project.loop_start + ((beat - project.loop_start) % span);
        }
      } else {
        beat = Math.min(project.total_beats, beat);
      }

      anim.displayBeat = beat;
      const px = beat * pxPerBeat;
      applyPlayheadPx(px);

      if (autoFollow && gridRef.current) {
        const el = gridRef.current;
        const viewLeft = el.scrollLeft;
        const viewW = el.clientWidth;
        if (px < viewLeft) {
          const nextLeft = Math.max(0, px - 64);
          el.scrollLeft = nextLeft;
          if (headerLaneRef.current) headerLaneRef.current.scrollLeft = nextLeft;
          if (velRef.current) velRef.current.scrollLeft = nextLeft;
          if (pedalRef.current) pedalRef.current.scrollLeft = nextLeft;
        } else if (px > viewLeft + viewW * 0.72) {
          const nextLeft = Math.max(0, px - viewW * 0.72);
          el.scrollLeft = nextLeft;
          if (headerLaneRef.current) headerLaneRef.current.scrollLeft = nextLeft;
          if (velRef.current) velRef.current.scrollLeft = nextLeft;
          if (pedalRef.current) pedalRef.current.scrollLeft = nextLeft;
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [
    isPlaying,
    pxPerBeat,
    autoFollow,
    project.bpm,
    project.loop_enabled,
    project.loop_start,
    project.loop_end,
    project.total_beats,
    applyPlayheadPx,
  ]);

  const snap = useCallback(
    (b: number) => {
      if (snapBeats <= 0) return Math.max(0, b);
      return Math.max(0, Math.round(b / snapBeats) * snapBeats);
    },
    [snapBeats],
  );

  const snapFloor = useCallback(
    (b: number) => {
      if (snapBeats <= 0) return Math.max(0, b);
      return Math.max(0, Math.floor(b / snapBeats) * snapBeats);
    },
    [snapBeats],
  );

  const clientToGrid = useCallback(
    (clientX: number, clientY: number) => {
      const el = gridRef.current;
      if (!el) return { beat: 0, pitch: 60, gx: 0, gy: 0 };
      const rect = el.getBoundingClientRect();
      const gx = clientX - rect.left + el.scrollLeft;
      const gy = clientY - rect.top + el.scrollTop;
      const beat = Math.max(0, Math.min(project.total_beats - 0.0625, gx / pxPerBeat));
      const row = Math.floor(gy / ROW_HEIGHT);
      const pitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, MAX_PITCH - row));
      return { beat, pitch, gx, gy };
    },
    [project.total_beats, pxPerBeat],
  );

  const deleteSelected = useCallback(() => {
    if (effectiveSelectedIds.size === 0) return;
    onCommitHistorySnapshot();
    onUpdateProject(
      (prev) => ({
        ...prev,
        notes: prev.notes.filter((n) => !effectiveSelectedIds.has(n.id)),
      }),
      false,
    );
    setSelectedIds(new Set());
  }, [effectiveSelectedIds, setSelectedIds, onCommitHistorySnapshot, onUpdateProject]);

  const transposeSelected = useCallback(
    (semis: number) => {
      if (effectiveSelectedIds.size === 0 || semis === 0) return;
      const selNotes = project.notes.filter((n) => effectiveSelectedIds.has(n.id));
      if (selNotes.length === 0) return;
      // Clamp transpose delta for the entire selection so chord intervals never collapse at keyboard bounds
      const minPitch = Math.min(...selNotes.map((n) => n.pitch));
      const maxPitch = Math.max(...selNotes.map((n) => n.pitch));
      const safeSemis = Math.max(MIN_PITCH - minPitch, Math.min(MAX_PITCH - maxPitch, semis));
      if (safeSemis === 0) return;
      onCommitHistorySnapshot();
      onUpdateProject(
        (prev) => ({
          ...prev,
          notes: prev.notes.map((n) =>
            effectiveSelectedIds.has(n.id) ? { ...n, pitch: n.pitch + safeSemis } : n,
          ),
        }),
        false,
      );
    },
    [effectiveSelectedIds, project.notes, onCommitHistorySnapshot, onUpdateProject],
  );

  const duplicateSelected = useCallback(() => {
    const sel = project.notes.filter((n) => effectiveSelectedIds.has(n.id));
    if (sel.length === 0) return;
    onCommitHistorySnapshot();
    const minStart = Math.min(...sel.map((n) => n.start_beat));
    const maxEnd = Math.max(...sel.map((n) => n.start_beat + n.duration_beats));
    const span = Math.max(
      snapBeats || 1,
      Math.ceil((maxEnd - minStart) / bpb) * bpb || maxEnd - minStart,
    );
    const nextIds = new Set<string>();
    const dupes = sel.map((n) => {
      const id = nextEventId('dup');
      nextIds.add(id);
      return { ...n, id, start_beat: n.start_beat + span };
    });
    setSelectedIds(nextIds);
    onUpdateProject(
      (prev) => ({
        ...prev,
        total_beats: Math.max(
          prev.total_beats,
          ...dupes.map((d) => Math.ceil((d.start_beat + d.duration_beats) / bpb) * bpb),
        ),
        notes: [...prev.notes, ...dupes],
      }),
      false,
    );
  }, [project.notes, effectiveSelectedIds, setSelectedIds, snapBeats, bpb, onCommitHistorySnapshot, onUpdateProject]);

  // Arranger keyboard shortcuts (Delete, Copy, Paste, Duplicate, Select All, Arrow Transpose/Nudge)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLElement &&
        (['textarea', 'select'].includes(e.target.tagName.toLowerCase()) ||
          (e.target.tagName.toLowerCase() === 'input' &&
            !['range', 'checkbox', 'radio', 'button'].includes(
              (e.target as HTMLInputElement).type,
            )))
      ) {
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        const all = new Set(
          project.notes.filter((n) => n.track_idx === activeTrackIdx).map((n) => n.id),
        );
        setSelectedIds(all);
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && effectiveSelectedIds.size > 0) {
        e.preventDefault();
        clipboardRef.current = project.notes
          .filter((n) => effectiveSelectedIds.has(n.id))
          .map((n) => ({ ...n }));
        return;
      }

      if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'v' &&
        clipboardRef.current.length > 0
      ) {
        e.preventDefault();
        onCommitHistorySnapshot();
        const minStart = Math.min(...clipboardRef.current.map((n) => n.start_beat));
        const targetBeat = snap(audioTelemetry.get().currentBeat);
        const pastedIds = new Set<string>();
        const pasted = clipboardRef.current.map((n) => {
          const id = nextEventId('cp');
          pastedIds.add(id);
          return {
            ...n,
            id,
            track_idx: activeTrackIdx,
            start_beat: Math.max(0, targetBeat + (n.start_beat - minStart)),
          };
        });
        setSelectedIds(pastedIds);
        onUpdateProject(
          (prev) => ({
            ...prev,
            total_beats: Math.max(
              prev.total_beats,
              ...pasted.map((x) => Math.ceil((x.start_beat + x.duration_beats) / bpb) * bpb),
            ),
            notes: [...prev.notes, ...pasted],
          }),
          false,
        );
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd' && effectiveSelectedIds.size > 0) {
        e.preventDefault();
        duplicateSelected();
        return;
      }

      if (e.key === 'Enter' && effectiveSelectedIds.size > 0) {
        e.preventDefault();
        confirmSelection();
        return;
      }

      if ((e.key === 'Delete' || e.key === 'Backspace') && effectiveSelectedIds.size > 0) {
        e.preventDefault();
        deleteSelected();
        return;
      }

      if (effectiveSelectedIds.size > 0 && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const delta = (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 12 : 1);
        transposeSelected(delta);
        return;
      }

      if (effectiveSelectedIds.size > 0 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        const selNotes = project.notes.filter((n) => effectiveSelectedIds.has(n.id));
        if (selNotes.length === 0) return;
        const step = snapBeats > 0 ? snapBeats : 0.25;
        const rawDelta = e.key === 'ArrowRight' ? step : -step;
        const minStart = Math.min(...selNotes.map((n) => n.start_beat));
        const safeDelta = Math.max(-minStart, rawDelta);
        if (Math.abs(safeDelta) < 1e-6) return;
        onCommitHistorySnapshot();
        onUpdateProject(
          (prev) => {
            let maxEnd = prev.total_beats;
            const nextNotes = prev.notes.map((n) => {
              if (!effectiveSelectedIds.has(n.id)) return n;
              const nextStart = Math.max(0, n.start_beat + safeDelta);
              maxEnd = Math.max(maxEnd, nextStart + n.duration_beats);
              return { ...n, start_beat: nextStart };
            });
            return {
              ...prev,
              total_beats:
                maxEnd > prev.total_beats ? Math.ceil(maxEnd / bpb) * bpb : prev.total_beats,
              notes: nextNotes,
            };
          },
          false,
        );
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    project.notes,
    activeTrackIdx,
    effectiveSelectedIds,
    setSelectedIds,
    snapBeats,
    bpb,
    snap,
    onCommitHistorySnapshot,
    onUpdateProject,
    deleteSelected,
    transposeSelected,
    duplicateSelected,
    confirmSelection,
  ]);

  const quantizeNotes = () => {
    const grid = snapBeats > 0 ? snapBeats : 0.25;
    onCommitHistorySnapshot();
    const hasSel = effectiveSelectedIds.size > 0;
    onUpdateProject(
      (prev) => ({
        ...prev,
        notes: prev.notes.map((n) => {
          if (n.track_idx !== activeTrackIdx) return n;
          if (hasSel && !effectiveSelectedIds.has(n.id)) return n;
          return {
            ...n,
            start_beat: Math.max(0, Math.round(n.start_beat / grid) * grid),
          };
        }),
      }),
      false,
    );
  };

  const humanizeTrackNotes = () => {
    onCommitHistorySnapshot();
    const hasSel = effectiveSelectedIds.size > 0;
    onUpdateProject(
      (prev) => ({
        ...prev,
        notes: prev.notes.map((n) => {
          if (n.track_idx !== activeTrackIdx) return n;
          if (hasSel && !effectiveSelectedIds.has(n.id)) return n;
          const velDelta = Math.round((Math.random() - 0.5) * 14);
          const timeDelta = (Math.random() - 0.5) * 0.03;
          return {
            ...n,
            start_beat: Math.max(0, n.start_beat + timeDelta),
            velocity: Math.max(24, Math.min(124, n.velocity + velDelta)),
          };
        }),
      }),
      false,
    );
  };

  const eraseAtGridPos = (beat: number, pitch: number) => {
    const hitNotes = latestProjectRef.current.notes.filter(
      (n) =>
        n.track_idx === activeTrackIdx &&
        n.pitch === pitch &&
        beat >= n.start_beat - 0.02 &&
        beat <= n.start_beat + n.duration_beats + 0.02,
    );
    if (hitNotes.length === 0) return;
    ensureHistoryOnce();
    const removeIds = new Set(hitNotes.map((h) => h.id));
    onUpdateProject(
      (prev) => ({
        ...prev,
        notes: prev.notes.filter((n) => !removeIds.has(n.id)),
      }),
      false,
    );
    setSelectedIds((prev) => {
      const next = new Set(prev);
      removeIds.forEach((id) => next.delete(id));
      return next;
    });
  };

  const handleGridPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = gridRef.current;
    if (!el) return;

    // Never draw, erase, or capture when user clicks/drags the native vertical/horizontal scrollbars or outside the score canvas
    if (isPointerOnScrollbar(el, e.clientX, e.clientY)) return;
    if (!(e.target as HTMLElement).closest('.pr-grid-canvas')) return;

    // Middle mouse button (scroll wheel press): smooth 2D pan across score area (even over notes)
    if (e.button === 1) {
      e.preventDefault();
      setIsPanning(true);
      dragStateRef.current = {
        type: 'pan',
        startX: e.clientX,
        startY: e.clientY,
        startGridX: 0,
        startGridY: 0,
        anchorPitch: 0,
        origScrollLeft: el.scrollLeft,
        origScrollTop: el.scrollTop,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    const { beat, pitch, gx, gy } = clientToGrid(e.clientX, e.clientY);

    // Right-click drag sweep erase
    if (e.button === 2) {
      isErasingRef.current = true;
      pendingHistoryRef.current = true;
      eraseAtGridPos(beat, pitch);
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    // Ignore any non-primary mouse buttons (e.g. side back/forward buttons)
    if (e.button !== 0) return;

    if ((e.target as HTMLElement).closest('.pr-note')) return;

    const snappedBeat = snapFloor(beat);

    if (tool === 'erase') {
      isErasingRef.current = true;
      pendingHistoryRef.current = true;
      eraseAtGridPos(beat, pitch);
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    if (tool === 'select' || e.shiftKey) {
      const baseSel = e.shiftKey ? new Set(effectiveSelectedIds) : new Set<string>();
      if (!e.shiftKey) setSelectedIds(new Set());
      setMarqueeBox({ x: gx, y: gy, w: 0, h: 0 });
      dragStateRef.current = {
        type: 'marquee',
        startX: e.clientX,
        startY: e.clientY,
        startGridX: gx,
        startGridY: gy,
        anchorPitch: pitch,
        baseSelectedIds: baseSel,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    if (tool === 'chord') {
      onCommitHistorySnapshot();
      const preset = CHORD_STAMPS.find((c) => c.id === chordStampId) ?? CHORD_STAMPS[0];
      const newIds = new Set<string>();
      const seenPitches = new Set<number>();
      const newNotes: NoteEvent[] = [];
      preset.intervals.forEach((iv, idx) => {
        const p = Math.min(MAX_PITCH, pitch + iv);
        if (seenPitches.has(p)) return;
        seenPitches.add(p);
        const st = stampArpeggiate ? snappedBeat + idx * 0.25 : snappedBeat;
        const dur = stampArpeggiate ? Math.max(0.5, 1.5 - idx * 0.2) : 2.0;
        const id = nextEventId('n');
        newIds.add(id);
        newNotes.push({
          id,
          track_idx: activeTrackIdx,
          pitch: p,
          start_beat: st,
          duration_beats: dur,
          velocity: 74 + idx * 4,
        });
      });
      setSelectedIds(newIds);
      onUpdateProject(
        (prev) => ({
          ...prev,
          total_beats: Math.max(
            prev.total_beats,
            ...newNotes.map((n) => Math.ceil((n.start_beat + n.duration_beats) / bpb) * bpb),
          ),
          notes: [...prev.notes, ...newNotes],
        }),
        false,
      );
      newNotes.forEach((n, idx) => {
        const t1 = window.setTimeout(
          () => {
            chordTimersRef.current = chordTimersRef.current.filter((tid) => tid !== t1);
            activeChordAuditionRef.current.add(n.pitch);
            onAuditionNote(n.pitch, n.velocity);
            const t2 = window.setTimeout(() => {
              chordTimersRef.current = chordTimersRef.current.filter((tid) => tid !== t2);
              activeChordAuditionRef.current.delete(n.pitch);
              onAuditionNoteOffRef.current(n.pitch);
            }, 320);
            chordTimersRef.current.push(t2);
          },
          stampArpeggiate ? idx * 75 : 0,
        );
        chordTimersRef.current.push(t1);
      });
      return;
    }

    // Draw tool: create note at cell and drag duration immediately
    onCommitHistorySnapshot();
    const newId = nextEventId('n');
    const defaultDur = Math.max(0.25, snapBeats || 0.5);
    const newNote: NoteEvent = {
      id: newId,
      track_idx: activeTrackIdx,
      pitch,
      start_beat: snappedBeat,
      duration_beats: defaultDur,
      velocity: 84,
    };
    setSelectedIds(new Set([newId]));
    setJustConfirmed(false);
    setActiveHudNoteId(newId);
    lastAuditionPitchRef.current = pitch;
    onAuditionNote(pitch, 84);
    onUpdateProject(
      (prev) => ({
        ...prev,
        total_beats: Math.max(
          prev.total_beats,
          Math.ceil((snappedBeat + defaultDur) / bpb) * bpb,
        ),
        notes: [...prev.notes, newNote],
      }),
      false,
    );
    const origNotes = new Map([
      [newId, { start_beat: snappedBeat, pitch, duration_beats: defaultDur }],
    ]);
    dragStateRef.current = {
      type: 'resize',
      startX: e.clientX,
      startY: e.clientY,
      startGridX: gx,
      startGridY: gy,
      anchorPitch: pitch,
      origNotes,
      lastDxBeats: 0,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleNotePointerDown = (
    note: NoteEvent,
    mode: 'move' | 'resize',
    e: React.PointerEvent<HTMLDivElement>,
  ) => {
    // Allow middle-button pan to bubble up to grid container even when clicking on a note
    if (e.button === 1) return;
    e.stopPropagation();
    if (e.button === 2 || (e.button === 0 && tool === 'erase')) {
      onCommitHistorySnapshot();
      onUpdateProject(
        (prev) => ({
          ...prev,
          notes: prev.notes.filter((n) => n.id !== note.id),
        }),
        false,
      );
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(note.id);
        return next;
      });
      isErasingRef.current = true;
      pendingHistoryRef.current = false;
      gridRef.current?.setPointerCapture(e.pointerId);
      return;
    }
    if (e.button !== 0) return;

    // Lazily commit undo snapshot only if move/resize actually changes notes
    pendingHistoryRef.current = true;

    let workingSel = new Set(effectiveSelectedIds);
    if (e.shiftKey) {
      if (workingSel.has(note.id)) workingSel.delete(note.id);
      else workingSel.add(note.id);
    } else if (!workingSel.has(note.id)) {
      workingSel = new Set([note.id]);
    }
    setSelectedIds(workingSel);
    setJustConfirmed(false);
    setActiveHudNoteId(note.id);

    const origNotes = new Map<
      string,
      { start_beat: number; pitch: number; duration_beats: number }
    >();
    for (const n of project.notes) {
      if (workingSel.has(n.id)) {
        origNotes.set(n.id, {
          start_beat: n.start_beat,
          pitch: n.pitch,
          duration_beats: n.duration_beats,
        });
      }
    }

    lastAuditionPitchRef.current = note.pitch;
    onAuditionNote(note.pitch, note.velocity);

    const { gx, gy } = clientToGrid(e.clientX, e.clientY);
    dragStateRef.current = {
      type: mode,
      startX: e.clientX,
      startY: e.clientY,
      startGridX: gx,
      startGridY: gy,
      anchorPitch: note.pitch,
      origNotes,
      lastDxBeats: 0,
      lastDyRows: 0,
    };
    gridRef.current?.setPointerCapture(e.pointerId);
  };

  const handleGridPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = gridRef.current;
    const ds = dragStateRef.current;

    if (ds?.type === 'pan') {
      if ((e.buttons & 4) === 0) {
        handleGridPointerUp(e);
        return;
      }
      if (el) {
        const nextLeft = Math.max(0, (ds.origScrollLeft ?? 0) - (e.clientX - ds.startX));
        const nextTop = Math.max(0, (ds.origScrollTop ?? 0) - (e.clientY - ds.startY));
        el.scrollLeft = nextLeft;
        el.scrollTop = nextTop;
        syncHorizontalScroll(el.scrollLeft);
        if (pitchScrollRef.current) pitchScrollRef.current.scrollTop = el.scrollTop;
        syncVisiblePitchRange();
      }
      return;
    }

    if (el && !ds && !isErasingRef.current && isPointerOnScrollbar(el, e.clientX, e.clientY)) {
      setHoverInfo(null);
      return;
    }

    const { beat, pitch, gx, gy } = clientToGrid(e.clientX, e.clientY);
    const nextBar = Math.floor(beat / bpb) + 1;
    const nextBeatInBar = Math.floor(beat % bpb) + 1;
    setHoverInfo((prev) =>
      prev && prev.pitch === pitch && prev.bar === nextBar && prev.beatInBar === nextBeatInBar
        ? prev
        : { pitch, bar: nextBar, beatInBar: nextBeatInBar },
    );

    if (isErasingRef.current) {
      const stillHolding = (tool === 'erase' && (e.buttons & 1) !== 0) || (e.buttons & 2) !== 0;
      if (!stillHolding) {
        handleGridPointerUp(e);
        return;
      }
      eraseAtGridPos(beat, pitch);
      return;
    }

    if (!ds) return;

    // Safety guard if primary mouse button was released outside capture
    if ((e.buttons & 1) === 0) {
      handleGridPointerUp(e);
      return;
    }

    if (ds.type === 'marquee') {
      const x = Math.min(ds.startGridX, gx);
      const y = Math.min(ds.startGridY, gy);
      const w = Math.abs(gx - ds.startGridX);
      const h = Math.abs(gy - ds.startGridY);
      setMarqueeBox({ x, y, w, h });

      const bMin = x / pxPerBeat;
      const bMax = (x + w) / pxPerBeat;
      const pMax = MAX_PITCH - Math.floor(y / ROW_HEIGHT);
      const pMin = MAX_PITCH - Math.floor((y + h) / ROW_HEIGHT);
      const hit = new Set<string>(ds.baseSelectedIds);
      for (const n of project.notes) {
        if (n.track_idx !== activeTrackIdx) continue;
        const nEnd = n.start_beat + n.duration_beats;
        if (nEnd >= bMin && n.start_beat <= bMax && n.pitch >= pMin && n.pitch <= pMax) {
          hit.add(n.id);
        }
      }
      setSelectedIds(hit);
      return;
    }

    if (!ds.origNotes) return;
    const dxBeats = (gx - ds.startGridX) / pxPerBeat;
    const dyRows = Math.round((gy - ds.startGridY) / ROW_HEIGHT);

    if (ds.type === 'move') {
      let minOrigStart = Infinity;
      let minOrigPitch = MAX_PITCH;
      let maxOrigPitch = MIN_PITCH;
      ds.origNotes.forEach((o) => {
        if (o.start_beat < minOrigStart) minOrigStart = o.start_beat;
        if (o.pitch < minOrigPitch) minOrigPitch = o.pitch;
        if (o.pitch > maxOrigPitch) maxOrigPitch = o.pitch;
      });

      const rawDeltaBeat =
        snapBeats > 0 ? Math.round(dxBeats / snapBeats) * snapBeats : dxBeats;
      const snappedDeltaBeat = Math.max(-minOrigStart, rawDeltaBeat);
      const clampedDyRows = Math.max(
        maxOrigPitch - MAX_PITCH,
        Math.min(minOrigPitch - MIN_PITCH, dyRows),
      );

      if (
        Math.abs(snappedDeltaBeat - (ds.lastDxBeats ?? 0)) < 1e-6 &&
        clampedDyRows === (ds.lastDyRows ?? 0)
      ) {
        return;
      }
      ds.lastDxBeats = snappedDeltaBeat;
      ds.lastDyRows = clampedDyRows;

      ensureHistoryOnce();
      const newAnchorPitch = Math.max(
        MIN_PITCH,
        Math.min(MAX_PITCH, ds.anchorPitch - clampedDyRows),
      );
      if (lastAuditionPitchRef.current !== newAnchorPitch) {
        if (lastAuditionPitchRef.current !== null) {
          onAuditionNoteOff(lastAuditionPitchRef.current);
        }
        lastAuditionPitchRef.current = newAnchorPitch;
        onAuditionNote(newAnchorPitch, 86);
      }

      onUpdateProject(
        (prev) => {
          let maxEnd = prev.total_beats;
          const nextNotes = prev.notes.map((n) => {
            const orig = ds.origNotes?.get(n.id);
            if (!orig) return n;
            const nextStart = Math.max(0, orig.start_beat + snappedDeltaBeat);
            maxEnd = Math.max(maxEnd, nextStart + orig.duration_beats);
            return {
              ...n,
              start_beat: nextStart,
              pitch: orig.pitch - clampedDyRows,
            };
          });
          return {
            ...prev,
            total_beats:
              maxEnd > prev.total_beats ? Math.ceil(maxEnd / bpb) * bpb : prev.total_beats,
            notes: nextNotes,
          };
        },
        false,
      );
    } else if (ds.type === 'resize') {
      const minDur = Math.max(0.125, snapBeats || 0.25);
      const delta = snapBeats > 0 ? Math.round(dxBeats / snapBeats) * snapBeats : dxBeats;
      if (Math.abs(delta - (ds.lastDxBeats ?? 0)) < 1e-6) return;
      ds.lastDxBeats = delta;

      ensureHistoryOnce();
      onUpdateProject(
        (prev) => {
          let maxEnd = prev.total_beats;
          const nextNotes = prev.notes.map((n) => {
            const orig = ds.origNotes?.get(n.id);
            if (!orig) return n;
            const nextDur = Math.max(minDur, orig.duration_beats + delta);
            maxEnd = Math.max(maxEnd, n.start_beat + nextDur);
            return { ...n, duration_beats: nextDur };
          });
          return {
            ...prev,
            total_beats:
              maxEnd > prev.total_beats ? Math.ceil(maxEnd / bpb) * bpb : prev.total_beats,
            notes: nextNotes,
          };
        },
        false,
      );
    }
  };

  const handleGridPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (lastAuditionPitchRef.current !== null) {
      onAuditionNoteOff(lastAuditionPitchRef.current);
      lastAuditionPitchRef.current = null;
    }
    isErasingRef.current = false;
    pendingHistoryRef.current = false;
    setIsPanning(false);
    setActiveHudNoteId(null);
    setMarqueeBox(null);
    dragStateRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
  };

  // Velocity painting (supports direct stem targeting as well as horizontal sweep)
  const paintVelocityAt = (
    clientX: number,
    clientY: number,
    explicitTargets?: Set<string> | null,
  ) => {
    const el = velRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const scrollLeft = gridRef.current?.scrollLeft ?? 0;
    const beat = (clientX - rect.left + scrollLeft) / pxPerBeat;
    const relY = Math.min(1, Math.max(0, 1 - (clientY - rect.top) / Math.max(1, rect.height)));
    const newVel = Math.max(1, Math.min(127, Math.round(relY * 127)));

    const targets = explicitTargets !== undefined ? explicitTargets : dragStateRef.current?.velTargetIds;
    if (targets && targets.size > 0) {
      const firstMatch = latestProjectRef.current.notes.find((n) => targets.has(n.id));
      const label =
        targets.size === 1 && firstMatch
          ? `${midiToName(firstMatch.pitch)} · ${newVel}`
          : `${targets.size}音 · ${newVel}`;
      setVelDragReadout(label);
      ensureHistoryOnce();
      onUpdateProject(
        (prev) => ({
          ...prev,
          notes: prev.notes.map((n) => (targets.has(n.id) ? { ...n, velocity: newVel } : n)),
        }),
        false,
      );
      return;
    }

    const hasSel = effectiveSelectedIds.size > 0;
    const hitTol = Math.max(0.08, 12 / pxPerBeat);
    const hits = latestProjectRef.current.notes.filter(
      (n) =>
        n.track_idx === activeTrackIdx &&
        (!hasSel || effectiveSelectedIds.has(n.id)) &&
        Math.abs(n.start_beat - beat) <= hitTol,
    );
    setVelDragReadout(
      hits.length === 1 ? `${midiToName(hits[0].pitch)} · ${newVel}` : `力度 ${newVel}`,
    );
    if (hits.length === 0) return;

    const hitSet = new Set(hits.map((h) => h.id));
    ensureHistoryOnce();
    onUpdateProject(
      (prev) => ({
        ...prev,
        notes: prev.notes.map((n) => (hitSet.has(n.id) ? { ...n, velocity: newVel } : n)),
      }),
      false,
    );
  };

  const patchNoteById = useCallback(
    (noteId: string, patch: Partial<NoteEvent>, recordHistory = true) => {
      if (recordHistory) {
        onCommitHistorySnapshot();
      }
      onUpdateProject((prev) => {
        let maxEnd = prev.total_beats;
        const nextNotes = prev.notes.map((n) => {
          if (n.id !== noteId) return n;
          const updated: NoteEvent = {
            ...n,
            ...patch,
            pitch: Math.max(MIN_PITCH, Math.min(MAX_PITCH, patch.pitch ?? n.pitch)),
            start_beat: Math.max(0, patch.start_beat ?? n.start_beat),
            duration_beats: Math.max(0.0625, patch.duration_beats ?? n.duration_beats),
            velocity: Math.max(1, Math.min(127, Math.round(patch.velocity ?? n.velocity))),
          };
          maxEnd = Math.max(maxEnd, updated.start_beat + updated.duration_beats);
          return updated;
        });
        return {
          ...prev,
          total_beats:
            maxEnd > prev.total_beats ? Math.ceil(maxEnd / bpb) * bpb : prev.total_beats,
          notes: nextNotes,
        };
      }, false);
    },
    [bpb, onCommitHistorySnapshot, onUpdateProject],
  );

  // Pedal Lane creation / move / resize
  const handlePedalPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.pedal-block')) return;
    const el = pedalRef.current;
    if (!el) return;
    onCommitHistorySnapshot();
    const rect = el.getBoundingClientRect();
    const scrollLeft = gridRef.current?.scrollLeft ?? 0;
    const beat = snapFloor((e.clientX - rect.left + scrollLeft) / pxPerBeat);
    const id = nextEventId('ped');
    const newPedal: PedalEvent = {
      id,
      track_idx: activeTrackIdx,
      start_beat: beat,
      duration_beats: 2.0,
    };
    onUpdateProject((prev) => ({ ...prev, pedals: [...prev.pedals, newPedal] }), false);
    dragStateRef.current = {
      type: 'pedal-create',
      pedalId: id,
      startX: e.clientX,
      startY: e.clientY,
      startGridX: 0,
      startGridY: 0,
      anchorPitch: 0,
      origPedalBeat: beat,
      origPedalDur: 2.0,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePedalPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const ds = dragStateRef.current;
    if (!ds || !ds.pedalId) return;
    const dxBeats = (e.clientX - ds.startX) / pxPerBeat;
    if (ds.type === 'pedal-create') {
      if (dxBeats < 0.15) return;
      const dur = Math.max(0.25, snap(dxBeats));
      onUpdateProject(
        (prev) => ({
          ...prev,
          pedals: prev.pedals.map((p) => (p.id === ds.pedalId ? { ...p, duration_beats: dur } : p)),
        }),
        false,
      );
    } else if (ds.type === 'pedal-resize') {
      ensureHistoryOnce();
      const dur = Math.max(0.25, snap((ds.origPedalDur ?? 2.0) + dxBeats));
      onUpdateProject(
        (prev) => ({
          ...prev,
          pedals: prev.pedals.map((p) => (p.id === ds.pedalId ? { ...p, duration_beats: dur } : p)),
        }),
        false,
      );
    } else if (ds.type === 'pedal-move') {
      ensureHistoryOnce();
      const sb = Math.max(0, snap((ds.origPedalBeat ?? 0) + dxBeats));
      onUpdateProject(
        (prev) => ({
          ...prev,
          pedals: prev.pedals.map((p) => (p.id === ds.pedalId ? { ...p, start_beat: sb } : p)),
        }),
        false,
      );
    }
  };

  const resetLoop = useCallback(
    (keepEnabled = false) => {
      onUpdateProject(
        (prev) => ({
          ...prev,
          loop_enabled: keepEnabled,
          loop_start: 0,
          loop_end: prev.total_beats,
        }),
        false,
      );
    },
    [onUpdateProject],
  );

  // Ruler Seek (60fps smooth scrubbing) + Interactive Loop Region Dragging
  const applyScrubBeat = useCallback(
    (beat: number, emitSeekNow: boolean) => {
      const clamped = Math.max(0, Math.min(project.total_beats, beat));
      const now = performance.now();
      const anim = playheadAnimRef.current;
      anim.anchorBeat = clamped;
      anim.displayBeat = clamped;
      anim.anchorMs = now;
      applyPlayheadPx(clamped * pxPerBeat);
      setScrubBeatPreview(clamped);

      if (emitSeekNow || now - lastSeekEmitMsRef.current >= 32) {
        lastSeekEmitMsRef.current = now;
        onSeek(clamped);
      }
    },
    [project.total_beats, pxPerBeat, applyPlayheadPx, onSeek],
  );

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const rawBeat = Math.max(0, Math.min(project.total_beats, (e.clientX - rect.left) / pxPerBeat));

    if (e.altKey) {
      const anchor = snapFloor(rawBeat);
      dragStateRef.current = {
        type: 'loop-paint',
        startX: e.clientX,
        startY: e.clientY,
        startGridX: 0,
        startGridY: 0,
        anchorPitch: 0,
        anchorBeat: anchor,
      };
      onUpdateProject(
        (prev) => ({
          ...prev,
          loop_enabled: true,
          loop_start: anchor,
          loop_end: Math.min(prev.total_beats, anchor + bpb),
        }),
        false,
      );
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    isScrubbingPlayheadRef.current = true;
    dragStateRef.current = {
      type: 'seek',
      startX: e.clientX,
      startY: e.clientY,
      startGridX: 0,
      startGridY: 0,
      anchorPitch: 0,
      hasDragged: false,
    };
    const startBeat = e.shiftKey ? snap(rawBeat) : rawBeat;
    applyScrubBeat(startBeat, true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleRulerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const ds = dragStateRef.current;
    if (!ds) return;

    if (ds.type === 'seek') {
      if (Math.abs(e.clientX - ds.startX) > 3) {
        ds.hasDragged = true;
      }
      // Edge auto-scroll while scrubbing near viewport borders
      const laneEl = headerLaneRef.current;
      if (laneEl) {
        const laneRect = laneEl.getBoundingClientRect();
        let nextScroll: number | null = null;
        if (e.clientX > laneRect.right - 20) {
          nextScroll = Math.min(
            Math.max(0, totalWidth - laneEl.clientWidth),
            laneEl.scrollLeft + Math.min(28, (e.clientX - (laneRect.right - 20)) * 0.6),
          );
        } else if (e.clientX < laneRect.left + 20) {
          nextScroll = Math.max(0, laneEl.scrollLeft - Math.min(28, (laneRect.left + 20 - e.clientX) * 0.6));
        }
        if (nextScroll !== null) {
          laneEl.scrollLeft = nextScroll;
          if (gridRef.current) gridRef.current.scrollLeft = nextScroll;
          if (velRef.current) velRef.current.scrollLeft = nextScroll;
          if (pedalRef.current) pedalRef.current.scrollLeft = nextScroll;
        }
      }

      const rect = e.currentTarget.getBoundingClientRect();
      const rawBeat = Math.max(0, Math.min(project.total_beats, (e.clientX - rect.left) / pxPerBeat));
      const beat = e.shiftKey ? snap(rawBeat) : rawBeat;
      applyScrubBeat(beat, false);
      return;
    }

    if (ds.type !== 'loop-start' && ds.type !== 'loop-end' && ds.type !== 'loop-paint') return;

    const dxBeats = (e.clientX - ds.startX) / pxPerBeat;
    const minSpan = Math.max(0.5, snapBeats || 0.5);

    if (ds.type === 'loop-start') {
      const nextStart = Math.max(
        0,
        Math.min((ds.origLoopEnd ?? 4) - minSpan, snap((ds.origLoopStart ?? 0) + dxBeats)),
      );
      onUpdateProject((prev) => ({ ...prev, loop_start: nextStart }), false);
    } else if (ds.type === 'loop-end') {
      const nextEnd = Math.min(
        project.total_beats,
        Math.max((ds.origLoopStart ?? 0) + minSpan, snap((ds.origLoopEnd ?? 16) + dxBeats)),
      );
      onUpdateProject((prev) => ({ ...prev, loop_end: nextEnd }), false);
    } else if (ds.type === 'loop-paint') {
      const anchor = ds.anchorBeat ?? 0;
      const cur = snap(Math.max(0, Math.min(project.total_beats, anchor + dxBeats)));
      const s = Math.min(anchor, cur);
      const en = Math.max(s + minSpan, Math.max(anchor, cur));
      onUpdateProject(
        (prev) => ({
          ...prev,
          loop_enabled: true,
          loop_start: s,
          loop_end: Math.min(prev.total_beats, en),
        }),
        false,
      );
    }
  };

  const handleRulerPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const ds = dragStateRef.current;
    if (!ds) return;
    if (ds.type === 'seek') {
      const rect = e.currentTarget.getBoundingClientRect();
      const rawBeat = Math.max(0, Math.min(project.total_beats, (e.clientX - rect.left) / pxPerBeat));
      const finalBeat = ds.hasDragged && !e.shiftKey ? rawBeat : snap(rawBeat);
      isScrubbingPlayheadRef.current = false;
      applyScrubBeat(finalBeat, true);
      setScrubBeatPreview(null);
      dragStateRef.current = null;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
      return;
    }
    if (ds.type === 'loop-start' || ds.type === 'loop-end' || ds.type === 'loop-paint') {
      dragStateRef.current = null;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
    }
  };

  // Group same-beat chord stems and fan them out side-by-side so stems never alpha-overlap into broken split bars
  const velocityRenderItems = useMemo(() => {
    const sorted = [...activeNotes].sort(
      (a, b) => a.start_beat - b.start_beat || a.pitch - b.pitch,
    );
    const clusters: NoteEvent[][] = [];
    for (const note of sorted) {
      const xPx = note.start_beat * pxPerBeat;
      const prevCluster = clusters[clusters.length - 1];
      if (prevCluster && Math.abs(xPx - prevCluster[0].start_beat * pxPerBeat) < 5) {
        prevCluster.push(note);
      } else {
        clusters.push([note]);
      }
    }

    const out: Array<{ note: NoteEvent; leftPx: number; widthPx: number }> = [];
    for (const cluster of clusters) {
      const k = cluster.length;
      if (k === 1) {
        out.push({
          note: cluster[0],
          leftPx: cluster[0].start_beat * pxPerBeat,
          widthPx: 6,
        });
      } else {
        const stemW = k >= 4 ? 3 : 4;
        const step = stemW + 1;
        const basePx = cluster[0].start_beat * pxPerBeat;
        for (let i = 0; i < k; i++) {
          out.push({
            note: cluster[i],
            leftPx: basePx + i * step,
            widthPx: stemW,
          });
        }
      }
    }
    return out;
  }, [activeNotes, pxPerBeat]);

  const selectedNotes = useMemo(
    () => activeNotes.filter((n) => effectiveSelectedIds.has(n.id)),
    [activeNotes, effectiveSelectedIds],
  );
  const hoveredNote = useMemo(
    () => (hoveredNoteId ? activeNotes.find((n) => n.id === hoveredNoteId) ?? null : null),
    [activeNotes, hoveredNoteId],
  );
  const hudNote = useMemo(() => {
    const id = activeHudNoteId ?? hoveredNoteId ?? velHoverId;
    return id ? activeNotes.find((n) => n.id === id) ?? null : null;
  }, [activeNotes, activeHudNoteId, hoveredNoteId, velHoverId]);

  const offscreenLive = useMemo(() => {
    let high: number | null = null;
    let low: number | null = null;
    for (const p of liveActiveNotes) {
      if (p > viewportPitchRange.max && (high === null || p > high)) high = p;
      if (p < viewportPitchRange.min && (low === null || p < low)) low = p;
    }
    return { high, low };
  }, [liveActiveNotes, viewportPitchRange]);

  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => syncVisiblePitchRange());
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncVisiblePitchRange]);

  const handleGridScroll = () => {
    const el = gridRef.current;
    if (!el) return;
    syncHorizontalScroll(el.scrollLeft);
    if (pitchScrollRef.current) pitchScrollRef.current.scrollTop = el.scrollTop;
    syncVisiblePitchRange();
  };

  // Native non-passive wheel listener so Ctrl+Wheel zooms around cursor without zooming WebView2,
  // and Shift+Wheel scrolls horizontally cleanly without simultaneously scrolling vertically
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) {
        e.preventDefault();
        const curPx = pxPerBeatRef.current;
        const nextPx = Math.max(32, Math.min(144, curPx + (e.deltaY < 0 ? 10 : -10)));
        if (nextPx !== curPx) {
          const rect = el.getBoundingClientRect();
          const relX = Math.max(0, Math.min(el.clientWidth, e.clientX - rect.left));
          pendingZoomScrollRef.current = {
            anchorBeat: (relX + el.scrollLeft) / curPx,
            relX,
          };
          setPxPerBeat(nextPx);
        }
      } else if (e.shiftKey && Math.abs(e.deltaY) > 0 && Math.abs(e.deltaX) === 0) {
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const forwardHorizontalWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = gridRef.current;
    if (!el) return;
    const delta = Math.abs(e.deltaX) > 0 ? e.deltaX : e.deltaY;
    if (delta !== 0) {
      el.scrollLeft += delta;
    }
  };

  // Zero-DOM CSS vertical grid background (bars, beats, snap subdivisions)
  const gridBgStyle = useMemo<React.CSSProperties>(() => {
    const barPx = bpb * pxPerBeat;
    const beatPx = pxPerBeat;
    const layers: string[] = [
      `repeating-linear-gradient(to right, rgba(255,255,255,0.14) 0 1px, transparent 1px ${barPx}px)`,
      `repeating-linear-gradient(to right, rgba(255,255,255,0.05) 0 1px, transparent 1px ${beatPx}px)`,
    ];
    if (snapBeats > 0 && snapBeats < 1) {
      const subPx = snapBeats * pxPerBeat;
      if (subPx >= 10) {
        layers.push(
          `repeating-linear-gradient(to right, rgba(255,255,255,0.022) 0 1px, transparent 1px ${subPx}px)`,
        );
      }
    }
    return {
      width: totalWidth,
      height: totalHeight,
      backgroundImage: layers.join(', '),
    };
  }, [bpb, pxPerBeat, snapBeats, totalWidth, totalHeight]);

  const beatTickElements = useMemo(
    () =>
      Array.from({ length: Math.ceil(project.total_beats) }, (_, b) => (
        <div
          key={b}
          className={`pr-beat-tick ${b % bpb === 0 ? 'bar' : ''}`}
          style={{ left: b * pxPerBeat, width: pxPerBeat }}
        >
          {b % bpb === 0 ? `${Math.floor(b / bpb) + 1}` : ''}
        </div>
      )),
    [project.total_beats, bpb, pxPerBeat],
  );

  const hoverBarLabel = hoverInfo
    ? `${midiToName(hoverInfo.pitch)} · ${hoverInfo.bar}.${hoverInfo.beatInBar}`
    : null;

  return (
    <div className="arranger-view">
      {/* Toolbar */}
      <div className="arranger-toolbar">
        <div className="tool-group">
          <button
            className="tool-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              onUndo();
            }}
            disabled={!canUndo}
            title="撤销 (Ctrl+Z)"
          >
            <Undo2 size={14} />
          </button>
          <button
            className="tool-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              onRedo();
            }}
            disabled={!canRedo}
            title="重做 (Ctrl+Y)"
          >
            <Redo2 size={14} />
          </button>
        </div>

        <div className="tool-group">
          <button
            className={`tool-btn ${tool === 'draw' ? 'active' : ''}`}
            onClick={(e) => {
              e.currentTarget.blur();
              setTool('draw');
            }}
            title="画笔：点按画音符，拖动移动/拉长，右键擦除，Shift+拖动框选，中键拖动平移乐谱"
          >
            <Pencil size={14} /> 画笔
          </button>
          <button
            className={`tool-btn ${tool === 'select' ? 'active' : ''}`}
            onClick={(e) => {
              e.currentTarget.blur();
              setTool('select');
            }}
            title="框选：拖动框选一批音符进行批量移动/缩放/复制"
          >
            <MousePointer2 size={14} /> 框选
          </button>
          <button
            className={`tool-btn ${tool === 'chord' ? 'active' : ''}`}
            onClick={(e) => {
              e.currentTarget.blur();
              setTool('chord');
            }}
            title="和弦印章：点击网格一键放下整组和弦或分解琶音"
          >
            <Sparkles size={14} /> 和弦印章
          </button>
          <button
            className={`tool-btn ${tool === 'erase' ? 'active' : ''}`}
            onClick={(e) => {
              e.currentTarget.blur();
              setTool('erase');
            }}
            title="橡皮擦：点击或按住鼠标扫过删除音符（任何模式下按住右键也可直接擦除）"
          >
            <Eraser size={14} /> 擦除
          </button>
        </div>

        {tool === 'chord' && (
          <div className="tool-group chord-stamp-bar">
            <select
              value={chordStampId}
              onChange={(e) => {
                setChordStampId(e.target.value);
                e.currentTarget.blur();
              }}
            >
              {CHORD_STAMPS.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.symbol})
                </option>
              ))}
            </select>
            <label className="chk-label">
              <input
                type="checkbox"
                checked={stampArpeggiate}
                onChange={(e) => {
                  setStampArpeggiate(e.target.checked);
                  e.currentTarget.blur();
                }}
              />
              <span>自动分解琶音</span>
            </label>
          </div>
        )}

        <div className="tool-group">
          <select
            value={bpb}
            onChange={(e) => {
              onUpdateProject((prev) => ({ ...prev, beats_per_bar: Number(e.target.value) }));
              e.currentTarget.blur();
            }}
            title="拍号"
          >
            <option value={4}>4/4 拍</option>
            <option value={3}>3/4 拍</option>
            <option value={6}>6/8 拍</option>
            <option value={5}>5/4 拍</option>
          </select>

          <select
            value={snapBeats}
            onChange={(e) => {
              setSnapBeats(Number(e.target.value));
              e.currentTarget.blur();
            }}
            title="网格吸附精度"
          >
            <option value={1}>1 拍</option>
            <option value={0.5}>1/2 拍</option>
            <option value={0.25}>1/4 拍</option>
            <option value={0}>自由</option>
          </select>

          <button
            className="tool-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              quantizeNotes();
            }}
            title="将选中或当前轨音符对齐到网格"
          >
            <AlignCenterHorizontal size={14} /> 量化
          </button>
          <button
            className="tool-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              humanizeTrackNotes();
            }}
            title="为选中或当前轨音符加入自然力度与微错拍起伏"
          >
            <Wand2 size={14} /> 人性化
          </button>
        </div>

        {effectiveSelectedIds.size > 0 && (
          <div className="tool-group selection-bar">
            <span className="sel-count">已选 {effectiveSelectedIds.size} 音</span>
            <button
              className="tool-btn"
              onClick={(e) => {
                e.currentTarget.blur();
                transposeSelected(1);
              }}
              title="升半音 (↑)"
            >
              <ArrowUp size={13} />
            </button>
            <button
              className="tool-btn"
              onClick={(e) => {
                e.currentTarget.blur();
                transposeSelected(-1);
              }}
              title="降半音 (↓)"
            >
              <ArrowDown size={13} />
            </button>
            <button
              className="tool-btn"
              onClick={(e) => {
                e.currentTarget.blur();
                duplicateSelected();
              }}
              title="向后复制一段 (Ctrl+D)"
            >
              <Copy size={13} /> 复制一段
            </button>
            <button
              className="tool-btn danger"
              onClick={(e) => {
                e.currentTarget.blur();
                deleteSelected();
              }}
              title="删除选中音符 (Delete)"
            >
              <Trash2 size={13} />
            </button>
            <button
              className="tool-btn confirm-btn"
              onClick={(e) => {
                e.currentTarget.blur();
                confirmSelection();
              }}
              title="确认当前选定并退出调节状态 (Enter)"
            >
              <Check size={13} /> 确定
            </button>
          </div>
        )}

        <div className="tool-group right">
          {scrubBeatPreview !== null ? (
            <span className="cursor-pill">定位 {formatBarBeat(scrubBeatPreview, bpb)}</span>
          ) : (
            hoverBarLabel && <span className="cursor-pill">{hoverBarLabel}</span>
          )}
          {(project.loop_enabled ||
            project.loop_start > 0 ||
            project.loop_end < project.total_beats) && (
            <div className="loop-pill-group">
              <span className="loop-pill-range" title="当前循环播放区间">
                循环 {Number(project.loop_start.toFixed(1))}~{Number(project.loop_end.toFixed(1))}拍
              </span>
              {(project.loop_start > 0 || project.loop_end < project.total_beats) && (
                <button
                  className="loop-pill-btn"
                  onClick={(e) => {
                    e.currentTarget.blur();
                    resetLoop(true);
                  }}
                  title="恢复循环范围为整首乐曲"
                >
                  全曲
                </button>
              )}
              <button
                className="loop-pill-btn danger"
                onClick={(e) => {
                  e.currentTarget.blur();
                  resetLoop(false);
                }}
                title="关闭并重置循环播放区间"
              >
                <RotateCcw size={11} /> 重置循环
              </button>
            </div>
          )}
          <label className="chk-label" title="播放时自动跟随翻页">
            <input
              type="checkbox"
              checked={autoFollow}
              onChange={(e) => {
                setAutoFollow(e.target.checked);
                e.currentTarget.blur();
              }}
            />
            <span>跟随</span>
          </label>
          <button
            className="tool-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              setPxPerBeat((p) => Math.max(32, p - 12));
            }}
            title="横向缩小 (Ctrl+滚轮)"
          >
            <ZoomOut size={14} />
          </button>
          <button
            className="tool-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              setPxPerBeat((p) => Math.min(144, p + 12));
            }}
            title="横向放大 (Ctrl+滚轮)"
          >
            <ZoomIn size={14} />
          </button>
          <button
            className="tool-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              onUpdateProject((prev) => ({
                ...prev,
                total_beats: prev.total_beats + bpb * 4,
              }));
            }}
            title="增加 4 小节"
          >
            <Plus size={14} /> +4小节
          </button>
          <button
            className="tool-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              onLoadDemo();
            }}
            title="将当前标签页替换为内置示例曲目"
          >
            <BookOpen size={14} /> 载入示例
          </button>
        </div>
      </div>

      {/* Note Inspector Strip */}
      <div className="pr-inspector-bar">
        {selectedNotes.length === 1 ? (
          (() => {
            const n = selectedNotes[0];
            const musical = describeMusicalDuration(n.duration_beats);
            const durSec = formatDurationSec(n.duration_beats, project.bpm);
            const endBeat = n.start_beat + n.duration_beats;
            return (
              <div className="insp-row">
                <span className="insp-tag">选中音符</span>
                <span className="insp-pill-pitch">
                  {midiToName(n.pitch)} <small>MIDI {n.pitch}</small>
                </span>
                <div className="insp-field">
                  <span>起始</span>
                  <NumericInput
                    key={`${n.id}-start`}
                    min={0}
                    step={snapBeats || 0.25}
                    value={n.start_beat}
                    onCommit={(v, isFirst) => patchNoteById(n.id, { start_beat: v }, isFirst)}
                    onEnterConfirm={confirmSelection}
                  />
                  <small className="insp-dim">拍 ({formatBarBeat(n.start_beat, bpb)})</small>
                </div>
                <div className="insp-field">
                  <span>长度</span>
                  <NumericInput
                    key={`${n.id}-dur`}
                    min={0.0625}
                    step={snapBeats || 0.25}
                    value={n.duration_beats}
                    onCommit={(v, isFirst) => patchNoteById(n.id, { duration_beats: v }, isFirst)}
                    onEnterConfirm={confirmSelection}
                  />
                  <small className="insp-strong">
                    拍 · {durSec}
                    {musical ? ` · ${musical}` : ''}
                  </small>
                </div>
                <div className="insp-quick-durs" title="快速设置音符长度（拍）">
                  {DURATION_QUICK_PRESETS.map((pr) => (
                    <button
                      key={pr.label}
                      className={`insp-dur-btn ${Math.abs(n.duration_beats - pr.beats) < 0.01 ? 'active' : ''}`}
                      onClick={(e) => {
                        e.currentTarget.blur();
                        patchNoteById(n.id, { duration_beats: pr.beats });
                      }}
                    >
                      {pr.label}
                    </button>
                  ))}
                </div>
                <span className="insp-dim">结束 {Number(endBeat.toFixed(2))}拍</span>
                <div className="insp-field">
                  <span>力度</span>
                  <NumericInput
                    key={`${n.id}-vel`}
                    min={1}
                    max={127}
                    integer
                    value={n.velocity}
                    onCommit={(v, isFirst) => patchNoteById(n.id, { velocity: v }, isFirst)}
                    onEnterConfirm={confirmSelection}
                  />
                </div>
                <button
                  className="insp-confirm-btn"
                  onClick={(e) => {
                    e.currentTarget.blur();
                    confirmSelection();
                  }}
                  title="确认调整并退出选中调节态 (Enter)"
                >
                  <Check size={11} /> 确定 (Enter)
                </button>
              </div>
            );
          })()
        ) : selectedNotes.length > 1 ? (
          (() => {
            const minP = Math.min(...selectedNotes.map((n) => n.pitch));
            const maxP = Math.max(...selectedNotes.map((n) => n.pitch));
            const minS = Math.min(...selectedNotes.map((n) => n.start_beat));
            const maxE = Math.max(...selectedNotes.map((n) => n.start_beat + n.duration_beats));
            const minV = Math.min(...selectedNotes.map((n) => n.velocity));
            const maxV = Math.max(...selectedNotes.map((n) => n.velocity));
            const span = maxE - minS;
            return (
              <div className="insp-row">
                <span className="insp-tag">多选 ({selectedNotes.length} 音)</span>
                <span className="insp-dim">
                  音域 <b>{midiToName(minP)} ~ {midiToName(maxP)}</b>
                </span>
                <span className="insp-dim">
                  起止 <b>{Number(minS.toFixed(2))} ~ {Number(maxE.toFixed(2))}拍</b>
                </span>
                <span className="insp-strong">
                  总跨度 {Number(span.toFixed(2))} 拍 ({formatDurationSec(span, project.bpm)})
                </span>
                <span className="insp-dim">
                  力度 {minV === maxV ? minV : `${minV}~${maxV}`}
                </span>
                <button
                  className="insp-confirm-btn"
                  onClick={(e) => {
                    e.currentTarget.blur();
                    confirmSelection();
                  }}
                  title="确认调整并退出选中调节态 (Enter)"
                >
                  <Check size={11} /> 确定 (Enter)
                </button>
              </div>
            );
          })()
        ) : hoveredNote ? (
          (() => {
            const musical = describeMusicalDuration(hoveredNote.duration_beats);
            return (
              <div className="insp-row">
                <span className="insp-tag preview">预览</span>
                <span className="insp-pill-pitch">
                  {midiToName(hoveredNote.pitch)} <small>MIDI {hoveredNote.pitch}</small>
                </span>
                <span className="insp-dim">
                  起始 <b>{formatBarBeat(hoveredNote.start_beat, bpb)}</b> ({Number(hoveredNote.start_beat.toFixed(2))}拍)
                </span>
                <span className="insp-strong">
                  长度 {Number(hoveredNote.duration_beats.toFixed(2))} 拍 ·{' '}
                  {formatDurationSec(hoveredNote.duration_beats, project.bpm)}
                  {musical ? ` (${musical})` : ''}
                </span>
                <span className="insp-dim">
                  力度 <b>{hoveredNote.velocity}</b>
                </span>
              </div>
            );
          })()
        ) : justConfirmed ? (
          <div className="insp-row">
            <span className="insp-confirmed-pill">
              <Check size={11} /> 已确定当前音符调整（如需再次编辑可点击音符）
            </span>
          </div>
        ) : (
          <div className="insp-row muted">
            <span>悬停或点击音符可查看参数；选中音符调节后按 Enter 确定退出调节态；键盘弹奏时左侧音高栏会同步点亮</span>
          </div>
        )}
      </div>

      {/* Main Piano Roll Body */}
      <div className="pr-container" ref={prContainerRef}>
        {/* Top Beat Ruler */}
        <div className="pr-ruler-row">
          <div className="pr-corner">音高</div>
          <div className="pr-ruler-scroll" ref={headerLaneRef} onWheel={forwardHorizontalWheel}>
            <div
              className="pr-ruler-track"
              style={{ width: totalWidth }}
              onPointerDown={handleRulerPointerDown}
              onPointerMove={handleRulerPointerMove}
              onPointerUp={handleRulerPointerUp}
              onPointerCancel={handleRulerPointerUp}
              title="点击或左右拖动平滑定位播放头（按住 Shift 吸附网格）· Alt+拖动设置循环区间"
            >
              {project.loop_enabled && project.loop_end > project.loop_start && (
                <div
                  className="pr-loop-region"
                  style={{
                    left: project.loop_start * pxPerBeat,
                    width: (project.loop_end - project.loop_start) * pxPerBeat,
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    resetLoop(false);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    resetLoop(false);
                  }}
                  title="左右拖拽调整循环边界 · 双击或右键取消并重置循环"
                >
                  {(project.loop_end - project.loop_start) * pxPerBeat >= 28 && (
                    <button
                      className="pr-loop-clear"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        e.currentTarget.blur();
                        resetLoop(false);
                      }}
                      title="取消并重置循环播放"
                    >
                      <X size={10} />
                    </button>
                  )}
                  <div
                    className="pr-loop-handle left"
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      dragStateRef.current = {
                        type: 'loop-start',
                        startX: e.clientX,
                        startY: e.clientY,
                        startGridX: 0,
                        startGridY: 0,
                        anchorPitch: 0,
                        origLoopStart: project.loop_start,
                        origLoopEnd: project.loop_end,
                      };
                      e.currentTarget.parentElement?.parentElement?.setPointerCapture(e.pointerId);
                    }}
                    title="拖动调整循环起点"
                  />
                  <div
                    className="pr-loop-handle right"
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      dragStateRef.current = {
                        type: 'loop-end',
                        startX: e.clientX,
                        startY: e.clientY,
                        startGridX: 0,
                        startGridY: 0,
                        anchorPitch: 0,
                        origLoopStart: project.loop_start,
                        origLoopEnd: project.loop_end,
                      };
                      e.currentTarget.parentElement?.parentElement?.setPointerCapture(e.pointerId);
                    }}
                    title="拖动调整循环终点"
                  />
                </div>
              )}
              {beatTickElements}
              <div className="playhead-head" ref={playheadHeadRef} />
            </div>
          </div>
        </div>

        {/* Center Pitch Sidebar + Scrollable Note Grid */}
        <div className="pr-main-split">
          <div className="pr-pitch-wrap">
            {offscreenLive.high !== null && (
              <button
                className="pr-pitch-jump top"
                onClick={() => scrollToPitch(offscreenLive.high!)}
                title="点击定位到上方正在按下的音高"
              >
                ↑ {midiToName(offscreenLive.high)}
              </button>
            )}
            <div
              className="pr-pitch-scroll"
              ref={pitchScrollRef}
              onWheel={(e) => {
                if (gridRef.current) {
                  gridRef.current.scrollTop += e.deltaY;
                }
              }}
            >
              <div className="pr-pitch-col" style={{ height: totalHeight }}>
                {pitchesDesc.map((p) => {
                  const black = isBlackKey(p);
                  const isC = p % 12 === 0;
                  const oct = Math.floor(p / 12) - 1;
                  const noteLetter = NOTE_STEP_NAMES[((p % 12) + 12) % 12];
                  const isHover = hoverInfo?.pitch === p;
                  const isLive = liveActiveNotes.has(p);
                  const isSounding = prevSoundingSetRef.current.has(p);
                  return (
                    <div
                      key={p}
                      ref={(el) => {
                        if (el) pitchCellRefs.current.set(p, el);
                        else pitchCellRefs.current.delete(p);
                      }}
                      className={`pr-pitch-cell ${black ? 'black' : 'white'} ${isC ? 'is-c' : ''} ${
                        isHover ? 'hovered' : ''
                      } ${isSounding ? 'active-pitch' : ''} ${isLive ? 'live-pitch' : ''}`}
                      style={{ height: ROW_HEIGHT }}
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        e.preventDefault();
                        if (auditionSidebarPitchRef.current !== null && auditionSidebarPitchRef.current !== p) {
                          onAuditionNoteOff(auditionSidebarPitchRef.current);
                        }
                        auditionSidebarPitchRef.current = p;
                        onAuditionNote(p, 84);
                      }}
                      onPointerEnter={(e) => {
                        if ((e.buttons & 1) === 0 || auditionSidebarPitchRef.current === null) return;
                        if (auditionSidebarPitchRef.current !== p) {
                          onAuditionNoteOff(auditionSidebarPitchRef.current);
                          auditionSidebarPitchRef.current = p;
                          onAuditionNote(p, 84);
                        }
                      }}
                      onPointerUp={releaseSidebarAudition}
                    >
                      <span
                        ref={(el) => {
                          if (el) pitchLabelRefs.current.set(p, el);
                          else pitchLabelRefs.current.delete(p);
                        }}
                      >
                        {isC || p === 69 || isSounding || isHover
                          ? midiToName(p)
                          : !black
                            ? `${noteLetter}${oct}`
                            : ''}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
            {offscreenLive.low !== null && (
              <button
                className="pr-pitch-jump bottom"
                onClick={() => scrollToPitch(offscreenLive.low!)}
                title="点击定位到下方正在按下的音高"
              >
                ↓ {midiToName(offscreenLive.low)}
              </button>
            )}
          </div>

          <div
            className={`pr-grid-scroll ${isPanning ? 'panning' : ''}`}
            ref={gridRef}
            onScroll={handleGridScroll}
            onMouseDown={(e) => {
              // Suppress Chromium/WebView2 native middle-click autoscroll icon so middle-drag pans smoothly
              if (e.button === 1) e.preventDefault();
            }}
            onPointerDown={handleGridPointerDown}
            onPointerMove={handleGridPointerMove}
            onPointerUp={handleGridPointerUp}
            onPointerCancel={handleGridPointerUp}
            onPointerLeave={() => {
              setHoverInfo(null);
              setHoveredNoteId(null);
            }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <div className="pr-grid-canvas" style={gridBgStyle}>
              {pitchesDesc.map((p, idx) => {
                const black = isBlackKey(p);
                const inScale = isPitchInScale(p, rootSemi, scaleId);
                const isHover = hoverInfo?.pitch === p;
                const isSounding = prevSoundingSetRef.current.has(p);
                return (
                  <div
                    key={p}
                    ref={(el) => {
                      if (el) rowElRefs.current.set(p, el);
                      else rowElRefs.current.delete(p);
                    }}
                    className={`pr-row ${black ? 'black-row' : 'white-row'} ${
                      inScale ? 'in-scale-row' : ''
                    } ${p % 12 === 0 ? 'c-border' : ''} ${isHover ? 'hover-row' : ''} ${
                      isSounding ? 'active-row' : ''
                    }`}
                    style={{ top: idx * ROW_HEIGHT, height: ROW_HEIGHT }}
                  />
                );
              })}

              {ghostNotes.map((n) => {
                const row = MAX_PITCH - n.pitch;
                if (row < 0 || row >= pitchesDesc.length) return null;
                const gColor = project.tracks[n.track_idx]?.color ?? '#64748b';
                return (
                  <div
                    key={n.id}
                    className="pr-note ghost"
                    style={{
                      left: n.start_beat * pxPerBeat,
                      top: row * ROW_HEIGHT + 2,
                      width: Math.max(8, n.duration_beats * pxPerBeat),
                      height: ROW_HEIGHT - 4,
                      backgroundColor: gColor,
                    }}
                  />
                );
              })}

              {activeNotes.map((n) => {
                const row = MAX_PITCH - n.pitch;
                if (row < 0 || row >= pitchesDesc.length) return null;
                const alpha = 0.54 + (n.velocity / 127) * 0.46;
                const noteW = Math.max(10, n.duration_beats * pxPerBeat);
                const resizeW = Math.min(6, Math.max(3, Math.floor(noteW * 0.3)));
                return (
                  <div
                    key={n.id}
                    className={`pr-note ${effectiveSelectedIds.has(n.id) ? 'selected' : ''} ${
                      hoveredNoteId === n.id || velHoverId === n.id ? 'hovered' : ''
                    }`}
                    style={{
                      left: n.start_beat * pxPerBeat,
                      top: row * ROW_HEIGHT + 1,
                      width: noteW,
                      height: ROW_HEIGHT - 2,
                      backgroundColor: trackColor,
                      opacity: alpha,
                    }}
                    onPointerEnter={() => setHoveredNoteId(n.id)}
                    onPointerLeave={() =>
                      setHoveredNoteId((prev) => (prev === n.id ? null : prev))
                    }
                    onPointerDown={(e) => handleNotePointerDown(n, 'move', e)}
                  >
                    <span className="pr-note-label">{midiToName(n.pitch)}</span>
                    {noteW >= 54 && (
                      <span className="pr-note-dur">{formatShortBeats(n.duration_beats)}</span>
                    )}
                    <div
                      className="pr-note-resize"
                      style={{ width: resizeW }}
                      onPointerDown={(e) => handleNotePointerDown(n, 'resize', e)}
                    />
                  </div>
                );
              })}

              {hudNote && (() => {
                const row = MAX_PITCH - hudNote.pitch;
                if (row < 0 || row >= pitchesDesc.length) return null;
                const placeBelow = row < 2;
                const musical = describeMusicalDuration(hudNote.duration_beats);
                return (
                  <div
                    className="pr-note-hud"
                    style={{
                      left: Math.max(
                        4,
                        Math.min(Math.max(4, totalWidth - 220), hudNote.start_beat * pxPerBeat),
                      ),
                      top: placeBelow ? (row + 1) * ROW_HEIGHT + 4 : row * ROW_HEIGHT - 26,
                    }}
                  >
                    <b>{midiToName(hudNote.pitch)}</b>
                    <span>{formatBarBeat(hudNote.start_beat, bpb)}</span>
                    <span className="hud-dur">
                      长 {Number(hudNote.duration_beats.toFixed(2))}拍 (
                      {formatDurationSec(hudNote.duration_beats, project.bpm)}
                      {musical ? `·${musical}` : ''})
                    </span>
                    <span>力度 {hudNote.velocity}</span>
                  </div>
                );
              })()}

              {marqueeBox && (
                <div
                  className="pr-marquee"
                  style={{
                    left: marqueeBox.x,
                    top: marqueeBox.y,
                    width: marqueeBox.w,
                    height: marqueeBox.h,
                  }}
                />
              )}

              <div className="playhead-line" ref={playheadGridRef} />
            </div>
          </div>
        </div>

        {/* Bottom Velocity & Sustain Pedal Lanes */}
        <div className="pr-bottom-lanes">
          <div className="pr-lane-row">
            <div className="pr-lane-label">
              <span>力度 (拖画)</span>
              {velDragReadout ? (
                <span className="vel-badge">{velDragReadout}</span>
              ) : (
                <span className="vel-scale-hint">1~127</span>
              )}
            </div>
            <div
              className="pr-lane-scroll"
              ref={velRef}
              onWheel={forwardHorizontalWheel}
              onContextMenu={(e) => e.preventDefault()}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                pendingHistoryRef.current = true;
                dragStateRef.current = {
                  type: 'velocity',
                  startX: e.clientX,
                  startY: e.clientY,
                  startGridX: 0,
                  startGridY: 0,
                  anchorPitch: 0,
                  velTargetIds: null,
                };
                paintVelocityAt(e.clientX, e.clientY, null);
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                if (dragStateRef.current?.type === 'velocity') {
                  if ((e.buttons & 1) === 0) {
                    dragStateRef.current = null;
                    pendingHistoryRef.current = false;
                    setVelDragReadout(null);
                    return;
                  }
                  paintVelocityAt(e.clientX, e.clientY);
                }
              }}
              onPointerUp={(e) => {
                dragStateRef.current = null;
                pendingHistoryRef.current = false;
                setVelDragReadout(null);
                try {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                } catch {
                  // ignore
                }
              }}
              onPointerCancel={(e) => {
                dragStateRef.current = null;
                pendingHistoryRef.current = false;
                setVelDragReadout(null);
                try {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                } catch {
                  // ignore
                }
              }}
            >
              <div className="pr-lane-canvas vel-canvas" style={{ width: totalWidth }}>
                <div className="vel-guide-line" style={{ bottom: '50%' }} />
                <div className="vel-guide-line" style={{ bottom: '25%' }} />
                {velocityRenderItems.map(({ note: n, leftPx, widthPx }) => {
                  const isSel = effectiveSelectedIds.has(n.id);
                  const isHov = velHoverId === n.id || hoveredNoteId === n.id;
                  const dimmed = effectiveSelectedIds.size > 0 && !isSel;
                  return (
                    <div
                      key={n.id}
                      className={`vel-stem ${isSel ? 'selected' : ''} ${isHov ? 'hovered' : ''} ${
                        dimmed ? 'dimmed' : ''
                      }`}
                      style={{
                        left: leftPx,
                        width: widthPx,
                        height: `${Math.max(4, (n.velocity / 127) * 100)}%`,
                        backgroundColor: trackColor,
                      }}
                      onPointerEnter={() => {
                        setVelHoverId(n.id);
                        setHoveredNoteId(n.id);
                      }}
                      onPointerLeave={() => {
                        setVelHoverId((prev) => (prev === n.id ? null : prev));
                        setHoveredNoteId((prev) => (prev === n.id ? null : prev));
                      }}
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        e.stopPropagation();
                        pendingHistoryRef.current = true;
                        const targets =
                          effectiveSelectedIds.size > 0 && effectiveSelectedIds.has(n.id)
                            ? new Set(effectiveSelectedIds)
                            : new Set([n.id]);
                        dragStateRef.current = {
                          type: 'velocity',
                          startX: e.clientX,
                          startY: e.clientY,
                          startGridX: 0,
                          startGridY: 0,
                          anchorPitch: 0,
                          velTargetIds: targets,
                        };
                        paintVelocityAt(e.clientX, e.clientY, targets);
                        velRef.current?.setPointerCapture(e.pointerId);
                      }}
                      title={`${midiToName(n.pitch)} · 力度 ${n.velocity} (上下拖动单独微调)`}
                    >
                      <span className="vel-cap" />
                    </div>
                  );
                })}
                <div className="playhead-line" ref={playheadVelRef} />
              </div>
            </div>
          </div>

          <div className="pr-lane-row pedal-lane-row">
            <div className="pr-lane-label">延音踏板</div>
            <div
              className="pr-lane-scroll"
              ref={pedalRef}
              onWheel={forwardHorizontalWheel}
              onPointerDown={handlePedalPointerDown}
              onPointerMove={handlePedalPointerMove}
              onPointerUp={(e) => {
                dragStateRef.current = null;
                pendingHistoryRef.current = false;
                try {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                } catch {
                  // ignore
                }
              }}
              onPointerCancel={(e) => {
                dragStateRef.current = null;
                pendingHistoryRef.current = false;
                try {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                } catch {
                  // ignore
                }
              }}
              onContextMenu={(e) => e.preventDefault()}
            >
              <div className="pr-lane-canvas pedal-canvas" style={{ width: totalWidth }}>
                {activePedals.map((p) => (
                  <div
                    key={p.id}
                    className="pedal-block"
                    style={{
                      left: p.start_beat * pxPerBeat,
                      width: Math.max(14, p.duration_beats * pxPerBeat),
                    }}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      pendingHistoryRef.current = true;
                      dragStateRef.current = {
                        type: 'pedal-move',
                        pedalId: p.id,
                        startX: e.clientX,
                        startY: e.clientY,
                        startGridX: 0,
                        startGridY: 0,
                        anchorPitch: 0,
                        origPedalBeat: p.start_beat,
                        origPedalDur: p.duration_beats,
                      };
                      pedalRef.current?.setPointerCapture(e.pointerId);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onCommitHistorySnapshot();
                      onUpdateProject(
                        (prev) => ({
                          ...prev,
                          pedals: prev.pedals.filter((x) => x.id !== p.id),
                        }),
                        false,
                      );
                    }}
                    title="拖动移动踏板区间 · 右缘拖动改长度 · 右键删除"
                  >
                    <span>Sustain</span>
                    <div
                      className="pedal-resize"
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        e.stopPropagation();
                        pendingHistoryRef.current = true;
                        dragStateRef.current = {
                          type: 'pedal-resize',
                          pedalId: p.id,
                          startX: e.clientX,
                          startY: e.clientY,
                          startGridX: 0,
                          startGridY: 0,
                          anchorPitch: 0,
                          origPedalBeat: p.start_beat,
                          origPedalDur: p.duration_beats,
                        };
                        pedalRef.current?.setPointerCapture(e.pointerId);
                      }}
                    />
                  </div>
                ))}
                <div className="playhead-line" ref={playheadPedalRef} />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
