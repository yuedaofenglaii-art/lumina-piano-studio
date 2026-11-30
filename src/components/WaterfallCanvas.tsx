import React, { useEffect, useMemo, useRef } from 'react';
import { isBlackKey } from '../musicTheory';
import { audioTelemetry } from '../telemetry';
import type { ProjectData } from '../types';

interface WaterfallCanvasProps {
  tabId: string;
  project: ProjectData;
  isPlaying: boolean;
  activeNotes: Set<number>;
  liveActiveNotes: Set<number>;
  detectedChord: string | null;
  accentColor?: string;
}

interface LiveRibbon {
  pitch: number;
  startMs: number;
  endMs: number | null;
  color: string;
}

/**
 * Compute exact normalized horizontal [0..1] x and width matching the 52 white keys of PianoKeyboard.
 */
function buildKeyLayout(): Record<number, { x: number; w: number; black: boolean }> {
  const map: Record<number, { x: number; w: number; black: boolean }> = {};
  const totalWhites = 52;
  let whiteIdx = 0;
  for (let m = 21; m <= 108; m++) {
    if (!isBlackKey(m)) {
      map[m] = { x: whiteIdx / totalWhites, w: 1 / totalWhites, black: false };
      whiteIdx++;
    } else {
      map[m] = {
        x: (whiteIdx - 0.31) / totalWhites,
        w: 0.0115,
        black: true,
      };
    }
  }
  return map;
}

