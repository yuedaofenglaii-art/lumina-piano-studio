import React, { useMemo, useState } from 'react';
import {
  Volume2,
  VolumeX,
  Plus,
  Trash2,
  FolderPlus,
  Sliders,
  Sparkles,
  Search,
  Library,
  X,
} from 'lucide-react';
import {
  getInstrumentCategoryId,
  getTrackInstrumentLabel,
  INSTRUMENT_CATEGORIES,
  translateSf2PresetName,
} from '../gmInstrumentsZh';
import type { BankInfo, DspState, TrackConfig, TrackInstrument } from '../types';

interface StudioSidebarProps {
  tracks: TrackConfig[];
  activeTrackIdx: number;
  onSelectTrack: (idx: number) => void;
  onAddTrack: () => void;
  onRemoveTrack: (idx: number) => void;
  onUpdateTrack: (idx: number, patch: Partial<TrackConfig>) => void;
  onSetTrackInstrument: (idx: number, inst: TrackInstrument) => void;
  banks: BankInfo[];
  engineReady?: boolean;
  onImportSoundfont: () => void;
  dsp: DspState;
  onDspChange: (next: DspState) => void;
}

const FLAGSHIP_PRESETS: Array<{
  label: string;
  desc: string;
  inst: TrackInstrument;
}> = [
  {
    label: 'Yamaha C5 音乐会三角钢琴',
    desc: '8 力度分层 · 琴弦共鸣 · 离键声',
    inst: { kind: 'sfz', bank_id: 'builtin-salamander', felt: 0.0 },
  },
  {
    label: '深夜毛毡立式钢琴 (Felt)',
    desc: '柔和琴槌 · 温暖私密氛围',
    inst: { kind: 'sfz', bank_id: 'builtin-salamander', felt: 0.78 },
  },
  {
    label: '经典电钢 Rhodes EP',
    desc: 'GeneralUser GS · 温暖电钢琴',
    inst: {
      kind: 'sf2',
      bank_id: 'builtin-generaluser',
      bank: 0,
      program: 4,
      preset_name: 'Electric Piano 1',
    },
  },
  {
    label: '温暖弦乐合奏 (Strings)',
    desc: '适合 Track 2 叠底与抒情伴奏',
    inst: {
      kind: 'sf2',
      bank_id: 'builtin-generaluser',
      bank: 0,
      program: 48,
      preset_name: 'Strings',
    },
  },
  {
    label: '尼龙木吉他 (Nylon Guitar)',
    desc: '指弹独奏 / 流行分解伴奏',
    inst: {
      kind: 'sf2',
      bank_id: 'builtin-generaluser',
      bank: 0,
      program: 24,
      preset_name: 'Nylon Guitar',
    },
  },
  {
    label: '音乐厅竖琴 (Concert Harp)',
    desc: '空灵泛音与琶音点缀',
    inst: {
      kind: 'sf2',
      bank_id: 'builtin-generaluser',
      bank: 0,
      program: 46,
      preset_name: 'Orchestral Harp',
    },
  },
  {
    label: '温暖合成铺底 (Warm Pad)',
    desc: '氛围音乐 / 电影配乐铺底',
    inst: {
      kind: 'sf2',
      bank_id: 'builtin-generaluser',
      bank: 0,
      program: 89,
      preset_name: 'Warm Pad',
    },
  },
];

const MASTER_SCENES: Array<{ name: string; dsp: DspState }> = [
  {
    name: '音乐会厅',
    dsp: { tone: 0.08, reverb_mix: 0.34, reverb_size: 0.78, resonance: 0.45, master_gain: 0.94 },
  },
  {
    name: '深夜毛毡',
    dsp: { tone: -0.45, reverb_mix: 0.18, reverb_size: 0.45, resonance: 0.28, master_gain: 0.95 },
  },
  {
    name: '复古胶片',
    dsp: { tone: -0.24, reverb_mix: 0.28, reverb_size: 0.62, resonance: 0.38, master_gain: 0.92 },
  },
  {
    name: '清亮流行',
    dsp: { tone: 0.35, reverb_mix: 0.22, reverb_size: 0.52, resonance: 0.25, master_gain: 0.92 },
  },
];

