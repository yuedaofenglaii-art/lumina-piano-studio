import type { NoteEvent, PedalEvent, ProjectData, ScaleId } from './types';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const BLACK_SEMIS = new Set([1, 3, 6, 8, 10]);

export function midiToName(midi: number): string {
  const oct = Math.floor(midi / 12) - 1;
  const semi = ((midi % 12) + 12) % 12;
  return `${NOTE_NAMES[semi]}${oct}`;
}

export function detectChordName(pitches: number[]): string | null {
  if (pitches.length < 2) return null;
  const sorted = [...new Set(pitches)].sort((a, b) => a - b);
  const pcs = [...new Set(sorted.map((p) => ((p % 12) + 12) % 12))];
  if (pcs.length < 2) return null;

  const bassPc = ((sorted[0] % 12) + 12) % 12;
  const patterns: Array<{ intervals: number[]; suffix: string }> = [
    { intervals: [0, 4, 7], suffix: '' },
    { intervals: [0, 3, 7], suffix: 'm' },
    { intervals: [0, 4, 7, 11], suffix: 'maj7' },
    { intervals: [0, 3, 7, 10], suffix: 'm7' },
    { intervals: [0, 4, 7, 10], suffix: '7' },
    { intervals: [0, 2, 7], suffix: 'sus2' },
    { intervals: [0, 5, 7], suffix: 'sus4' },
    { intervals: [0, 4, 7, 2], suffix: 'add9' },
    { intervals: [0, 3, 7, 2], suffix: 'm(add9)' },
    { intervals: [0, 4, 7, 9], suffix: '6' },
    { intervals: [0, 3, 7, 9], suffix: 'm6' },
    { intervals: [0, 3, 6], suffix: 'dim' },
    { intervals: [0, 4, 8], suffix: 'aug' },
    { intervals: [0, 7], suffix: '5' },
  ];

  // Prefer root == bass note first, then inversions
  const candidates = [bassPc, ...pcs.filter((p) => p !== bassPc)];
  for (const root of candidates) {
    const relSet = new Set(pcs.map((p) => (p - root + 12) % 12));
    for (const pat of patterns) {
      if (
        pat.intervals.length === relSet.size &&
        pat.intervals.every((iv) => relSet.has(iv))
      ) {
        const rootName = NOTE_NAMES[root];
        return root === bassPc
          ? `${rootName}${pat.suffix}`
          : `${rootName}${pat.suffix}/${NOTE_NAMES[bassPc]}`;
      }
    }
  }
  return null;
}

export function isBlackKey(midi: number): boolean {
  return BLACK_SEMIS.has(((midi % 12) + 12) % 12);
}

export const SCALES: Record<ScaleId, { label: string; intervals: number[] }> = {
  major: { label: '自然大调 (Major)', intervals: [0, 2, 4, 5, 7, 9, 11] },
  minor: { label: '自然小调 (Minor)', intervals: [0, 2, 3, 5, 7, 8, 10] },
  pentatonic_major: { label: '五声音阶 (国风/流行)', intervals: [0, 2, 4, 7, 9, 12, 14] },
  dorian: { label: 'Dorian 爵士小调', intervals: [0, 2, 3, 5, 7, 9, 10] },
};

export const ROOT_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

export function isPitchInScale(midi: number, rootSemi: number, scaleId: ScaleId): boolean {
  const rel = (((midi - rootSemi) % 12) + 12) % 12;
  return SCALES[scaleId].intervals.some((iv) => iv % 12 === rel);
}

/**
 * Build 21-key scale keyboard mapping:
 * Bottom row: Z X C V B N M -> Low octave degrees 1..7
 * Middle row: A S D F G H J -> Mid octave degrees 1..7
 * Top row:    Q W E R T Y U -> High octave degrees 1..7
 */
export function buildScale21Map(
  rootSemi: number,
  octaveOffset: number,
  scaleId: ScaleId,
): Record<string, { pitch: number; label: string }> {
  const intervals = SCALES[scaleId].intervals;
  const baseMidi = 48 + rootSemi + octaveOffset * 12; // C3 = 48
  const rows = [
    ['KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM'],
    ['KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ'],
    ['KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU'],
  ];
  const keyText = [
    ['Z', 'X', 'C', 'V', 'B', 'N', 'M'],
    ['A', 'S', 'D', 'F', 'G', 'H', 'J'],
    ['Q', 'W', 'E', 'R', 'T', 'Y', 'U'],
  ];

  const map: Record<string, { pitch: number; label: string }> = {};
  rows.forEach((row, rIdx) => {
    row.forEach((code, deg) => {
      const pitch = Math.min(108, Math.max(21, baseMidi + rIdx * 12 + intervals[deg]));
      map[code] = { pitch, label: `${keyText[rIdx][deg]}·${deg + 1}` };
    });
  });
  return map;
}

