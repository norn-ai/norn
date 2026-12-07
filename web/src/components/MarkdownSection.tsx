import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AutoTextarea, PropSection } from './InlineFields.tsx';

// Render links in a new tab and wrap tables so wide tables scroll horizontally instead of overflowing the pane.
const markdownComponents: Components = {
  a({ node: _node, children, ...props }) {
    return (
      <a {...props} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  table({ node: _node, children, ...props }) {
    return (
      <div className="markdown-table-wrap">
        <table {...props}>{children}</table>
      </div>
    );
  },
};

const remarkPlugins = [remarkGfm];

// Renders a Markdown section that defaults to a formatted view and switches in place to an editor via the header button.
export function MarkdownSection({
  title,
  fieldKey,
  value,
  placeholder = '暂无内容',
  mono,
  minRows = 6,
  disabled,
  ariaLabel,
  before,
  after,
  onSave,
  onDirtyChange,
  onEditingChange,
}: {
  title: string;
  fieldKey: string;
  value: string;
  placeholder?: string;
  mono?: boolean;
  minRows?: number;
  disabled?: boolean;
  ariaLabel: string;
  before?: ReactNode;
  after?: ReactNode;
  onSave: (next: string) => Promise<void>;
  onDirtyChange?: (key: string, dirty: boolean) => void;
  onEditingChange?: (editing: boolean) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Reset to view mode whenever the section switches to another record.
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

  function startEditing() {
    if (disabled) return;
    setDraft(value);
    setError('');
    setEditing(true);
  }

  function cancelEditing() {
    setDraft(value);
    setError('');
    setEditing(false);
  }

  async function submitEditing() {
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

  const editAction = !editing ? (
    <button type="button" className="text-button prop-section-action" disabled={disabled} onClick={startEditing}>
      编辑
    </button>
  ) : undefined;

  const isEmpty = !value.trim();

  return (
    <PropSection title={title} action={editAction}>
      {before}
      {editing ? (
        <div className="inline-textarea-edit">
          <AutoTextarea
            value={draft}
            onChange={setDraft}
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
              <button type="button" className="secondary" disabled={saving} onClick={cancelEditing}>
                取消
              </button>
              <button type="button" className="primary" disabled={saving} onClick={submitEditing}>
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className={`markdown-view${isEmpty ? ' empty' : ''}`}>
          {isEmpty ? (
            <p className="markdown-empty">{placeholder}</p>
          ) : (
            <ReactMarkdown remarkPlugins={remarkPlugins} components={markdownComponents}>
              {value}
            </ReactMarkdown>
          )}
        </div>
      )}
      {after}
    </PropSection>
  );
}
