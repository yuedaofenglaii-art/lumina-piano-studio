import React, { useEffect, useRef, useState } from 'react';
import {
  Keyboard,
  Sparkles,
  Wand2,
  ArrowRightCircle,
  ChevronUp,
  ChevronDown,
  Cable,
} from 'lucide-react';
import { getDiatonicChordPads, midiToName, ROOT_NAMES, SCALES } from '../musicTheory';
import type { KeyboardLayoutMode, ScaleId } from '../types';

interface PlayViewProps {
  layoutMode: KeyboardLayoutMode;
  onLayoutModeChange: (m: KeyboardLayoutMode) => void;
  rootSemi: number;
  onRootChange: (r: number) => void;
  scaleId: ScaleId;
  onScaleChange: (s: ScaleId) => void;
  octaveOffset: number;
  onOctaveChange: (o: number) => void;
  baseVelocity: number;
  onVelocityChange: (v: number) => void;
  humanize: boolean;
  onHumanizeChange: (h: boolean) => void;
  highlightScale: boolean;
  onHighlightScaleChange: (h: boolean) => void;
  activeNotes: Set<number>;
  onTriggerChordOn: (pitches: number[], arp: boolean) => void;
  onTriggerChordOff: (pitches: number[]) => void;
  isRecording: boolean;
  recordedCount: number;
  onGoToArranger: () => void;
  midiSupported?: boolean;
  midiConnected?: boolean;
  midiDeviceNames?: string[];
  onConnectMidi?: () => void;
}

