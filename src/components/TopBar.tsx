import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Pause,
  Square,
  Circle,
  Repeat,
  Timer,
  Upload,
  Download,
  ChevronDown,
  Music2,
  Piano,
  LayoutGrid,
  Loader2,
  CheckCircle2,
  Zap,
  Bluetooth,
} from 'lucide-react';
import type {
  AudioBackendInfo,
  AudioExportFormat,
  MidiInputConfig,
  MidiInputStatus,
  ProjectData,
} from '../types';
import { audioTelemetry } from '../telemetry';
import { NumericInput } from './NumericInput';
import { MidiPopover } from './MidiPopover';

interface TopBarProps {
  viewMode: 'play' | 'arrange';
  onViewChange: (v: 'play' | 'arrange') => void;
  pianoReady: boolean;
  statusMessage: string;
  audioBackend: AudioBackendInfo | null;
  isSwitchingAudioMode: boolean;
  onToggleAudioMode: () => void;
  midiStatus: MidiInputStatus | null;
  isRefreshingMidi: boolean;
  onRefreshMidi: () => void;
  onUpdateMidiConfig: (next: MidiInputConfig) => void;
  midiPopoverOpenSeq: number;
  isPlaying: boolean;
  project: ProjectData;
  isRecording: boolean;
  onToggleRecord: () => void;
  onPlayPause: () => void;
  onStop: () => void;
  onBpmChange: (bpm: number) => void;
  onToggleLoop: () => void;
  onResetLoop: () => void;
  onToggleMetronome: () => void;
  onImportMidi: () => void;
  onExportMidi: () => void;
  onExportAudio: (format: AudioExportFormat) => void;
  exportingAudioFormat: AudioExportFormat | null;
}

const EXPORT_AUDIO_OPTIONS: Array<{
  format: AudioExportFormat;
  label: string;
  badge: string;
  badgeTone: 'gold' | 'blue' | 'green' | 'muted';
  desc: string;
}> = [
  {
    format: 'mp3_320',
    label: 'MP3 · 320 kbps',
    badge: '推荐',
    badgeTone: 'gold',
    desc: '极高音质几乎无差 · 体积约为 WAV 的 1/7',
  },
  {
    format: 'mp3_v0',
    label: 'MP3 · V0 VBR',
    badge: '便携',
    badgeTone: 'blue',
    desc: '动态高码率 (~245k) · 体积约为 WAV 的 1/9',
  },
  {
    format: 'flac24',
    label: 'FLAC · 24-bit',
    badge: '无损',
    badgeTone: 'green',
    desc: '100% 比特无损压缩 · 体积约为 WAV 的 1/2',
  },
  {
    format: 'wav24',
    label: 'WAV · 24-bit',
    badge: '母带',
    badgeTone: 'muted',
    desc: '原始无压缩 PCM · 适合二次混音与归档',
  },
];

