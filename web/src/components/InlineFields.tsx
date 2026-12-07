import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { Icon } from './Icon.tsx';

// Auto-growing textarea that fits its content height without an inner scrollbar.
export function AutoTextarea({
  value,
  onChange,
  minRows = 3,
  className = '',
  placeholder,
  disabled,
  autoFocus,
  spellCheck,
  'aria-label': ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  minRows?: number;
  className?: string;
  placeholder?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  spellCheck?: boolean;
  'aria-label'?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(el.scrollHeight, minRows * 22 + 16)}px`;
  }, [value, minRows]);

  return (
    <textarea
      ref={ref}
      rows={minRows}
      className={`auto-textarea ${className}`.trim()}
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      autoFocus={autoFocus}
      spellCheck={spellCheck}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

// Quiet section wrapper inside a detail pane or right-hand property panel.
export function PropSection({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="prop-section">
      <div className="prop-section-head">
        <h3>{title}</h3>
        {action}
      </div>
      <div className="prop-rows">{children}</div>
    </section>
  );
}

// Two-column property row: muted label on the left, value or inline control on the right.
export function PropRow({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="prop-row">
      <div className="prop-label">{label}</div>
      <div className="prop-value">
        {children}
        {hint && <p className="prop-hint">{hint}</p>}
      </div>
    </div>
  );
}

// Instant-save dropdown: saves immediately on change, reverts and reports error on failure.
export function InlineSelect({
  value,
  options,
  disabled,
  ariaLabel,
  onSave,
  onError,
}: {
  value: string;
  options: { value: string; label: string }[];
  disabled?: boolean;
  ariaLabel: string;
  onSave: (next: string) => Promise<void>;
  onError: (message: string) => void;
}) {
  const [saving, setSaving] = useState(false);

  async function change(next: string) {
    if (next === value) return;
    setSaving(true);
    try {
      await onSave(next);
    } catch (e) {
      onError(e.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="inline-control">
      <select
        className="inline-select"
        aria-label={ariaLabel}
        value={value}
        disabled={disabled || saving}
        onChange={(e) => change(e.target.value)}
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
      {saving && <span className="inline-saving">保存中…</span>}
    </div>
  );
}

// Instant-save toggle switch: saves immediately on click, reverts and reports error on failure.
export function InlineSwitch({
  checked,
  label,
  disabled,
  onSave,
  onError,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  onSave: (next: boolean) => Promise<void>;
  onError: (message: string) => void;
}) {
  const [saving, setSaving] = useState(false);

  async function toggle() {
    setSaving(true);
    try {
      await onSave(!checked);
    } catch (e) {
      onError(e.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="inline-control">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled || saving}
        className={checked ? 'switch on' : 'switch'}
        onClick={toggle}
      >
        <span className="switch-thumb" />
      </button>
      {saving && <span className="inline-saving">保存中…</span>}
    </div>
  );
}

// Instant-save checkbox group: toggling any option saves immediately, reverting on failure.
export function InlineCheckGroup({
  options,
  selected,
  emptyHint,
  noneSelectedHint,
  disabled,
  onSave,
  onError,
}: {
  options: { id: string; label: string }[];
  selected: string[];
  emptyHint?: string;
  noneSelectedHint?: string;
  disabled?: boolean;
  onSave: (next: string[]) => Promise<void>;
  onError: (message: string) => void;
}) {
  const [saving, setSaving] = useState(false);

  async function toggle(id: string) {
    const next = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
    setSaving(true);
    try {
      await onSave(next);
    } catch (e) {
      onError(e.message);
    } finally {
      setSaving(false);
    }
  }

  if (options.length === 0) return emptyHint ? <p className="prop-hint">{emptyHint}</p> : null;
  return (
    <div className="inline-check-group">
      {options.map((opt) => (
        <label key={opt.id} className="checkbox inline-check">
          <input
            type="checkbox"
            checked={selected.includes(opt.id)}
            disabled={disabled || saving}
            onChange={() => toggle(opt.id)}
          />
          <span>{opt.label}</span>
        </label>
      ))}
      {selected.length === 0 && noneSelectedHint && <p className="prop-hint">{noneSelectedHint}</p>}
      {saving && <span className="inline-saving">保存中…</span>}
    </div>
  );
}

// Shared editing state for inline text, textarea, and Markdown fields: tracks draft, saving, error, and dirty status.
export function useInlineDraft({
  fieldKey,
  value,
  disabled,
  onSave,
  onDirtyChange,
  onEditingChange,
}: {
  fieldKey: string;
  value: string;
  disabled?: boolean;
  onSave: (next: string) => Promise<void>;
  onDirtyChange?: (key: string, dirty: boolean) => void;
  onEditingChange?: (editing: boolean) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Reset to view mode whenever the field switches to another record.
  useEffect(() => {
    setEditing(false);
    setDraft(value);
    setError('');
    setSaving(false);
  }, [fieldKey]);

  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);

  useEffect(() => {
    onEditingChange?.(editing);
  }, [editing, onEditingChange]);

  useEffect(() => {
    onDirtyChange?.(fieldKey, editing && draft !== value);
    return () => onDirtyChange?.(fieldKey, false);
  }, [fieldKey, editing, draft, value, onDirtyChange]);

  function start() {
    if (disabled) return;
    setDraft(value);
    setError('');
    setEditing(true);
  }

  function cancel() {
    setDraft(value);
    setError('');
    setEditing(false);
  }

  async function submit() {
    if (draft === value) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setError('');
    try {
      await onSave(draft);
      setEditing(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return { editing, draft, setDraft, saving, error, start, cancel, submit };
}

// Shared multi-line editor body with auto-growing textarea, inline error, and Cancel / Save buttons.
export function InlineTextareaEditor({
  value,
  onChange,
  minRows = 3,
  mono,
  placeholder,
  saving,
  error,
  ariaLabel,
  onCancel,
  onSubmit,
}: {
  value: string;
  onChange: (next: string) => void;
  minRows?: number;
  mono?: boolean;
  placeholder?: string;
  saving: boolean;
  error: string;
  ariaLabel: string;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  return (
    <div className="inline-textarea-edit">
      <AutoTextarea
        value={value}
        onChange={onChange}
        minRows={minRows}
        className={mono ? 'mono' : ''}
        placeholder={placeholder}
        disabled={saving}
        autoFocus
        spellCheck={!mono}
        aria-label={ariaLabel}
      />
      <div className="inline-textarea-footer">
        <span className="inline-error" role={error ? 'alert' : undefined}>
          {error}
        </span>
        <div className="inline-textarea-actions">
          <button type="button" className="secondary" disabled={saving} onClick={onCancel}>
            取消
          </button>
          <button type="button" className="primary" disabled={saving} onClick={onSubmit}>
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
}

// Click-to-edit single-line text field: Enter or ✓ saves, Esc or ✕ cancels, errors stay inline.
export function InlineText({
  fieldKey,
  value,
  placeholder = '点击编辑',
  mono,
  disabled,
  ariaLabel,
  onSave,
  onDirtyChange,
  renderPreview,
}: {
  fieldKey: string;
  value: string;
  placeholder?: string;
  mono?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onSave: (next: string) => Promise<void>;
  onDirtyChange?: (key: string, dirty: boolean) => void;
  renderPreview?: (draft: string) => ReactNode;
}) {
  const { editing, draft, setDraft, saving, error, start, cancel, submit } = useInlineDraft({
    fieldKey,
    value,
    disabled,
    onSave,
    onDirtyChange,
  });

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    }
  }

  if (!editing) {
    return (
      <button
        type="button"
        className={`inline-text-view${mono ? ' mono' : ''}${!value ? ' empty' : ''}`}
        disabled={disabled}
        aria-label={ariaLabel}
        onClick={start}
      >
        <span>{value || placeholder}</span>
      </button>
    );
  }

  return (
    <div className="inline-edit-wrap">
      <div className="inline-edit-row">
        <input
          className={mono ? 'mono' : undefined}
          aria-label={ariaLabel}
          autoFocus
          value={draft}
          disabled={saving}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <button
          type="button"
          className="icon inline-confirm"
          aria-label="保存"
          title="保存"
          disabled={saving}
          onClick={submit}
        >
          <Icon name="check" />
        </button>
        <button type="button" className="icon" aria-label="取消" title="取消" disabled={saving} onClick={cancel}>
          <Icon name="close" />
        </button>
      </div>
      {renderPreview?.(draft)}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

// Click-to-edit multi-line auto-growing text block with per-field Save / Cancel buttons.
export function InlineTextarea({
  fieldKey,
  value,
  placeholder = '点击编辑',
  mono,
  minRows = 3,
  disabled,
  ariaLabel,
  onSave,
  onDirtyChange,
  onEditingChange,
}: {
  fieldKey: string;
  value: string;
  placeholder?: string;
  mono?: boolean;
  minRows?: number;
  disabled?: boolean;
  ariaLabel: string;
  onSave: (next: string) => Promise<void>;
  onDirtyChange?: (key: string, dirty: boolean) => void;
  onEditingChange?: (editing: boolean) => void;
}) {
  const { editing, draft, setDraft, saving, error, start, cancel, submit } = useInlineDraft({
    fieldKey,
    value,
    disabled,
    onSave,
    onDirtyChange,
    onEditingChange,
  });

  if (!editing) {
    return (
      <button
        type="button"
        className={`inline-textarea-view${mono ? ' mono' : ''}${!value ? ' empty' : ''}`}
        disabled={disabled}
        aria-label={ariaLabel}
        onClick={start}
      >
        {value || placeholder}
      </button>
    );
  }

  return (
    <InlineTextareaEditor
      value={draft}
      onChange={setDraft}
      minRows={minRows}
      mono={mono}
      placeholder={placeholder}
      saving={saving}
      error={error}
      ariaLabel={ariaLabel}
      onCancel={cancel}
      onSubmit={submit}
    />
  );
}
