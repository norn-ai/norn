import type { MouseEvent, ReactNode, RefObject } from 'react';
import { Icon } from './Icon.tsx';

// Shared master-detail shell: a scrollable list column on the left and a full-height detail/editor area on the right.
export function MasterDetail({
  title,
  createLabel,
  onCreate,
  extraActions,
  filters,
  list,
  listEmpty,
  listRef,
  onListScroll,
  detail,
}: {
  title: string;
  createLabel?: string;
  onCreate?: () => void;
  extraActions?: ReactNode;
  filters?: ReactNode;
  list: ReactNode;
  listEmpty?: ReactNode;
  listRef?: RefObject<HTMLDivElement | null>;
  onListScroll?: () => void;
  detail: ReactNode;
}) {
  return (
    <div className="md-layout">
      <section className="md-list" aria-label={`${title}列表`}>
        <div className="md-list-head">
          <h1>{title}</h1>
          <div className="md-list-actions">
            {extraActions}
            {createLabel && onCreate && (
              <button
                type="button"
                className="icon md-create-btn"
                aria-label={createLabel}
                title={createLabel}
                onClick={onCreate}
              >
                <Icon name="plus" />
              </button>
            )}
          </div>
        </div>
        {filters && <div className="md-list-filters">{filters}</div>}
        <div className="md-items" ref={listRef} onScroll={onListScroll}>
          {listEmpty ?? list}
        </div>
      </section>
      <section className="md-detail">{detail}</section>
    </div>
  );
}

// A single two-line selectable item in the master list.
export function MasterItem({
  active,
  muted,
  problem,
  onClick,
  icon,
  title,
  badge,
  meta,
  aside,
  summary,
  dataRootId,
}: {
  active: boolean;
  muted?: boolean;
  problem?: boolean;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  icon?: ReactNode;
  title: ReactNode;
  badge?: ReactNode;
  meta?: ReactNode;
  aside?: ReactNode;
  summary?: ReactNode;
  dataRootId?: string;
}) {
  const classes = ['md-item', active && 'active', muted && 'md-item--muted', problem && 'md-item--problem']
    .filter(Boolean)
    .join(' ');
  return (
    <button
      type="button"
      className={classes}
      aria-current={active ? 'true' : undefined}
      data-root-id={dataRootId}
      onClick={onClick}
    >
      {icon && <span className="md-item-icon">{icon}</span>}
      <span className="md-item-body">
        <span className="md-item-row">
          <span className="md-item-title">{title}</span>
          {badge}
        </span>
        {(meta || aside) && (
          <span className="md-item-sub">
            <span className="md-item-meta">{meta}</span>
            {aside && <span className="md-item-aside">{aside}</span>}
          </span>
        )}
        {summary && <span className="md-item-summary">{summary}</span>}
      </span>
    </button>
  );
}

// Sticky top bar of the detail pane: title on the left, status and compact icon actions on the right.
export function DetailHeader({
  icon,
  title,
  subtitle,
  badge,
  actions,
}: {
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="md-detail-head">
      <div className="md-detail-title-wrap">
        {icon && <span className="md-detail-icon">{icon}</span>}
        <div className="md-detail-titles">
          <div className="md-detail-title-row">
            <h2>{title}</h2>
            {badge}
          </div>
          {subtitle && <div className="md-detail-subtitle">{subtitle}</div>}
        </div>
      </div>
      {actions && <div className="md-detail-actions">{actions}</div>}
    </header>
  );
}

// Bottom action bar used only when creating a new record inline.
export function CreateFooter({
  canCreate,
  busy,
  error,
  createLabel = '创建',
  onCancel,
  onCreate,
}: {
  canCreate: boolean;
  busy: boolean;
  error: string;
  createLabel?: string;
  onCancel: () => void;
  onCreate: () => void;
}) {
  return (
    <div className="md-create-bar">
      <span className="md-create-error" role={error ? 'alert' : undefined}>
        {error}
      </span>
      <div className="md-create-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          取消
        </button>
        <button type="button" className="primary" disabled={!canCreate || busy} onClick={onCreate}>
          {createLabel}
        </button>
      </div>
    </div>
  );
}