function dspMatches(a: DspState, b: DspState): boolean {
  return (
    Math.abs(a.tone - b.tone) < 0.03 &&
    Math.abs(a.reverb_mix - b.reverb_mix) < 0.03 &&
    Math.abs(a.reverb_size - b.reverb_size) < 0.03 &&
    Math.abs(a.resonance - b.resonance) < 0.03
  );
}

export const StudioSidebar: React.FC<StudioSidebarProps> = React.memo(
  ({
    tracks,
    activeTrackIdx,
    onSelectTrack,
    onAddTrack,
    onRemoveTrack,
    onUpdateTrack,
    onSetTrackInstrument,
    banks,
    engineReady = false,
    onImportSoundfont,
    dsp,
    onDspChange,
  }) => {
    const [presetFilter, setPresetFilter] = useState('');
    const [catalogTab, setCatalogTab] = useState<'quick' | 'catalog'>('quick');
    const [selectedCategory, setSelectedCategory] = useState<string>('all');
    const activeTrack = tracks[activeTrackIdx] ?? tracks[0];

    const sfzBanks = useMemo(() => banks.filter((b) => b.kind === 'sfz'), [banks]);
    const sf2Banks = useMemo(() => banks.filter((b) => b.kind === 'sf2'), [banks]);

    const allSf2Items = useMemo(() => {
      const out: Array<{
        bankId: string;
        bankName: string;
        bank: number;
        program: number;
        name: string;
        zhName: string;
        categoryId: string;
        categoryLabel: string;
      }> = [];
      for (const b of sf2Banks) {
        for (const p of b.presets) {
          const catId = getInstrumentCategoryId(p.bank, p.program);
          const catLabel = INSTRUMENT_CATEGORIES.find((c) => c.id === catId)?.label ?? '';
          out.push({
            bankId: b.id,
            bankName: b.name,
            bank: p.bank,
            program: p.program,
            name: p.name,
            zhName: translateSf2PresetName(p.name, p.bank, p.program),
            categoryId: catId,
            categoryLabel: catLabel,
          });
        }
      }
      return out;
    }, [sf2Banks]);

    const availableCategories = useMemo(() => {
      const present = new Set(allSf2Items.map((i) => i.categoryId));
      return INSTRUMENT_CATEGORIES.filter((c) => c.id === 'all' || present.has(c.id));
    }, [allSf2Items]);

    const filteredSf2Items = useMemo(() => {
      const q = presetFilter.trim().toLowerCase();
      return allSf2Items.filter((item) => {
        if (!q && selectedCategory !== 'all' && item.categoryId !== selectedCategory) {
          return false;
        }
        if (!q) return true;
        return (
          item.zhName.toLowerCase().includes(q) ||
          item.name.toLowerCase().includes(q) ||
          item.categoryLabel.toLowerCase().includes(q) ||
          String(item.program).padStart(3, '0').includes(q) ||
          String(item.program).includes(q) ||
          item.bankName.toLowerCase().includes(q)
        );
      });
    }, [allSf2Items, presetFilter, selectedCategory]);

    const totalSf2Count = allSf2Items.length;
    const hasMultipleSf2 = sf2Banks.length > 1;

    return (
      <aside className="sidebar">
        {/* Track List */}
        <section className="panel-section">
          <div className="section-header">
            <span>音轨与编排通道 ({tracks.length}/8)</span>
            {tracks.length < 8 && (
              <button
                className="mini-btn"
                onClick={(e) => {
                  e.currentTarget.blur();
                  onAddTrack();
                }}
                title="添加新轨道（最多 8 轨）"
              >
                <Plus size={13} /> 添加轨道
              </button>
            )}
          </div>

          <div className="track-list">
            {tracks.map((t, idx) => {
              const isActive = idx === activeTrackIdx;
              const instLabel = getTrackInstrumentLabel(t.instrument);
              return (
                <div
                  key={t.id}
                  className={`track-card ${isActive ? 'active' : ''}`}
                  onClick={() => onSelectTrack(idx)}
                >
                  <div className="track-row-top">
                    <span className="track-dot" style={{ backgroundColor: t.color }} />
                    <input
                      className="track-name-input"
                      value={t.name}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => onUpdateTrack(idx, { name: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === 'Escape') {
                          e.currentTarget.blur();
                        }
                      }}
                    />
                    <div className="track-badges">
                      <button
                        className={`badge-btn ${t.mute ? 'muted' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          e.currentTarget.blur();
                          onUpdateTrack(idx, { mute: !t.mute });
                        }}
                        title="静音"
                      >
                        {t.mute ? <VolumeX size={12} /> : <Volume2 size={12} />}
                      </button>
                      <button
                        className={`badge-btn ${t.solo ? 'soloed' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          e.currentTarget.blur();
                          onUpdateTrack(idx, { solo: !t.solo });
                        }}
                        title="独奏"
                      >
                        S
                      </button>
                      {tracks.length > 1 && (
                        <button
                          className="badge-btn danger"
                          onClick={(e) => {
                            e.stopPropagation();
                            e.currentTarget.blur();
                            onRemoveTrack(idx);
                          }}
                          title="删除轨道"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="track-row-sub">
                    <span className="inst-pill" title={instLabel}>
                      {instLabel}
                    </span>
                    <div className="track-mix-sliders" onClick={(e) => e.stopPropagation()}>
                      <span className="mix-tag" title="轨道音量">
                        音
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={1.25}
                        step={0.02}
                        value={t.volume}
                        onChange={(e) => onUpdateTrack(idx, { volume: Number(e.target.value) })}
                        onDoubleClick={() => onUpdateTrack(idx, { volume: 1.0 })}
                        onPointerUp={(e) => e.currentTarget.blur()}
                        title={`音量 ${Math.round(t.volume * 100)}% (双击恢复 100%)`}
                      />
                      <span className="mix-tag" title="左右声像">
                        声
                      </span>
                      <input
                        type="range"
                        min={-1}
                        max={1}
                        step={0.05}
                        value={t.pan}
                        onChange={(e) => onUpdateTrack(idx, { pan: Number(e.target.value) })}
                        onDoubleClick={() => onUpdateTrack(idx, { pan: 0 })}
                        onPointerUp={(e) => e.currentTarget.blur()}
                        title={`声像 ${t.pan === 0 ? '居中' : t.pan < 0 ? `左 ${Math.round(-t.pan * 100)}%` : `右 ${Math.round(t.pan * 100)}%`} (双击回中)`}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Instrument Browser for Active Track */}
        {activeTrack && (
          <section className="panel-section">
            <div className="section-header">
              <span>
                <Sparkles size={13} /> 当前轨道音色
              </span>
              <button
                className="mini-btn"
                onClick={(e) => {
                  e.currentTarget.blur();
                  onImportSoundfont();
                }}
                title="导入本地 .sf2 / .sfz 音色"
              >
                <FolderPlus size={13} /> 导入音色
              </button>
            </div>

            <div className="inst-mode-tabs">
              <button
                className={`inst-tab-btn ${catalogTab === 'quick' ? 'active' : ''}`}
                onClick={(e) => {
                  e.currentTarget.blur();
                  setCatalogTab('quick');
                }}
              >
                <Sparkles size={11} />
                <span>精选推荐</span>
              </button>
              <button
                className={`inst-tab-btn ${catalogTab === 'catalog' ? 'active' : ''}`}
                onClick={(e) => {
                  e.currentTarget.blur();
                  setCatalogTab('catalog');
                }}
              >
                <Library size={11} />
                <span>全部乐器目录 {totalSf2Count > 0 ? `(${totalSf2Count})` : ''}</span>
              </button>
            </div>

            <div className="search-box">
              <Search size={12} />
              <input
                placeholder="搜索中文/英文乐器名或编号 (如 钢琴、竖琴、048)..."
                value={presetFilter}
                onFocus={() => {
                  if (catalogTab !== 'catalog' && presetFilter.trim().length > 0) {
                    setCatalogTab('catalog');
                  }
                }}
                onChange={(e) => {
                  const val = e.target.value;
                  setPresetFilter(val);
                  if (val.trim().length > 0 && catalogTab !== 'catalog') {
                    setCatalogTab('catalog');
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setPresetFilter('');
                    e.currentTarget.blur();
                  }
                }}
              />
              {presetFilter && (
                <button
                  className="search-clear-btn"
                  onClick={() => setPresetFilter('')}
                  title="清空搜索"
                >
                  <X size={11} />
                </button>
              )}
              {totalSf2Count > 0 && (
                <span className="search-count" title="当前匹配音色数量">
                  {filteredSf2Items.length}
                </span>
              )}
            </div>

            {catalogTab === 'quick' ? (
              <>
                <div className="preset-quick-grid">
                  {FLAGSHIP_PRESETS.map((p) => {
                    const selected =
                      p.inst.kind === activeTrack.instrument.kind &&
                      p.inst.bank_id === activeTrack.instrument.bank_id &&
                      (p.inst.kind === 'sfz'
                        ? activeTrack.instrument.kind === 'sfz' &&
                          Math.abs(p.inst.felt - activeTrack.instrument.felt) < 0.2
                        : activeTrack.instrument.kind === 'sf2' &&
                          p.inst.program === activeTrack.instrument.program);

                    return (
                      <button
                        key={p.label}
                        className={`preset-btn ${selected ? 'selected' : ''}`}
                        onClick={(e) => {
                          e.currentTarget.blur();
                          onSetTrackInstrument(activeTrackIdx, p.inst);
                        }}
                      >
                        <div className="preset-title">{p.label}</div>
                        <div className="preset-desc">{p.desc}</div>
                      </button>
                    );
                  })}
                </div>

                {/* External SFZ Banks */}
                {sfzBanks.filter((b) => b.id !== 'builtin-salamander').length > 0 && (
                  <div className="sub-group">
                    <div className="sub-label">已导入 SFZ 音色</div>
                    {sfzBanks
                      .filter((b) => b.id !== 'builtin-salamander')
                      .map((b) => (
                        <button
                          key={b.id}
                          className={`preset-row ${
                            activeTrack.instrument.kind === 'sfz' &&
                            activeTrack.instrument.bank_id === b.id
                              ? 'selected'
                              : ''
                          }`}
                          onClick={(e) => {
                            e.currentTarget.blur();
                            onSetTrackInstrument(activeTrackIdx, {
                              kind: 'sfz',
                              bank_id: b.id,
                              felt: 0,
                            });
                          }}
                        >
                          {b.name} (.sfz)
                        </button>
                      ))}
                  </div>
                )}

                {activeTrack.instrument.kind === 'sfz' && (
                  <div className="felt-slider-box">
                    <div className="slider-head">
                      <span>毛毡柔音质感 (Felt)</span>
                      <span>{Math.round(activeTrack.instrument.felt * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.02}
                      value={activeTrack.instrument.felt}
                      onChange={(e) =>
                        onSetTrackInstrument(activeTrackIdx, {
                          ...activeTrack.instrument,
                          kind: 'sfz',
                          felt: Number(e.target.value),
                        })
                      }
                      onPointerUp={(e) => e.currentTarget.blur()}
                    />
                  </div>
                )}

                <button
                  className="catalog-jump-btn"
                  onClick={(e) => {
                    e.currentTarget.blur();
                    setCatalogTab('catalog');
                  }}
                >
                  <Library size={12} />
                  <span>
                    {totalSf2Count > 0
                      ? `展开全部 ${totalSf2Count} 个 GeneralUser 中文乐器目录 →`
                      : engineReady
                        ? '打开 SF2 乐器目录 →'
                        : '正在载入 128+ 乐器目录...'}
                  </span>
                </button>
              </>
            ) : (
              <div className="sub-group">
                {availableCategories.length > 1 && (
                  <div className="cat-pills">
                    {availableCategories.map((cat) => (
                      <button
                        key={cat.id}
                        className={`cat-pill ${selectedCategory === cat.id ? 'active' : ''}`}
                        onClick={(e) => {
                          e.currentTarget.blur();
                          setSelectedCategory(cat.id);
                        }}
                      >
                        {cat.label}
                      </button>
                    ))}
                  </div>
                )}

                <div className="sf2-scroll catalog-tall">
                  {sf2Banks.length === 0 ? (
                    <div className="sf2-empty">
                      {engineReady
                        ? '未检测到 SF2 音色库，可点击右上角「导入音色」载入本地 .sf2'
                        : '正在后台加载 GeneralUser GS 通用乐器库，请稍候...'}
                    </div>
                  ) : filteredSf2Items.length === 0 ? (
                    <div className="sf2-empty">未找到匹配「{presetFilter}」的乐器</div>
                  ) : (
                    filteredSf2Items.map((item) => {
                      const isSel =
                        activeTrack.instrument.kind === 'sf2' &&
                        activeTrack.instrument.bank_id === item.bankId &&
                        activeTrack.instrument.bank === item.bank &&
                        activeTrack.instrument.program === item.program;
                      return (
                        <button
                          key={`${item.bankId}-${item.bank}-${item.program}`}
                          className={`sf2-item ${isSel ? 'selected' : ''}`}
                          onClick={(e) => {
                            e.currentTarget.blur();
                            onSetTrackInstrument(activeTrackIdx, {
                              kind: 'sf2',
                              bank_id: item.bankId,
                              bank: item.bank,
                              program: item.program,
                              preset_name: item.name,
                            });
                          }}
                          title={`Bank ${item.bank} · Program ${String(item.program).padStart(3, '0')} · ${item.name}`}
                        >
                          <span className="sf2-prog">
                            {item.bank > 0 ? `${item.bank}:` : ''}
                            {String(item.program).padStart(3, '0')}
                          </span>
                          <span className="sf2-name-col">
                            <span className="sf2-zh">{item.zhName}</span>
                            <span className="sf2-en">
                              {item.name}
                              {hasMultipleSf2 ? ` · ${item.bankName}` : ''}
                            </span>
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </section>
        )}

        {/* Master Studio DSP */}
        <section className="panel-section">
          <div className="section-header">
            <span>
              <Sliders size={13} /> 大师声学塑形台
            </span>
          </div>

          <div className="scene-grid">
            {MASTER_SCENES.map((sc) => (
              <button
                key={sc.name}
                className={`scene-pill ${dspMatches(dsp, sc.dsp) ? 'active' : ''}`}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onDspChange(sc.dsp);
                }}
                title="一键套用声学场景"
              >
                {sc.name}
              </button>
            ))}
          </div>

          <div className="dsp-sliders">
            <div className="dsp-row">
              <div className="slider-head">
                <span>音色明暗 (Tone)</span>
                <span>
                  {dsp.tone < -0.15 ? '温暖柔和' : dsp.tone > 0.15 ? '清亮透彻' : '均衡'}
                </span>
              </div>
              <input
                type="range"
                min={-1}
                max={1}
                step={0.02}
                value={dsp.tone}
                onChange={(e) => onDspChange({ ...dsp, tone: Number(e.target.value) })}
                onDoubleClick={() => onDspChange({ ...dsp, tone: 0 })}
                onPointerUp={(e) => e.currentTarget.blur()}
                title="双击恢复均衡"
              />
            </div>

            <div className="dsp-row">
              <div className="slider-head">
                <span>音乐厅混响 (Reverb)</span>
                <span>{Math.round(dsp.reverb_mix * 100)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={0.85}
                step={0.02}
                value={dsp.reverb_mix}
                onChange={(e) => onDspChange({ ...dsp, reverb_mix: Number(e.target.value) })}
                onPointerUp={(e) => e.currentTarget.blur()}
              />
            </div>

            <div className="dsp-row">
              <div className="slider-head">
                <span>厅堂空间大小 (Size)</span>
                <span>{Math.round(dsp.reverb_size * 100)}%</span>
              </div>
              <input
                type="range"
                min={0.2}
                max={1}
                step={0.02}
                value={dsp.reverb_size}
                onChange={(e) => onDspChange({ ...dsp, reverb_size: Number(e.target.value) })}
                onPointerUp={(e) => e.currentTarget.blur()}
              />
            </div>

            <div className="dsp-row">
              <div className="slider-head">
                <span>延音琴弦共鸣 (Resonance)</span>
                <span>{Math.round(dsp.resonance * 100)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={1}
                step={0.02}
                value={dsp.resonance}
                onChange={(e) => onDspChange({ ...dsp, resonance: Number(e.target.value) })}
                onPointerUp={(e) => e.currentTarget.blur()}
              />
            </div>

            <div className="dsp-row">
              <div className="slider-head">
                <span>主输出音量 (Master)</span>
                <span>{Math.round(dsp.master_gain * 100)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={1.3}
                step={0.02}
                value={dsp.master_gain}
                onChange={(e) => onDspChange({ ...dsp, master_gain: Number(e.target.value) })}
                onDoubleClick={() => onDspChange({ ...dsp, master_gain: 0.92 })}
                onPointerUp={(e) => e.currentTarget.blur()}
              />
            </div>
          </div>
        </section>
      </aside>
    );
  },
);