/**
 * Standard Pro Dual-Row Chromatic Piano layout (similar to FL Studio / Ableton):
 * Lower: Z S X D C V G B H N J M (C..B)
 * Upper: Q 2 W 3 E R 5 T 6 Y 7 U I 9 O 0 P (C..E)
 */
export function buildChromaticMap(
  octaveOffset: number,
): Record<string, { pitch: number; label: string }> {
  const base = 48 + octaveOffset * 12;
  const entries: Array<[string, number, string]> = [
    ['KeyZ', 0, 'Z'],
    ['KeyS', 1, 'S'],
    ['KeyX', 2, 'X'],
    ['KeyD', 3, 'D'],
    ['KeyC', 4, 'C'],
    ['KeyV', 5, 'V'],
    ['KeyG', 6, 'G'],
    ['KeyB', 7, 'B'],
    ['KeyH', 8, 'H'],
    ['KeyN', 9, 'N'],
    ['KeyJ', 10, 'J'],
    ['KeyM', 11, 'M'],
    ['KeyQ', 12, 'Q'],
    ['Digit2', 13, '2'],
    ['KeyW', 14, 'W'],
    ['Digit3', 15, '3'],
    ['KeyE', 16, 'E'],
    ['KeyR', 17, 'R'],
    ['Digit5', 18, '5'],
    ['KeyT', 19, 'T'],
    ['Digit6', 20, '6'],
    ['KeyY', 21, 'Y'],
    ['Digit7', 22, '7'],
    ['KeyU', 23, 'U'],
    ['KeyI', 24, 'I'],
    ['Digit9', 25, '9'],
    ['KeyO', 26, 'O'],
    ['Digit0', 27, '0'],
    ['KeyP', 28, 'P'],
  ];

  const map: Record<string, { pitch: number; label: string }> = {};
  for (const [code, semi, label] of entries) {
    const pitch = Math.min(108, Math.max(21, base + semi));
    map[code] = { pitch, label };
  }
  return map;
}

export interface ChordPreset {
  id: string;
  name: string;
  symbol: string;
  intervals: number[];
}

export const CHORD_STAMPS: ChordPreset[] = [
  { id: 'maj', name: '大三和弦', symbol: 'Maj', intervals: [0, 4, 7] },
  { id: 'min', name: '小三和弦', symbol: 'm', intervals: [0, 3, 7] },
  { id: 'maj7', name: '大七和弦', symbol: 'Maj7', intervals: [0, 4, 7, 11] },
  { id: 'min7', name: '小七和弦', symbol: 'm7', intervals: [0, 3, 7, 10] },
  { id: 'dom7', name: '属七和弦', symbol: '7', intervals: [0, 4, 7, 10] },
  { id: 'sus2', name: '挂二和弦', symbol: 'sus2', intervals: [0, 2, 7] },
  { id: 'add9', name: '加九和弦', symbol: 'add9', intervals: [0, 4, 7, 14] },
];

export interface QuickChordPad {
  label: string;
  chordName: string;
  degree: string;
  pitches: number[];
}

function rootLabel(semi: number): string {
  return ROOT_NAMES[((semi % 12) + 12) % 12];
}