export const PlayView: React.FC<PlayViewProps> = React.memo(
  ({
    layoutMode,
    onLayoutModeChange,
    rootSemi,
    onRootChange,
    scaleId,
    onScaleChange,
    octaveOffset,
    onOctaveChange,
    baseVelocity,
    onVelocityChange,
    humanize,
    onHumanizeChange,
    highlightScale,
    onHighlightScaleChange,
    activeNotes,
    onTriggerChordOn,
    onTriggerChordOff,
    isRecording,
    recordedCount,
    onGoToArranger,
    midiSupported = false,
    midiConnected = false,
    midiDeviceNames = [],
    onConnectMidi,
  }) => {
    const [arpMode, setArpMode] = useState(true);
    const [activePadIdx, setActivePadIdx] = useState<number | null>(null);
    const activePadPitchesRef = useRef<number[]>([]);
    const activePadIdxRef = useRef<number | null>(null);
    const onTriggerChordOffRef = useRef(onTriggerChordOff);
    useEffect(() => {
      onTriggerChordOffRef.current = onTriggerChordOff;
    }, [onTriggerChordOff]);

    useEffect(() => {
      const releasePad = () => {
        if (activePadIdxRef.current !== null) {
          activePadIdxRef.current = null;
          setActivePadIdx(null);
          onTriggerChordOffRef.current(activePadPitchesRef.current);
          activePadPitchesRef.current = [];
        }
      };
      window.addEventListener('pointerup', releasePad);
      window.addEventListener('pointercancel', releasePad);
      window.addEventListener('blur', releasePad);
      window.addEventListener('contextmenu', releasePad);
      return () => {
        window.removeEventListener('pointerup', releasePad);
        window.removeEventListener('pointercancel', releasePad);
        window.removeEventListener('blur', releasePad);
        window.removeEventListener('contextmenu', releasePad);
      };
    }, []);

    const chordPads = getDiatonicChordPads(rootSemi, scaleId);
    const activeNames = Array.from(activeNotes)
      .sort((a, b) => a - b)
      .map(midiToName);

    return (
      <div className="play-view">
        {/* Top Play Controls */}
        <div className="play-cards-grid">
          <div className="studio-card">
            <div className="card-header-between">
              <div className="card-title">
                <Keyboard size={15} />
                <span>电脑键盘 & 外接 MIDI 弹奏设置</span>
              </div>
              {midiSupported && onConnectMidi && (
                <button
                  className={`mini-btn ${midiConnected ? 'midi-ready' : ''}`}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    onConnectMidi();
                  }}
                  title={
                    midiDeviceNames.length > 0
                      ? `已连接 MIDI 设备: ${midiDeviceNames.join(', ')}`
                      : '点击扫描并连接 USB / 蓝牙 MIDI 键盘'
                  }
                >
                  <Cable size={12} />
                  <span>
                    {midiConnected
                      ? midiDeviceNames.length > 0
                        ? `MIDI: ${midiDeviceNames[0]}`
                        : 'MIDI 就绪 (待接入)'
                      : '连接 MIDI 键盘'}
                  </span>
                </button>
              )}
            </div>

            <div className="control-row">
              <span className="ctrl-label">键位模式</span>
              <div className="seg-group">
                <button
                  className={`seg-btn ${layoutMode === 'scale21' ? 'active' : ''}`}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    onLayoutModeChange('scale21');
                  }}
                >
                  简谱 21 键 (不跑调)
                </button>
                <button
                  className={`seg-btn ${layoutMode === 'chromatic' ? 'active' : ''}`}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    onLayoutModeChange('chromatic');
                  }}
                >
                  双排专业钢琴
                </button>
              </div>
            </div>

            <div className="control-row">
              <span className="ctrl-label">调式与主音</span>
              <div className="inline-selects">
                <select
                  value={rootSemi}
                  onChange={(e) => {
                    onRootChange(Number(e.target.value));
                    e.currentTarget.blur();
                  }}
                >
                  {ROOT_NAMES.map((name, idx) => (
                    <option key={name} value={idx}>
                      {name} 调
                    </option>
                  ))}
                </select>
                <select
                  value={scaleId}
                  onChange={(e) => {
                    onScaleChange(e.target.value as ScaleId);
                    e.currentTarget.blur();
                  }}
                >
                  {Object.entries(SCALES).map(([id, info]) => (
                    <option key={id} value={id}>
                      {info.label}
                    </option>
                  ))}
                </select>
                <label className="chk-label">
                  <input
                    type="checkbox"
                    checked={highlightScale}
                    onChange={(e) => {
                      onHighlightScaleChange(e.target.checked);
                      e.currentTarget.blur();
                    }}
                  />
                  <span>音阶高亮</span>
                </label>
              </div>
            </div>

            <div className="control-row">
              <span className="ctrl-label">八度与力度</span>
              <div className="oct-vel-row">
                <div className="oct-stepper">
                  <button
                    onClick={(e) => {
                      e.currentTarget.blur();
                      onOctaveChange(Math.max(-2, octaveOffset - 1));
                    }}
                    title="降八度 (快捷键 -)"
                  >
                    <ChevronDown size={14} />
                  </button>
                  <span>
                    {octaveOffset >= 0 ? `+${octaveOffset}` : octaveOffset} 八度
                  </span>
                  <button
                    onClick={(e) => {
                      e.currentTarget.blur();
                      onOctaveChange(Math.min(2, octaveOffset + 1));
                    }}
                    title="升八度 (快捷键 =)"
                  >
                    <ChevronUp size={14} />
                  </button>
                </div>

                <div className="vel-inline">
                  <span>力度 {baseVelocity}</span>
                  <input
                    type="range"
                    min={25}
                    max={124}
                    value={baseVelocity}
                    onChange={(e) => onVelocityChange(Number(e.target.value))}
                    onPointerUp={(e) => e.currentTarget.blur()}
                    title="调整基础击键力度 (快捷键 [ / ])"
                  />
                </div>

                <label className="chk-label" title="给无力度感应的电脑键盘加入微小的真人强弱起伏">
                  <input
                    type="checkbox"
                    checked={humanize}
                    onChange={(e) => {
                      onHumanizeChange(e.target.checked);
                      e.currentTarget.blur();
                    }}
                  />
                  <span>真人呼吸感</span>
                </label>
              </div>
            </div>

            <div className="kbd-cheatsheet">
              {layoutMode === 'scale21' ? (
                <>
                  <div>
                    <b>Q W E R T Y U</b> 高音 1~7 &nbsp;·&nbsp; <b>A S D F G H J</b> 中音 1~7
                    &nbsp;·&nbsp; <b>Z X C V B N M</b> 低音 1~7
                  </div>
                  <div>
                    <b>Space</b> 延音踏板 &nbsp;·&nbsp; <b>Shift</b> 轻柔(pp) &nbsp;·&nbsp;{' '}
                    <b>Alt</b> 重音(ff) &nbsp;·&nbsp; <b>- / =</b> 八度 &nbsp;·&nbsp; <b>[ / ]</b>{' '}
                    力度 &nbsp;·&nbsp; <b>Esc</b> 消音
                  </div>
                </>
              ) : (
                <>
                  <div>
                    上排 <b>Q 2 W 3 E R 5 T 6 Y 7 U I...</b> &nbsp;·&nbsp; 下排{' '}
                    <b>Z S X D C V G B H N J M</b>（含黑键半音）
                  </div>
                  <div>
                    <b>Space</b> 延音踏板 &nbsp;·&nbsp; <b>Shift</b> 轻柔(pp) &nbsp;·&nbsp;{' '}
                    <b>Alt</b> 重音(ff) &nbsp;·&nbsp; <b>- / =</b> 八度 &nbsp;·&nbsp; <b>[ / ]</b>{' '}
                    力度 &nbsp;·&nbsp; <b>Esc</b> 消音
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Chord Pad Accompaniment + Live Monitor */}
          <div className="studio-card">
            <div className="card-header-between">
              <div className="card-title">
                <Wand2 size={15} />
                <span>一键伴奏和弦垫 (鼠标按住触发)</span>
              </div>
              <div className="seg-group">
                <button
                  className={`seg-btn ${arpMode ? 'active' : ''}`}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    setArpMode(true);
                  }}
                >
                  流动琶音
                </button>
                <button
                  className={`seg-btn ${!arpMode ? 'active' : ''}`}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    setArpMode(false);
                  }}
                >
                  柱式和弦
                </button>
              </div>
            </div>

            <div className="chord-pads-grid">
              {chordPads.map((pad, idx) => (
                <button
                  key={`${pad.degree}-${pad.label}`}
                  className={`chord-pad ${activePadIdx === idx ? 'pressed' : ''}`}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.currentTarget.blur();
                    activePadIdxRef.current = idx;
                    setActivePadIdx(idx);
                    activePadPitchesRef.current = pad.pitches;
                    onTriggerChordOn(pad.pitches, arpMode);
                  }}
                  onPointerUp={() => {
                    if (activePadIdxRef.current === idx) {
                      activePadIdxRef.current = null;
                      setActivePadIdx(null);
                      onTriggerChordOff(activePadPitchesRef.current);
                      activePadPitchesRef.current = [];
                    }
                  }}
                  onPointerLeave={() => {
                    if (activePadIdxRef.current === idx) {
                      activePadIdxRef.current = null;
                      setActivePadIdx(null);
                      onTriggerChordOff(activePadPitchesRef.current);
                      activePadPitchesRef.current = [];
                    }
                  }}
                >
                  <span className="pad-deg">{pad.chordName}</span>
                  <span className="pad-name">
                    {pad.degree} · {pad.label}
                  </span>
                </button>
              ))}
            </div>

            <div className="live-monitor-bar">
              <div className="active-notes-display">
                <Sparkles size={13} />
                <span>
                  当前发声：
                  {activeNames.length > 0 ? activeNames.join('  ') : '等待按键 / 点击琴键...'}
                </span>
              </div>

              <div className="rec-status-box">
                {isRecording && <span className="rec-dot">正在录制弹奏...</span>}
                {recordedCount > 0 && (
                  <button
                    className="goto-arranger-btn"
                    onClick={(e) => {
                      e.currentTarget.blur();
                      onGoToArranger();
                    }}
                  >
                    <span>已录 {recordedCount} 音 · 去编排室精修</span>
                    <ArrowRightCircle size={14} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  },
);