export const WaterfallCanvas: React.FC<WaterfallCanvasProps> = React.memo(
  ({
    tabId,
    project,
    isPlaying,
    activeNotes,
    liveActiveNotes,
    detectedChord,
    accentColor = '#e8b452',
  }) => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const keyLayout = useMemo(() => buildKeyLayout(), []);

    // Latest reactive props stored in refs for 60fps rAF rendering without re-binding listeners
    const stateRef = useRef({
      project,
      currentBeat: audioTelemetry.get().currentBeat,
      isPlaying,
      activeNotes,
      accentColor,
      beatSampleValue: audioTelemetry.get().currentBeat,
      beatSampleMs: 0,
    });

    const prevLiveRef = useRef<Set<number>>(new Set());
    const liveRibbonsRef = useRef<LiveRibbon[]>([]);
    const rafRef = useRef<number | null>(null);
    const drawNowRef = useRef<() => void>(() => {});

    // Clear stale live ribbons and re-anchor beat when switching tabs
    useEffect(() => {
      const beat = audioTelemetry.get().currentBeat;
      liveRibbonsRef.current = [];
      prevLiveRef.current = new Set();
      stateRef.current.currentBeat = beat;
      stateRef.current.beatSampleValue = beat;
      stateRef.current.beatSampleMs = performance.now();
      drawNowRef.current();
    }, [tabId]);

    // Sync props
    useEffect(() => {
      const s = stateRef.current;
      s.project = project;
      s.isPlaying = isPlaying;
      s.activeNotes = activeNotes;
      s.accentColor = accentColor;
      drawNowRef.current();
    }, [project, isPlaying, activeNotes, accentColor]);

    // Subscribe to high-frequency beat telemetry without triggering React re-renders
    useEffect(() => {
      return audioTelemetry.subscribe((t) => {
        const s = stateRef.current;
        const now = performance.now();
        const beatChanged = Math.abs(t.currentBeat - s.currentBeat) > 1e-5;
        if (
          !t.isPlaying ||
          Math.abs(t.currentBeat - s.beatSampleValue) > 0.35 ||
          t.currentBeat < s.beatSampleValue
        ) {
          s.beatSampleValue = t.currentBeat;
          s.beatSampleMs = now;
        } else if (t.currentBeat !== s.beatSampleValue) {
          s.beatSampleValue = t.currentBeat;
          s.beatSampleMs = now;
        }
        s.currentBeat = t.currentBeat;
        s.isPlaying = t.isPlaying;
        if (beatChanged || t.isPlaying) {
          drawNowRef.current();
        }
      });
    }, []);

    // Track rising live-play ribbons strictly from user's live input notes (never sequencer bleed-over)
    useEffect(() => {
      const now = performance.now();
      const prev = prevLiveRef.current;

      for (const p of liveActiveNotes) {
        if (!prev.has(p)) {
          liveRibbonsRef.current.push({
            pitch: p,
            startMs: now,
            endMs: null,
            color: accentColor,
          });
        }
      }

      for (const r of liveRibbonsRef.current) {
        if (r.endMs === null && !liveActiveNotes.has(r.pitch)) {
          r.endMs = now;
        }
      }

      prevLiveRef.current = new Set(liveActiveNotes);
      drawNowRef.current();
    }, [liveActiveNotes, accentColor]);

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;

      const renderFrame = () => {
        const rect = canvas.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        const w = Math.max(1, Math.floor(rect.width * dpr));
        const h = Math.max(1, Math.floor(rect.height * dpr));
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const now = performance.now();
        const s = stateRef.current;
        const proj = s.project;

        // Smooth 60fps interpolated beat during playback
        let displayBeat = s.currentBeat;
        if (s.isPlaying) {
          const dtSec = Math.min(0.12, Math.max(0, (now - s.beatSampleMs) / 1000));
          displayBeat = s.beatSampleValue + (dtSec * Math.max(20, proj.bpm)) / 60;
          if (proj.loop_enabled && proj.loop_end > proj.loop_start && displayBeat > proj.loop_end) {
            displayBeat = proj.loop_start + ((displayBeat - proj.loop_start) % (proj.loop_end - proj.loop_start));
          }
        }

        // Backdrop
        const grad = ctx.createLinearGradient(0, 0, 0, h);
        grad.addColorStop(0, '#080a0f');
        grad.addColorStop(1, '#121622');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, w, h);

        // Faint C-key octave guide lines
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
        ctx.lineWidth = Math.max(1, dpr * 0.75);
        for (let m = 24; m <= 108; m += 12) {
          const kl = keyLayout[m];
          if (!kl) continue;
          const x = Math.round(kl.x * w) + 0.5;
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, h);
          ctx.stroke();
        }

        // Arranged falling notes window (4 beats ahead), respecting track mute/solo
        const windowBeats = 4.0;
        const anySolo = proj.tracks.some((t) => t.solo);
        for (const n of proj.notes) {
          const track = proj.tracks[n.track_idx];
          if (!track) continue;
          const audible = anySolo ? track.solo && !track.mute : !track.mute;
          if (!audible) continue;

          const endBeat = n.start_beat + n.duration_beats;
          if (endBeat < displayBeat - 0.08 || n.start_beat > displayBeat + windowBeats) {
            continue;
          }
          const kl = keyLayout[n.pitch];
          if (!kl) continue;
          const trackColor = track.color ?? '#e8b452';
          const x = kl.x * w + 1;
          const bw = Math.max(3, kl.w * w - 2);

          const yBottom = h - ((n.start_beat - displayBeat) / windowBeats) * h;
          const yTop = h - ((endBeat - displayBeat) / windowBeats) * h;
          const clampedTop = Math.max(0, yTop);
          const clampedBottom = Math.min(h, yBottom);
          const barH = Math.max(3, clampedBottom - clampedTop);

          const isHitting = s.isPlaying && n.start_beat <= displayBeat && endBeat >= displayBeat;
          ctx.fillStyle = trackColor;
          ctx.globalAlpha = isHitting ? 0.96 : 0.45 + (n.velocity / 127) * 0.35;
          ctx.beginPath();
          ctx.roundRect(x, clampedTop, bw, barH, 3 * dpr);
          ctx.fill();
        }

        // Live-play rising luminous ribbons (float upward from strike line)
        const riseSpeedPxPerSec = h * 0.65; // ~1.5s full travel
        const remainingRibbons: LiveRibbon[] = [];
        for (const r of liveRibbonsRef.current) {
          const endTime = r.endMs ?? now;
          const topAgeSec = (now - r.startMs) / 1000;
          const botAgeSec = (now - endTime) / 1000;
          const yTop = h - topAgeSec * riseSpeedPxPerSec;
          const yBottom = r.endMs === null ? h : h - botAgeSec * riseSpeedPxPerSec;

          if (yBottom <= 0) {
            continue;
          }
          remainingRibbons.push(r);

          const kl = keyLayout[r.pitch];
          if (!kl) continue;
          const x = kl.x * w + 1;
          const bw = Math.max(3, kl.w * w - 2);
          const clampedTop = Math.max(0, yTop);
          const clampedBottom = Math.min(h, yBottom);
          const barH = Math.max(3, clampedBottom - clampedTop);

          const fadeAlpha = Math.max(0, Math.min(1, clampedBottom / h));
          ctx.fillStyle = r.color;
          ctx.globalAlpha = (r.endMs === null ? 0.88 : 0.72) * fadeAlpha;
          ctx.beginPath();
          ctx.roundRect(x, clampedTop, bw, barH, 3 * dpr);
          ctx.fill();
        }
        liveRibbonsRef.current = remainingRibbons;

        // Live radiant pillars & strike flashes for currently sounding keys
        ctx.globalAlpha = 1.0;
        for (const pitch of s.activeNotes) {
          const kl = keyLayout[pitch];
          if (!kl) continue;
          const x = kl.x * w;
          const bw = kl.w * w;
          const glow = ctx.createLinearGradient(0, h, 0, 0);
          glow.addColorStop(0, 'rgba(232, 180, 82, 0.72)');
          glow.addColorStop(0.5, 'rgba(232, 180, 82, 0.18)');
          glow.addColorStop(1, 'rgba(232, 180, 82, 0.0)');
          ctx.fillStyle = glow;
          ctx.fillRect(x, 0, bw, h);

          // Crisp strike-line jewel bar at bottom edge
          ctx.fillStyle = '#ffd984';
          ctx.fillRect(x + 0.5, h - 3 * dpr, Math.max(2, bw - 1), 3 * dpr);
        }

        // Keep animating smoothly while playing, keys held, or live ribbons still floating
        const shouldAnimate =
          s.isPlaying || s.activeNotes.size > 0 || liveRibbonsRef.current.length > 0;
        if (shouldAnimate) {
          rafRef.current = window.requestAnimationFrame(renderFrame);
        } else {
          rafRef.current = null;
        }
      };

      drawNowRef.current = () => {
        if (rafRef.current !== null) return;
        rafRef.current = window.requestAnimationFrame(renderFrame);
      };

      const observer = new ResizeObserver(() => {
        drawNowRef.current();
      });
      observer.observe(canvas);
      drawNowRef.current();

      return () => {
        observer.disconnect();
        if (rafRef.current !== null) {
          window.cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
      };
    }, [keyLayout]);

    return (
      <div className="waterfall-strip">
        <canvas ref={canvasRef} className="waterfall-canvas" />
        <div className="waterfall-overlay">
          <span className="wf-label">60fps 实时演奏光影瀑布流</span>
          <span className="wf-chord">
            {detectedChord ? `识别和弦: ${detectedChord}` : '演奏或播放编排曲目时同步显示'}
          </span>
        </div>
      </div>
    );
  },
);
