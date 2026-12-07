import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { InlineTextareaEditor, PropSection, useInlineDraft } from './InlineFields.tsx';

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
  const { editing, draft, setDraft, saving, error, start, cancel, submit } = useInlineDraft({
    fieldKey,
    value,
    disabled,
    onSave,
    onDirtyChange,
    onEditingChange,
  });

  const editAction = !editing ? (
    <button type="button" className="text-button prop-section-action" disabled={disabled} onClick={start}>
      编辑
    </button>
  ) : undefined;

  const isEmpty = !value.trim();

  return (
    <PropSection title={title} action={editAction}>
      {before}
      {editing ? (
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
