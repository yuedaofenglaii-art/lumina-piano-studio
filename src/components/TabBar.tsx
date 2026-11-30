import React, { useState } from 'react';
import {
  FilePlus2,
  FolderOpen,
  Save,
  SaveAll,
  X,
  CheckCircle2,
  FileMusic,
  Sparkles,
} from 'lucide-react';
import type { ProjectTab } from '../types';

interface TabBarProps {
  tabs: ProjectTab[];
  activeTabId: string;
  onSelectTab: (id: string) => void;
  onNewDraft: () => void;
  onCloseTab: (id: string) => void;
  onRenameTab: (id: string, title: string) => void;
  onOpenProject: () => void;
  onSaveProject: () => void;
  onSaveAsProject: () => void;
  autosaveStatus: string;
}

export const TabBar: React.FC<TabBarProps> = React.memo(
  ({
    tabs,
    activeTabId,
    onSelectTab,
    onNewDraft,
    onCloseTab,
    onRenameTab,
    onOpenProject,
    onSaveProject,
    onSaveAsProject,
    autosaveStatus,
  }) => {
    const [editingId, setEditingId] = useState<string | null>(null);
    const [draftTitle, setDraftTitle] = useState('');

    const commitRename = (id: string) => {
      const trimmed = draftTitle.trim();
      if (trimmed) onRenameTab(id, trimmed);
      setEditingId(null);
    };

    return (
      <div className="tabbar">
        <div className="tabbar-tabs">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            const kindBadge =
              tab.sourceKind === 'midi'
                ? 'MIDI'
                : tab.sourceKind === 'lumina'
                  ? '工程'
                  : tab.sourceKind === 'demo'
                    ? '示例'
                    : '草稿';
            return (
              <div
                key={tab.id}
                className={`doc-tab ${isActive ? 'active' : ''}`}
                onClick={() => onSelectTab(tab.id)}
                onDoubleClick={() => {
                  setEditingId(tab.id);
                  setDraftTitle(tab.project.title);
                }}
                title={
                  tab.filePath
                    ? `${tab.project.title}\n路径: ${tab.filePath} (双击重命名)`
                    : `${tab.project.title} (双击重命名)`
                }
              >
                <span className={`tab-kind kind-${tab.sourceKind}`}>
                  {tab.sourceKind === 'demo' ? <Sparkles size={10} /> : <FileMusic size={10} />}
                  {kindBadge}
                </span>

                {editingId === tab.id ? (
                  <input
                    className="tab-rename-input"
                    value={draftTitle}
                    autoFocus
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    onBlur={() => commitRename(tab.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitRename(tab.id);
                      if (e.key === 'Escape') setEditingId(null);
                    }}
                  />
                ) : (
                  <span className="tab-title">{tab.project.title}</span>
                )}

                {tab.dirty && (
                  <span className="tab-dirty" title="有尚未保存的修改 (Ctrl+S 保存)">
                    ●
                  </span>
                )}

                {tabs.length > 1 && (
                  <button
                    className="tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      e.currentTarget.blur();
                      onCloseTab(tab.id);
                    }}
                    title="关闭标签页"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            );
          })}

          <button
            className="tab-add-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              onNewDraft();
            }}
            title="新建临时草稿标签页"
          >
            <FilePlus2 size={13} />
            <span>新建草稿</span>
          </button>
        </div>

        <div className="tabbar-actions">
          <span
            className="autosave-pill"
            title="所有草稿与导入曲目的修改会自动实时保存在本地工作区"
          >
            <CheckCircle2 size={11} />
            <span>{autosaveStatus}</span>
          </span>
          <button
            className="tab-act-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              onOpenProject();
            }}
            title="打开本地 .lumina 工程"
          >
            <FolderOpen size={13} />
            <span>打开工程</span>
          </button>
          <button
            className="tab-act-btn primary-soft"
            onClick={(e) => {
              e.currentTarget.blur();
              onSaveProject();
            }}
            title="保存当前工程 (Ctrl+S)"
          >
            <Save size={13} />
            <span>保存</span>
          </button>
          <button
            className="tab-act-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              onSaveAsProject();
            }}
            title="另存为 .lumina 工程"
          >
            <SaveAll size={13} />
            <span>另存为</span>
          </button>
        </div>
      </div>
    );
  },
);
