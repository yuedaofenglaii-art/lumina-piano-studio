import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { ChevronDown, ChevronUp, VolumeX } from 'lucide-react';
import { isBlackKey, isPitchInScale, midiToName } from '../musicTheory';
import type { ScaleId } from '../types';

interface PianoKeyboardProps {
  activeNotes: Set<number>;
  keyLabels: Record<number, string>;
  sustainDown: boolean;
  onNoteOn: (pitch: number, velocity?: number) => void;
  onNoteOff: (pitch: number) => void;
  onToggleSustain: (down: boolean) => void;
  onPanic?: () => void;
  rootSemi: number;
  scaleId: ScaleId;
  highlightScale: boolean;
  accentColor: string;
  isTrackMuted?: boolean;
  spaceIsSustain?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}

export const PianoKeyboard: React.FC<PianoKeyboardProps> = React.memo(
  ({
    activeNotes,
    keyLabels,
    sustainDown,
    onNoteOn,
    onNoteOff,
    onToggleSustain,
    onPanic,
    rootSemi,
    scaleId,
    highlightScale,
    accentColor,
    isTrackMuted = false,
    spaceIsSustain = true,
    collapsed = false,
    onToggleCollapse,
  }) => {
    const mouseDownPitchRef = useRef<number | null>(null);
    const pointerPressedRef = useRef(false);
    const onNoteOffRef = useRef(onNoteOff);
    useEffect(() => {
      onNoteOffRef.current = onNoteOff;
    }, [onNoteOff]);

    const finishPointer = useCallback(() => {
      if (pointerPressedRef.current && mouseDownPitchRef.current !== null) {
        onNoteOffRef.current(mouseDownPitchRef.current);
      }
      pointerPressedRef.current = false;
      mouseDownPitchRef.current = null;
    }, []);

    // Full 88 piano keys: MIDI 21 (A0) .. 108 (C8)
    const { whiteKeys, blackKeys } = useMemo<{
      whiteKeys: Array<{ midi: number; index: number }>;
      blackKeys: Array<{ midi: number; leftPercent: number }>;
    }>(() => {
      const whites: Array<{ midi: number; index: number }> = [];
      const blacks: Array<{ midi: number; leftPercent: number }> = [];
      let wIdx = 0;
      for (let m = 21; m <= 108; m++) {
        if (!isBlackKey(m)) {
          whites.push({ midi: m, index: wIdx });
          wIdx++;
        }
      }
      const totalWhites = whites.length; // 52 white keys
      let prevWhiteIdx = 0;
      for (let m = 21; m <= 108; m++) {
        if (!isBlackKey(m)) {
          prevWhiteIdx++;
        } else {
          // Center black key on boundary between adjacent white keys (matches WaterfallCanvas)
          const leftPercent = ((prevWhiteIdx - 0.31) / totalWhites) * 100;
          blacks.push({ midi: m, leftPercent });
        }
      }
      return { whiteKeys: whites, blackKeys: blacks };
    }, []);

    // Global pointerup / pointercancel / blur / contextmenu guard so mouse glissando never leaves stuck notes
    useEffect(() => {
      window.addEventListener('pointerup', finishPointer);
      window.addEventListener('pointercancel', finishPointer);
      window.addEventListener('blur', finishPointer);
      window.addEventListener('contextmenu', finishPointer);
      return () => {
        window.removeEventListener('pointerup', finishPointer);
        window.removeEventListener('pointercancel', finishPointer);
        window.removeEventListener('blur', finishPointer);
        window.removeEventListener('contextmenu', finishPointer);
      };
    }, [finishPointer]);

    const calcVelocityFromEvent = (e: React.PointerEvent<HTMLDivElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const relY = Math.min(1, Math.max(0.15, (e.clientY - rect.top) / Math.max(1, rect.height)));
      return Math.round(42 + relY * 81);
    };

    const handlePointerDown = (midi: number, e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      if (pointerPressedRef.current && mouseDownPitchRef.current !== null && mouseDownPitchRef.current !== midi) {
        onNoteOffRef.current(mouseDownPitchRef.current);
      }
      pointerPressedRef.current = true;
      mouseDownPitchRef.current = midi;
      onNoteOn(midi, calcVelocityFromEvent(e));
    };

    const handlePointerEnter = (midi: number, e: React.PointerEvent<HTMLDivElement>) => {
      if (!pointerPressedRef.current) return;
      if ((e.buttons & 1) === 0) {
        finishPointer();
        return;
      }
      const prevPitch = mouseDownPitchRef.current;
      if (prevPitch !== null && prevPitch !== midi) {
        onNoteOffRef.current(prevPitch);
      }
      mouseDownPitchRef.current = midi;
      onNoteOn(midi, calcVelocityFromEvent(e));
    };

    return (
      <div
        className={`piano-dock ${collapsed ? 'collapsed' : ''}`}
        onPointerUp={finishPointer}
        onPointerLeave={finishPointer}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div className="piano-felt-strip">
          <div className="piano-info-left">
            <span className="piano-badge">88 键音乐会全尺寸键盘</span>
            <span className="piano-hint">点击琴键越靠下力度越大 · 鼠标划奏支持连音</span>
            {isTrackMuted && (
              <span className="piano-mute-warn" title="当前轨道处于静音状态（编排回放不会出声）">
                <VolumeX size={11} /> 当前轨道已静音
              </span>
            )}
          </div>
          <div className="piano-strip-actions">
            {onPanic && (
              <button
                className={`pedal-btn ${activeNotes.size > 0 ? 'panic-lit' : ''}`}
                onClick={(e) => {
                  e.currentTarget.blur();
                  finishPointer();
                  onPanic();
                }}
                title="急停消音并复位全部琴键状态 (Esc)"
              >
                <VolumeX size={12} />
                <span>消音 (Esc)</span>
              </button>
            )}
            <button
              className={`pedal-btn ${sustainDown ? 'active' : ''}`}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.currentTarget.blur();
                onToggleSustain(true);
              }}
              onPointerUp={() => onToggleSustain(false)}
              onPointerLeave={() => {
                if (sustainDown) onToggleSustain(false);
              }}
            >
              <span className="pedal-led" />
              <span>{spaceIsSustain ? '延音踏板 (Space 空格)' : '延音踏板 (按住)'}</span>
            </button>
            {onToggleCollapse && (
              <button
                className="pedal-btn"
                onClick={(e) => {
                  e.currentTarget.blur();
                  onToggleCollapse();
                }}
                title={collapsed ? '展开底部 88 键键盘' : '收起键盘以获得更大编排视野'}
              >
                {collapsed ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                <span>{collapsed ? '展开琴键' : '收起'}</span>
              </button>
            )}
          </div>
        </div>

        {!collapsed && (
          <div className="piano-keys-container">
            <div className="white-keys-row">
              {whiteKeys.map(({ midi }) => {
                const active = activeNotes.has(midi);
                const inScale = highlightScale && isPitchInScale(midi, rootSemi, scaleId);
                const isC = midi % 12 === 0;
                const shortcut = keyLabels[midi];
                return (
                  <div
                    key={midi}
                    className={`white-key ${active ? 'active' : ''} ${inScale ? 'in-scale' : ''}`}
                    style={
                      active
                        ? { boxShadow: `inset 0 -8px 18px ${accentColor}88` }
                        : undefined
                    }
                    onPointerDown={(e) => handlePointerDown(midi, e)}
                    onPointerEnter={(e) => handlePointerEnter(midi, e)}
                  >
                    {shortcut && <span className="key-shortcut">{shortcut}</span>}
                    {(isC || shortcut) && <span className="key-note-name">{midiToName(midi)}</span>}
                  </div>
                );
              })}
            </div>

            <div className="black-keys-layer">
              {blackKeys.map(({ midi, leftPercent }) => {
                const active = activeNotes.has(midi);
                const inScale = highlightScale && isPitchInScale(midi, rootSemi, scaleId);
                const shortcut = keyLabels[midi];
                return (
                  <div
                    key={midi}
                    className={`black-key ${active ? 'active' : ''} ${inScale ? 'in-scale' : ''}`}
                    style={{
                      left: `${leftPercent}%`,
                      ...(active
                        ? { borderColor: accentColor, boxShadow: `0 0 12px ${accentColor}99` }
                        : {}),
                    }}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      handlePointerDown(midi, e);
                    }}
                    onPointerEnter={(e) => {
                      e.stopPropagation();
                      handlePointerEnter(midi, e);
                    }}
                  >
                    {shortcut && <span className="black-shortcut">{shortcut}</span>}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  },
);