export function getDiatonicChordPads(rootSemi: number, scaleId: ScaleId): QuickChordPad[] {
  const base = 48 + rootSemi; // Bass C3 region
  if (scaleId === 'dorian') {
    return [
      {
        label: 'i (主)',
        chordName: `${rootLabel(rootSemi)}m`,
        degree: '1',
        pitches: [base, base + 7, base + 12, base + 15, base + 19],
      },
      {
        label: 'IV (Dorian大下属)',
        chordName: `${rootLabel(rootSemi + 5)}`,
        degree: '4',
        pitches: [base + 5, base + 12, base + 17, base + 21, base + 24],
      },
      {
        label: 'III (三级)',
        chordName: `${rootLabel(rootSemi + 3)}`,
        degree: '3',
        pitches: [base + 3, base + 10, base + 15, base + 19, base + 22],
      },
      {
        label: 'VII (七级)',
        chordName: `${rootLabel(rootSemi + 10)}`,
        degree: '7',
        pitches: [base - 2, base + 5, base + 10, base + 14, base + 17],
      },
      {
        label: 'ii7 (二级)',
        chordName: `${rootLabel(rootSemi + 2)}m7`,
        degree: '2',
        pitches: [base + 2, base + 9, base + 14, base + 17, base + 21],
      },
      {
        label: 'v7 (五级)',
        chordName: `${rootLabel(rootSemi + 7)}m7`,
        degree: '5',
        pitches: [base + 7, base + 14, base + 19, base + 22, base + 26],
      },
    ];
  }
  if (scaleId === 'minor') {
    return [
      {
        label: 'i (主)',
        chordName: `${rootLabel(rootSemi)}m`,
        degree: '1',
        pitches: [base, base + 7, base + 12, base + 15, base + 19],
      },
      {
        label: 'VI (六级)',
        chordName: `${rootLabel(rootSemi + 8)}`,
        degree: '6',
        pitches: [base - 4, base + 3, base + 8, base + 12, base + 15],
      },
      {
        label: 'III (三级)',
        chordName: `${rootLabel(rootSemi + 3)}`,
        degree: '3',
        pitches: [base + 3, base + 10, base + 15, base + 19, base + 22],
      },
      {
        label: 'VII (七级)',
        chordName: `${rootLabel(rootSemi + 10)}`,
        degree: '7',
        pitches: [base - 2, base + 5, base + 10, base + 14, base + 17],
      },
      {
        label: 'iv (下属)',
        chordName: `${rootLabel(rootSemi + 5)}m`,
        degree: '4',
        pitches: [base + 5, base + 12, base + 17, base + 20, base + 24],
      },
      {
        label: 'v (五级)',
        chordName: `${rootLabel(rootSemi + 7)}m`,
        degree: '5',
        pitches: [base + 7, base + 14, base + 19, base + 22, base + 26],
      },
    ];
  }
  return [
    {
      label: 'I (主)',
      chordName: `${rootLabel(rootSemi)}`,
      degree: '1',
      pitches: [base, base + 7, base + 12, base + 16, base + 19],
    },
    {
      label: 'V (属)',
      chordName: `${rootLabel(rootSemi + 7)}`,
      degree: '5',
      pitches: [base - 5, base + 2, base + 7, base + 11, base + 14],
    },
    {
      label: 'vi (六级)',
      chordName: `${rootLabel(rootSemi + 9)}m`,
      degree: '6',
      pitches: [base - 3, base + 4, base + 9, base + 12, base + 16],
    },
    {
      label: 'iii (三级)',
      chordName: `${rootLabel(rootSemi + 4)}m`,
      degree: '3',
      pitches: [base + 4, base + 11, base + 16, base + 19, base + 23],
    },
    {
      label: 'IV (下属)',
      chordName: `${rootLabel(rootSemi + 5)}`,
      degree: '4',
      pitches: [base + 5, base + 12, base + 17, base + 21, base + 24],
    },
    {
      label: 'ii7 (二级)',
      chordName: `${rootLabel(rootSemi + 2)}m7`,
      degree: '2',
      pitches: [base + 2, base + 9, base + 14, base + 17, base + 21],
    },
  ];
}

/**
 * Built-in lyrical demo etude showcasing Salamander 8-velocity piano + sustain pedal + Strings pad.
 */
