import type { ReactNode } from 'react';
import { parseSkillMarkdownFrontmatter } from '../frontmatter.ts';
import { Icon } from './Icon.tsx';
import { InlineTextareaEditor, PropSection, useInlineDraft } from './InlineFields.tsx';
import { MarkdownContent } from './MarkdownContent.tsx';

// Collapsible card displaying top-level frontmatter key-value pairs above the rendered Markdown body.
function MetadataPanel({ meta }: { meta: Array<[string, string]> }) {
  return (
    <details className="markdown-meta" open>
      <summary className="markdown-meta-summary">
        <span>{`Metadata (${meta.length})`}</span>
        <span className="markdown-meta-chevron">
          <Icon name="chevron-down" />
        </span>
      </summary>
      <dl className="markdown-meta-list">
        {meta.map(([key, value], index) => (
          <div key={`${key}-${index}`} className="markdown-meta-row">
            <dt className="markdown-meta-key">{key}</dt>
            <dd className="markdown-meta-value">{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

// Renders a Markdown section that defaults to a formatted view and switches in place to an editor via the header button.
export function MarkdownSection({
  title,
  fieldKey,
  value,
  placeholder = '暂无内容',
  mono,
  minRows = 6,
  frontmatter = true,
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
  frontmatter?: boolean;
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
  const { meta, body } = isEmpty
    ? { meta: [], body: '' }
    : frontmatter
      ? parseSkillMarkdownFrontmatter(value)
      : { meta: [], body: value };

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
            <>
              {meta.length > 0 && <MetadataPanel meta={meta} />}
              {body.trim() && <MarkdownContent>{body}</MarkdownContent>}
            </>
          )}
        </div>
      )}
      {after}
    </PropSection>
  );
}
