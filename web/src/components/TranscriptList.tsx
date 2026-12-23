import type { TranscriptEntry } from '../../../machines/link.ts';
import { formatTranscriptTime } from '../model.ts';
import { MarkdownContent } from './MarkdownContent.tsx';

// Renders a chronological list of conversation entries (owner prompts and agent final replies),
// shared by the topic sessions detail view and the interface runs detail view.
export function TranscriptList({
  entries,
  incomplete = false,
  emptyText = '暂无对话记录',
}: {
  entries: TranscriptEntry[];
  incomplete?: boolean;
  emptyText?: string;
}) {
  if (entries.length === 0) {
    return <p className="detail-empty">{emptyText}</p>;
  }

  return (
    <>
      <ol className="transcript-list">
        {entries.map((entry, index) => (
          <li
            key={`${entry.from}-${entry.at ?? index}-${index}`}
            className={entry.from === 'owner' ? 'transcript-item owner' : 'transcript-item agent'}
          >
            <div className="transcript-meta">
              <span className="transcript-role">{entry.from === 'owner' ? '收到' : '回复'}</span>
              {entry.at && <time dateTime={entry.at}>{formatTranscriptTime(entry.at)}</time>}
            </div>
            {entry.truncated === 'start' && <p className="transcript-truncated">（前面已截断）</p>}
            <MarkdownContent className="transcript-text">{entry.text}</MarkdownContent>
            {entry.truncated === 'end' && <p className="transcript-truncated">（已截断）</p>}
          </li>
        ))}
      </ol>
      {incomplete && <p className="detail-hint">仅显示最近的部分对话记录。</p>}
    </>
  );
}
