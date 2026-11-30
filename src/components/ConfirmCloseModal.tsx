import React, { useEffect } from 'react';
import { AlertTriangle, Save, Trash2, X } from 'lucide-react';
import type { ProjectTab } from '../types';

export type PendingClosePrompt =
  | {
      kind: 'tab';
      tab: ProjectTab;
    }
  | {
      kind: 'window';
      dirtyTabs: ProjectTab[];
    };

interface ConfirmCloseModalProps {
  prompt: PendingClosePrompt | null;
  busy?: boolean;
  onSaveAndClose: () => void;
  onDiscardAndClose: () => void;
  onCancel: () => void;
}

export const ConfirmCloseModal: React.FC<ConfirmCloseModalProps> = ({
  prompt,
  busy = false,
  onSaveAndClose,
  onDiscardAndClose,
  onCancel,
}) => {
  useEffect(() => {
    if (!prompt) return;
    const onKey = (e: KeyboardEvent) => {
      // Stop keyboard shortcuts (piano notes, spacebar, etc.) while modal is open
      e.stopImmediatePropagation();
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [prompt, busy, onCancel]);

  if (!prompt) return null;

  const isWindow = prompt.kind === 'window';
  const singleTab = prompt.kind === 'tab' ? prompt.tab : null;
  const isBoundLumina = singleTab?.sourceKind === 'lumina' && Boolean(singleTab.filePath);

  const title = isWindow
    ? `有 ${prompt.dirtyTabs.length} 个工程文件尚未保存`
    : `「${singleTab?.project.title}」有尚未保存的修改`;

  const description = isWindow
    ? '以下 .lumina 工程文件存在未写入磁盘的修改，退出前是否先保存？（其他草稿已自动备份到工作区，下次打开会自动恢复）'
    : isBoundLumina
      ? '该工程文件有尚未写入磁盘的修改，关闭标签页前是否保存？'
      : '该曲目尚未保存为 .lumina 工程文件，关闭标签页后将从工作区移除且无法恢复。关闭前是否另存为工程文件？';

  return (
    <div
      className="modal-backdrop"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div className="confirm-modal" role="dialog" aria-modal="true" aria-labelledby="confirm-close-title">
        <div className="confirm-modal-head">
          <div className="confirm-modal-icon">
            <AlertTriangle size={18} />
          </div>
          <h3 id="confirm-close-title">{title}</h3>
          <button
            className="confirm-modal-x"
            onClick={onCancel}
            disabled={busy}
            title="取消 (Esc)"
          >
            <X size={15} />
          </button>
        </div>

        <p className="confirm-modal-desc">{description}</p>

        {isWindow && (
          <ul className="confirm-modal-list">
            {prompt.dirtyTabs.map((t) => (
              <li key={t.id}>
                <span className="confirm-file-name">{t.project.title}</span>
                {t.filePath && <span className="confirm-file-path">{t.filePath}</span>}
              </li>
            ))}
          </ul>
        )}

        <div className="confirm-modal-actions">
          <button className="modal-btn" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button className="modal-btn danger" onClick={onDiscardAndClose} disabled={busy}>
            <Trash2 size={13} />
            <span>{isWindow ? '不保存直接退出' : '不保存，直接关闭'}</span>
          </button>
          <button className="modal-btn primary" onClick={onSaveAndClose} disabled={busy}>
            <Save size={13} />
            <span>
              {busy
                ? '正在保存...'
                : isWindow
                  ? '全部保存并退出'
                  : isBoundLumina
                    ? '保存并关闭'
                    : '另存为并关闭'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
