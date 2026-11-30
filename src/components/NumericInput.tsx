import React, { useRef, useState } from 'react';

interface NumericInputProps {
  value: number;
  min: number;
  max?: number;
  step?: number;
  decimals?: number;
  integer?: boolean;
  onCommit: (nextValue: number, isFirstInSession: boolean) => void;
  onEnterConfirm?: () => void;
  title?: string;
}

function formatNum(value: number, decimals: number, integer: boolean): string {
  if (integer) return String(Math.round(value));
  return String(Number(value.toFixed(decimals)));
}

export const NumericInput: React.FC<NumericInputProps> = ({
  value,
  min,
  max,
  step,
  decimals = 3,
  integer = false,
  onCommit,
  onEnterConfirm,
  title,
}) => {
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState('');
  const sessionCommittedRef = useRef(false);
  const skipBlurCommitRef = useRef(false);

  const clampValue = (v: number) => {
    let clamped = Math.max(min, v);
    if (max !== undefined) clamped = Math.min(max, clamped);
    return integer ? Math.round(clamped) : clamped;
  };

  const commitDraft = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed === '') return;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return;
    const next = clampValue(parsed);
    if (Math.abs(next - value) > 1e-6) {
      onCommit(next, !sessionCommittedRef.current);
      sessionCommittedRef.current = true;
    }
  };

  return (
    <input
      type="number"
      min={min}
      max={max}
      step={step}
      title={title}
      value={focused ? draft : formatNum(value, decimals, integer)}
      onFocus={() => {
        skipBlurCommitRef.current = false;
        sessionCommittedRef.current = false;
        setDraft(formatNum(value, decimals, integer));
        setFocused(true);
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        const trimmed = raw.trim();
        if (trimmed === '' || trimmed.endsWith('.') || trimmed === '-') return;
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed)) return;
        // Live-apply only when already within valid bounds so typing multi-digit numbers (e.g. "1" -> "120") isn't clamped mid-input
        if (parsed >= min && (max === undefined || parsed <= max)) {
          const next = integer ? Math.round(parsed) : parsed;
          if (Math.abs(next - value) > 1e-6) {
            onCommit(next, !sessionCommittedRef.current);
            sessionCommittedRef.current = true;
          }
        }
      }}
      onBlur={() => {
        setFocused(false);
        if (skipBlurCommitRef.current) {
          skipBlurCommitRef.current = false;
          return;
        }
        commitDraft(draft);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commitDraft(draft);
          skipBlurCommitRef.current = true;
          setFocused(false);
          e.currentTarget.blur();
          onEnterConfirm?.();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          skipBlurCommitRef.current = true;
          setFocused(false);
          e.currentTarget.blur();
        }
      }}
    />
  );
};