export const TopBar: React.FC<TopBarProps> = React.memo(
  ({
    viewMode,
    onViewChange,
    pianoReady,
    statusMessage,
    audioBackend,
    isSwitchingAudioMode,
    onToggleAudioMode,
    midiStatus,
    isRefreshingMidi,
    onRefreshMidi,
    onUpdateMidiConfig,
    midiPopoverOpenSeq,
    isPlaying,
    project,
    isRecording,
    onToggleRecord,
    onPlayPause,
    onStop,
    onBpmChange,
    onToggleLoop,
    onResetLoop,
    onToggleMetronome,
    onImportMidi,
    onExportMidi,
    onExportAudio,
    exportingAudioFormat,
  }) => {
    const bpb = Math.max(1, project.beats_per_bar || 4);
    const lcdPosRef = useRef<HTMLDivElement>(null);
    const vuLRef = useRef<HTMLDivElement>(null);
    const vuRRef = useRef<HTMLDivElement>(null);
    const exportMenuRef = useRef<HTMLDivElement>(null);
    const [exportMenuOpen, setExportMenuOpen] = useState(false);

    const isExportingAudio = exportingAudioFormat !== null;
    const exportingLabel =
      exportingAudioFormat === 'mp3_320' || exportingAudioFormat === 'mp3_v0'
        ? '编码 MP3...'
        : exportingAudioFormat === 'flac24'
          ? '压缩 FLAC...'
          : '渲染 WAV...';

    useEffect(() => {
      if (!exportMenuOpen) return;
      const handlePointerDown = (ev: MouseEvent) => {
        if (exportMenuRef.current && !exportMenuRef.current.contains(ev.target as Node)) {
          setExportMenuOpen(false);
        }
      };
      const handleKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') setExportMenuOpen(false);
      };
      window.addEventListener('mousedown', handlePointerDown);
      window.addEventListener('keydown', handleKeyDown);
      return () => {
        window.removeEventListener('mousedown', handlePointerDown);
        window.removeEventListener('keydown', handleKeyDown);
      };
    }, [exportMenuOpen]);

    // Direct DOM updates for 25fps VU meter & bar.beat readout (zero React re-renders!)
    useEffect(() => {
      return audioTelemetry.subscribe((t) => {
        if (lcdPosRef.current) {
          const bar = Math.floor(t.currentBeat / bpb) + 1;
          const beatInBar = Math.floor(t.currentBeat % bpb) + 1;
          const label = `${String(bar).padStart(2, '0')}.${beatInBar}`;
          if (lcdPosRef.current.textContent !== label) {
            lcdPosRef.current.textContent = label;
          }
        }
        if (vuLRef.current) {
          vuLRef.current.style.width = `${Math.min(1, t.peakL) * 100}%`;
        }
        if (vuRRef.current) {
          vuRRef.current.style.width = `${Math.min(1, t.peakR) * 100}%`;
        }
      });
    }, [bpb]);

    return (
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <div className="brand-icon">
              <Music2 size={18} />
            </div>
            <div className="brand-text">
              <div className="brand-title">
                <span>Lumina Piano Studio</span>
                {import.meta.env.DEV && (
                  <span className="dev-mode-badge" title="开发热更新模式 (自动备份独立于正式版)">
                    DEV
                  </span>
                )}
              </div>
              <div className="brand-sub" title={statusMessage}>
                {pianoReady ? (
                  <span className="status-ok">
                    <CheckCircle2 size={11} /> {statusMessage}
                  </span>
                ) : (
                  <span className="status-loading">
                    <Loader2 size={11} className="spin" />{' '}
                    {statusMessage}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="view-switch">
            <button
              className={`view-btn ${viewMode === 'play' ? 'active' : ''}`}
              onClick={(e) => {
                e.currentTarget.blur();
                onViewChange('play');
              }}
            >
              <Piano size={15} />
              <span>演奏台</span>
            </button>
            <button
              className={`view-btn ${viewMode === 'arrange' ? 'active' : ''}`}
              onClick={(e) => {
                e.currentTarget.blur();
                onViewChange('arrange');
              }}
            >
              <LayoutGrid size={15} />
              <span>编排室</span>
            </button>
          </div>
        </div>

        <div className="transport-bar">
          <button
            className={`t-btn ${isPlaying ? 'active-amber' : ''}`}
            onClick={(e) => {
              e.currentTarget.blur();
              onPlayPause();
            }}
            title={isPlaying ? '暂停 (Space)' : '播放编排 (Space)'}
          >
            {isPlaying ? <Pause size={16} /> : <Play size={16} />}
          </button>
          <button
            className="t-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              onStop();
            }}
            title="停止并回到开头 (` 键 / Ctrl+← / Home / 英文输入法 Shift+Space)"
          >
            <Square size={15} />
          </button>
          <button
            className={`t-btn ${isRecording ? 'active-red' : ''}`}
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleRecord();
            }}
            title="录制实时弹奏到当前轨道"
          >
            <Circle size={15} fill={isRecording ? 'currentColor' : 'none'} />
          </button>

          <div className="lcd-readout">
            <div className="lcd-pos" ref={lcdPosRef}>
              01.1
            </div>
            <div className="lcd-bpm">
              <NumericInput
                min={30}
                max={240}
                integer
                value={Math.round(project.bpm)}
                onCommit={(v) => onBpmChange(v)}
                title="输入速度 (30 ~ 240 BPM)"
              />
              <span>BPM</span>
            </div>
          </div>

          <button
            className={`t-btn ${project.loop_enabled ? 'active-blue' : ''}`}
            onClick={(e) => {
              e.currentTarget.blur();
              if (e.altKey) onResetLoop();
              else onToggleLoop();
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.currentTarget.blur();
              onResetLoop();
            }}
            title="左键开关循环播放（Alt+点击或右键重置为默认全曲）"
          >
            <Repeat size={15} />
          </button>
          <button
            className={`t-btn ${project.metronome_enabled ? 'active-amber' : ''}`}
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleMetronome();
            }}
            title="节拍器"
          >
            <Timer size={15} />
          </button>

          <div className="vu-meter" title="立体声输出电平">
            <div className="vu-bar">
              <div className="vu-fill" ref={vuLRef} style={{ width: '0%' }} />
            </div>
            <div className="vu-bar">
              <div className="vu-fill" ref={vuRRef} style={{ width: '0%' }} />
            </div>
          </div>

          {audioBackend && (
            <button
              className={`audio-mode-pill ${
                audioBackend.mode === 'exclusive'
                  ? 'exclusive'
                  : audioBackend.is_bluetooth
                    ? 'bluetooth'
                    : ''
              }`}
              disabled={isSwitchingAudioMode}
              onClick={(e) => {
                e.currentTarget.blur();
                onToggleAudioMode();
              }}
              title={
                `输出设备: ${audioBackend.device_name}\n` +
                `引擎模式: ${audioBackend.backend_label} (${(audioBackend.sample_rate / 1000).toFixed(1)}kHz · ${audioBackend.buffer_frames}帧 · ${audioBackend.latency_ms.toFixed(1)}ms)\n` +
                (audioBackend.mode === 'exclusive'
                  ? '点击切回 WASAPI3 共享低延迟模式（允许与其他软件同时发声）'
                  : '点击切换 WASAPI 独占极速模式（绕过系统混音器压低延迟，开启期间其他程序无声）') +
                (audioBackend.is_bluetooth
                  ? '\n⚠ 检测到蓝牙输出：蓝牙 A2DP 固有约 120~250ms 延迟，实时弹奏建议使用有线耳机或本机扬声器'
                  : '')
              }
            >
              {audioBackend.is_bluetooth ? <Bluetooth size={11} /> : <Zap size={11} />}
              <span>
                {isSwitchingAudioMode
                  ? '切换中...'
                  : audioBackend.mode === 'exclusive'
                    ? `独占 ${audioBackend.latency_ms.toFixed(1)}ms`
                    : audioBackend.is_bluetooth
                      ? `蓝牙 ${audioBackend.latency_ms.toFixed(1)}ms`
                      : `低延迟 ${audioBackend.latency_ms.toFixed(1)}ms`}
              </span>
            </button>
          )}

          <MidiPopover
            status={midiStatus}
            isRefreshing={isRefreshingMidi}
            onRefresh={onRefreshMidi}
            onUpdateConfig={onUpdateMidiConfig}
            openRequestSeq={midiPopoverOpenSeq}
          />
        </div>

        <div className="topbar-right">
          <button
            className="action-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              onImportMidi();
            }}
            title="导入外部 .mid 乐曲"
          >
            <Upload size={14} />
            <span>导入 MIDI</span>
          </button>
          <button
            className="action-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              onExportMidi();
            }}
            title="导出为 .mid 工程"
          >
            <Download size={14} />
            <span>导出 MIDI</span>
          </button>
          <div className="export-menu-wrap" ref={exportMenuRef}>
            <button
              className="action-btn primary"
              onClick={(e) => {
                e.currentTarget.blur();
                setExportMenuOpen((v) => !v);
              }}
              disabled={isExportingAudio}
              title="选择音频导出格式：MP3 (320k / V0)、FLAC 无损压缩或 WAV 母带"
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
            >
              {isExportingAudio ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
              <span>{isExportingAudio ? exportingLabel : '导出音频'}</span>
              {!isExportingAudio && (
                <ChevronDown
                  size={13}
                  className={`export-chevron ${exportMenuOpen ? 'open' : ''}`}
                />
              )}
            </button>

            {exportMenuOpen && !isExportingAudio && (
              <div className="export-dropdown" role="menu">
                <div className="export-dropdown-header">离线高保真引擎渲染</div>
                {EXPORT_AUDIO_OPTIONS.map((opt) => (
                  <button
                    key={opt.format}
                    type="button"
                    role="menuitem"
                    className="export-dropdown-item"
                    onClick={(e) => {
                      e.currentTarget.blur();
                      setExportMenuOpen(false);
                      onExportAudio(opt.format);
                    }}
                  >
                    <div className="export-item-top">
                      <span className="export-item-label">{opt.label}</span>
                      <span className={`export-badge tone-${opt.badgeTone}`}>{opt.badge}</span>
                    </div>
                    <div className="export-item-desc">{opt.desc}</div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </header>
    );
  },
);
