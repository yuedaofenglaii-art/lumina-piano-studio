import React, { useEffect, useRef, useState } from 'react';
import { Cable, ChevronDown, ChevronUp, RefreshCw, RotateCcw } from 'lucide-react';
import type { MidiInputConfig, MidiInputStatus, MidiVelocityCurve } from '../types';
import { midiActivity } from '../telemetry';

interface MidiPopoverProps {
  status: MidiInputStatus | null;
  isRefreshing: boolean;
  onRefresh: () => void;
  onUpdateConfig: (next: MidiInputConfig) => void;
  openRequestSeq?: number;
}

const VELOCITY_CURVES: Array<{
  id: MidiVelocityCurve;
  label: string;
  desc: string;
}> = [
  { id: 'soft', label: '柔和', desc: '轻按更容易出强音，适合力度偏轻的键盘' },
  { id: 'linear', label: '标准', desc: '1:1 原始电钢力度直通' },
  { id: 'piano_plus', label: '钢琴+', desc: '微提动态底限与表现力，适配三角钢琴' },
  { id: 'hard', label: '偏重', desc: '需要更深触键才出强音，适合重手/灵敏键盘' },
  { id: 'fixed', label: '固定', desc: '忽略触键强弱，始终输出固定力度' },
];

const DEFAULT_CONFIG: MidiInputConfig = {
  mode: 'all',
  selected_device: null,
  channel_filter: null,
  transpose: 0,
  velocity_curve: 'linear',
  fixed_velocity: 96,
  invert_sustain: false,
};