export function createLyricalDemoProject(): ProjectData {
  const notes: NoteEvent[] = [];
  const pedals: PedalEvent[] = [];
  let nid = 1;
  const add = (
    track_idx: number,
    pitch: number,
    start_beat: number,
    duration_beats: number,
    velocity: number,
  ) => {
    notes.push({
      id: `demo-n-${nid++}`,
      track_idx,
      pitch,
      start_beat,
      duration_beats,
      velocity,
    });
  };

  // Progression: Fmaj7 -> G6 -> Em7 -> Am9 (beats 0..16), repeated with richer upper melody (16..32)
  const bars: Array<{ bass: number[]; arp: number[]; pad: number[] }> = [
    { bass: [41, 53], arp: [60, 64, 69, 72, 69, 64], pad: [53, 60, 64, 69] }, // Fmaj7
    { bass: [43, 55], arp: [59, 62, 67, 71, 67, 62], pad: [55, 59, 64, 67] }, // G6
    { bass: [40, 52], arp: [59, 62, 67, 71, 67, 62], pad: [52, 59, 62, 67] }, // Em7
    { bass: [45, 57], arp: [60, 64, 67, 72, 67, 64], pad: [57, 60, 64, 71] }, // Am9
  ];

  const melody1: Array<[number, number, number, number]> = [
    [76, 0.5, 1.5, 76],
    [79, 2.0, 1.5, 82],
    [76, 3.5, 0.5, 68],
    [74, 4.0, 2.5, 80],
    [72, 7.0, 1.0, 72],
    [74, 8.0, 1.5, 78],
    [76, 9.5, 1.5, 84],
    [79, 11.0, 1.0, 86],
    [76, 12.0, 3.5, 74],
  ];

  const melody2: Array<[number, number, number, number]> = [
    [81, 16.0, 1.5, 88],
    [79, 17.5, 1.0, 82],
    [76, 18.5, 1.5, 78],
    [74, 20.0, 2.0, 84],
    [79, 22.0, 1.5, 88],
    [76, 24.0, 1.5, 84],
    [74, 25.5, 1.0, 76],
    [72, 26.5, 1.5, 74],
    [72, 28.0, 3.75, 70],
  ];

  for (let rep = 0; rep < 2; rep++) {
    bars.forEach((bar, bIdx) => {
      const baseBeat = rep * 16 + bIdx * 4;
      add(0, bar.bass[0], baseBeat, 3.8, 72 + rep * 6);
      add(0, bar.bass[1], baseBeat + 0.5, 3.3, 62 + rep * 5);

      bar.arp.forEach((p, i) => {
        const vel = 54 + Math.round(Math.sin((i / 5) * Math.PI) * 16) + rep * 4;
        add(0, p, baseBeat + 1.0 + i * 0.5, 0.85, vel);
      });

      pedals.push({
        id: `demo-p-${rep}-${bIdx}`,
        track_idx: 0,
        start_beat: baseBeat + 0.05,
        duration_beats: 3.75,
      });

      // Warm strings pad on Track 1
      bar.pad.forEach((p) => {
        add(1, p, baseBeat, 3.9, 56 + rep * 8);
      });
    });
  }

  for (const [p, s, d, v] of [...melody1, ...melody2]) {
    add(0, p, s, d, v);
  }

  return {
    title: '星空下的练习曲 (内置示例)',
    bpm: 76,
    beats_per_bar: 4,
    total_beats: 32,
    loop_enabled: true,
    loop_start: 0,
    loop_end: 32,
    metronome_enabled: false,
    tracks: [
      {
        id: 'track-0',
        name: 'Yamaha C5 三角钢琴',
        instrument: { kind: 'sfz', bank_id: 'builtin-salamander', felt: 0.0 },
        volume: 1.0,
        pan: 0.0,
        mute: false,
        solo: false,
        color: '#e8b452',
      },
      {
        id: 'track-1',
        name: '温暖弦乐铺底',
        instrument: {
          kind: 'sf2',
          bank_id: 'builtin-generaluser',
          bank: 0,
          program: 48,
          preset_name: 'Strings',
        },
        volume: 0.52,
        pan: 0.0,
        mute: false,
        solo: false,
        color: '#5bb5f0',
      },
    ],
    notes,
    pedals,
  };
}

export function createEmptyDraftProject(index: number): ProjectData {
  return {
    title: `临时草稿 ${index}`,
    bpm: 88,
    beats_per_bar: 4,
    total_beats: 32,
    loop_enabled: false,
    loop_start: 0,
    loop_end: 16,
    metronome_enabled: false,
    tracks: [
      {
        id: 'track-0',
        name: 'Yamaha C5 三角钢琴',
        instrument: { kind: 'sfz', bank_id: 'builtin-salamander', felt: 0.0 },
        volume: 1.0,
        pan: 0.0,
        mute: false,
        solo: false,
        color: '#e8b452',
      },
      {
        id: 'track-1',
        name: '温暖弦乐铺底',
        instrument: {
          kind: 'sf2',
          bank_id: 'builtin-generaluser',
          bank: 0,
          program: 48,
          preset_name: 'Strings',
        },
        volume: 0.55,
        pan: 0.0,
        mute: false,
        solo: false,
        color: '#5bb5f0',
      },
    ],
    notes: [],
    pedals: [],
  };
}