export const MidiPopover: React.FC<MidiPopoverProps> = React.memo(
  ({ status, isRefreshing, onRefresh, onUpdateConfig, openRequestSeq = 0 }) => {
    const [open, setOpen] = useState(false);
    const wrapRef = useRef<HTMLDivElement>(null);
    const ledRef = useRef<HTMLSpanElement>(null);
    const ledTimerRef = useRef<number | null>(null);
    const monitorLabelRef = useRef<HTMLSpanElement>(null);
    const monitorVelFillRef = useRef<HTMLDivElement>(null);
    const monitorSustainRef = useRef<HTMLSpanElement>(null);
    const monitorSoftRef = useRef<HTMLSpanElement>(null);
    const monitorBendRef = useRef<HTMLSpanElement>(null);
    const lastOpenSeqRef = useRef(openRequestSeq);

    const cfg = status?.config ?? DEFAULT_CONFIG;
    const connectedDevices = status?.connected_devices ?? [];
    const availableDevices = status?.available_devices ?? [];
    const isDisabled = cfg.mode === 'disabled';
    const hasConnected = connectedDevices.length > 0;

    // Allow external shortcut (e.g. PlayView button) to open this popover
    useEffect(() => {
      if (openRequestSeq !== lastOpenSeqRef.current) {
        lastOpenSeqRef.current = openRequestSeq;
        setOpen(true);
      }
    }, [openRequestSeq]);

    // Close on outside click or Escape
    useEffect(() => {
      if (!open) return;
      const onMouseDown = (ev: MouseEvent) => {
        if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
          setOpen(false);
        }
      };
      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          setOpen(false);
        }
      };
      window.addEventListener('mousedown', onMouseDown);
      window.addEventListener('keydown', onKeyDown, true);
      return () => {
        window.removeEventListener('mousedown', onMouseDown);
        window.removeEventListener('keydown', onKeyDown, true);
      };
    }, [open]);

    // Direct DOM updates for incoming MIDI activity LED & live diagnostics (zero React re-renders!)
    useEffect(() => {
      let lastSeq = midiActivity.get().seq;
      const applySnap = (snap: ReturnType<typeof midiActivity.get>) => {
        if (snap.seq !== lastSeq && ledRef.current) {
          lastSeq = snap.seq;
          ledRef.current.classList.add('pulse');
          if (ledTimerRef.current !== null) window.clearTimeout(ledTimerRef.current);
          ledTimerRef.current = window.setTimeout(() => {
            ledRef.current?.classList.remove('pulse');
          }, 130);
        }
        if (monitorLabelRef.current) {
          monitorLabelRef.current.textContent = snap.lastLabel;
        }
        if (monitorVelFillRef.current) {
          const pct = Math.min(100, Math.max(0, (snap.mappedVelocity / 127) * 100));
          monitorVelFillRef.current.style.width = `${pct}%`;
        }
        if (monitorSustainRef.current) {
          monitorSustainRef.current.classList.toggle('active', snap.sustainDown);
        }
        if (monitorSoftRef.current) {
          monitorSoftRef.current.classList.toggle('active', snap.softDown);
        }
        if (monitorBendRef.current) {
          const bent = Math.abs(snap.pitchBend - 8192) > 64;
          monitorBendRef.current.classList.toggle('active', bent);
          const semis = (((snap.pitchBend - 8192) / 8192) * 2).toFixed(1);
          monitorBendRef.current.textContent = bent
            ? `弯音 ${Number(semis) >= 0 ? `+${semis}` : semis}`
            : '弯音';
        }
      };

      const unsub = midiActivity.subscribe(applySnap);
      return () => {
        unsub();
        if (ledTimerRef.current !== null) window.clearTimeout(ledTimerRef.current);
      };
    }, [open]);

    const pillLabel = isDisabled
      ? 'MIDI 关闭'
      : hasConnected
        ? connectedDevices.length === 1
          ? connectedDevices[0]
          : `MIDI · ${connectedDevices.length} 台`
        : 'MIDI 待接入';

    const pillTitle = isDisabled
      ? '原生 MIDI 输入已关闭，点击开启并配置'
      : hasConnected
        ? `已连接原生 MIDI 设备:\n${connectedDevices.join('\n')}\n点击配置力度曲线、移调、通道与踏板极性`
        : '原生低延迟 MIDI 引擎就绪（插入 USB / 蓝牙电钢后自动连接），点击查看设置';

    const selectValue =
      cfg.mode === 'disabled'
        ? '__disabled__'
        : cfg.mode === 'all'
          ? '__all__'
          : `dev:${cfg.selected_device ?? ''}`;

    const selectedDeviceDisconnected =
      cfg.mode === 'device' &&
      Boolean(cfg.selected_device) &&
      !availableDevices.some((d) => d.id === cfg.selected_device);

    const handleDeviceSelectChange = (val: string) => {
      if (val === '__disabled__') {
        onUpdateConfig({ ...cfg, mode: 'disabled' });
      } else if (val === '__all__') {
        onUpdateConfig({ ...cfg, mode: 'all' });
      } else if (val.startsWith('dev:')) {
        const id = val.slice(4);
        onUpdateConfig({ ...cfg, mode: 'device', selected_device: id || null });
      }
    };

    const activeCurveDesc =
      VELOCITY_CURVES.find((c) => c.id === cfg.velocity_curve)?.desc ?? '';

    return (
      <div className="midi-popover-wrap" ref={wrapRef}>
        <button
          type="button"
          className={`midi-status-pill ${
            isDisabled ? 'disabled' : hasConnected ? 'connected' : 'standby'
          } ${open ? 'open' : ''}`}
          onClick={(e) => {
            e.currentTarget.blur();
            setOpen((v) => !v);
          }}
          title={pillTitle}
          aria-haspopup="dialog"
          aria-expanded={open}
        >
          <span className="midi-led" ref={ledRef} />
          <Cable size={11} />
          <span className="midi-pill-text">{pillLabel}</span>
          <ChevronDown size={11} className={`midi-pill-chevron ${open ? 'open' : ''}`} />
        </button>

        {open && (
          <div className="midi-dropdown" role="dialog" aria-label="原生 MIDI 键盘设置">
            <div className="midi-dropdown-header">
              <div className="midi-dropdown-title">
                <Cable size={13} />
                <span>原生 MIDI 键盘输入</span>
                <span className={`midi-conn-badge ${hasConnected ? 'on' : ''}`}>
                  {isDisabled
                    ? '已关闭'
                    : hasConnected
                      ? `已连 ${connectedDevices.length} 台`
                      : '待接入'}
                </span>
              </div>
              <button
                type="button"
                className="midi-refresh-btn"
                disabled={isRefreshing}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onRefresh();
                }}
                title="立即重新扫描系统 MIDI 设备"
              >
                <RefreshCw size={12} className={isRefreshing ? 'spin' : ''} />
                <span>扫描</span>
              </button>
            </div>

            {status?.last_error && (
              <div className="midi-error-banner">{status.last_error}</div>
            )}

            {/* 1. Device Selection */}
            <div className="midi-field">
              <label className="midi-field-label">输入设备</label>
              <select
                className="midi-select"
                value={selectValue}
                onChange={(e) => {
                  handleDeviceSelectChange(e.target.value);
                  e.currentTarget.blur();
                }}
              >
                <option value="__all__">
                  全部 MIDI 设备（即插即用 · 当前 {availableDevices.length} 台）
                </option>
                {availableDevices.map((dev) => (
                  <option key={dev.id} value={`dev:${dev.id}`}>
                    {dev.connected ? '● ' : '○ '}
                    {dev.id}
                  </option>
                ))}
                {selectedDeviceDisconnected && cfg.selected_device && (
                  <option value={`dev:${cfg.selected_device}`}>
                    ○ {cfg.selected_device}（已断开 · 插回自动重连）
                  </option>
                )}
                <option value="__disabled__">关闭外部 MIDI 输入</option>
              </select>
            </div>

            {/* 2. Velocity Curve */}
            <div className="midi-field">
              <div className="midi-field-top">
                <label className="midi-field-label">力度曲线</label>
                <span className="midi-field-hint">{activeCurveDesc}</span>
              </div>
              <div className="midi-curve-grid">
                {VELOCITY_CURVES.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`midi-curve-btn ${cfg.velocity_curve === c.id ? 'active' : ''}`}
                    onClick={(e) => {
                      e.currentTarget.blur();
                      onUpdateConfig({ ...cfg, velocity_curve: c.id });
                    }}
                    title={c.desc}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
              {cfg.velocity_curve === 'fixed' && (
                <div className="midi-fixed-vel-row">
                  <span>固定力度</span>
                  <input
                    type="range"
                    min={12}
                    max={127}
                    value={cfg.fixed_velocity}
                    onChange={(e) =>
                      onUpdateConfig({ ...cfg, fixed_velocity: Number(e.target.value) })
                    }
                    onPointerUp={(e) => e.currentTarget.blur()}
                  />
                  <b>{cfg.fixed_velocity}</b>
                </div>
              )}
            </div>

            {/* 3. Transpose + Channel Filter */}
            <div className="midi-two-col">
              <div className="midi-field">
                <label className="midi-field-label">移调（半音）</label>
                <div className="midi-transpose-row">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.currentTarget.blur();
                      onUpdateConfig({ ...cfg, transpose: Math.max(-12, cfg.transpose - 1) });
                    }}
                    title="降 1 半音"
                  >
                    <ChevronDown size={13} />
                  </button>
                  <span
                    className={cfg.transpose !== 0 ? 'shifted' : ''}
                    onDoubleClick={() => onUpdateConfig({ ...cfg, transpose: 0 })}
                    title="双击归零"
                  >
                    {cfg.transpose > 0 ? `+${cfg.transpose}` : cfg.transpose}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.currentTarget.blur();
                      onUpdateConfig({ ...cfg, transpose: Math.min(12, cfg.transpose + 1) });
                    }}
                    title="升 1 半音"
                  >
                    <ChevronUp size={13} />
                  </button>
                  {cfg.transpose !== 0 && (
                    <button
                      type="button"
                      className="midi-reset-mini"
                      onClick={(e) => {
                        e.currentTarget.blur();
                        onUpdateConfig({ ...cfg, transpose: 0 });
                      }}
                      title="移调归零"
                    >
                      <RotateCcw size={11} />
                    </button>
                  )}
                </div>
              </div>

              <div className="midi-field">
                <label className="midi-field-label">MIDI 通道</label>
                <select
                  className="midi-select"
                  value={cfg.channel_filter === null ? 'all' : String(cfg.channel_filter)}
                  onChange={(e) => {
                    const v = e.target.value;
                    onUpdateConfig({
                      ...cfg,
                      channel_filter: v === 'all' ? null : Number(v),
                    });
                    e.currentTarget.blur();
                  }}
                >
                  <option value="all">全部通道 (Omni)</option>
                  {Array.from({ length: 16 }, (_, i) => i + 1).map((ch) => (
                    <option key={ch} value={String(ch)}>
                      通道 Ch {ch}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* 4. Sustain polarity + Capabilities */}
            <label
              className="midi-checkbox-row"
              title="部分品牌的延音踏板开关极性相反（不踩时发声延音、踩下反而消音），开启此项即可修正"
            >
              <input
                type="checkbox"
                checked={cfg.invert_sustain}
                onChange={(e) => {
                  onUpdateConfig({ ...cfg, invert_sustain: e.target.checked });
                  e.currentTarget.blur();
                }}
              />
              <span>反转延音踏板极性 (CC64)</span>
            </label>

            {/* 5. Live Monitor Bar */}
            <div className="midi-monitor-box">
              <div className="midi-monitor-top">
                <span className="midi-monitor-label" ref={monitorLabelRef}>
                  {midiActivity.get().lastLabel}
                </span>
                <div className="midi-monitor-badges">
                  <span className="midi-cc-badge" ref={monitorSustainRef}>
                    延音
                  </span>
                  <span className="midi-cc-badge" ref={monitorSoftRef}>
                    弱音
                  </span>
                  <span className="midi-cc-badge" ref={monitorBendRef}>
                    弯音
                  </span>
                </div>
              </div>
              <div className="midi-vel-bar">
                <div className="midi-vel-fill" ref={monitorVelFillRef} style={{ width: '0%' }} />
              </div>
              <div className="midi-monitor-foot">
                Rust 零 IPC 直连声卡 · 支持 CC64 延音 / CC67 弱音 / 弯音轮 · 后台看谱不断音
              </div>
            </div>
          </div>
        )}
      </div>
    );
  },
);
