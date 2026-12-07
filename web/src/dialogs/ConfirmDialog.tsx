import { useState } from 'react';
import { CloseButton, Dialog } from '../components/Dialog.tsx';

// What a page passes to App to ask for confirmation before a destructive action.
// onConfirm resolves after the action finishes; rejections are forwarded to onError after closing.
export type ConfirmRequest = {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
};

export function ConfirmDialog({
  request,
  onClose,
  onError,
}: {
  request: ConfirmRequest;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);

  async function confirm() {
    setBusy(true);
    try {
      await request.onConfirm();
      onClose();
    } catch (e) {
      onClose();
      onError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open className="confirm-dialog" onClose={onClose}>
      <div className="dialog-body">
        <div className="dialog-head">
          <h2>{request.title}</h2>
          <CloseButton onClick={onClose} />
        </div>
        <p className="confirm-body">{request.body}</p>
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className={request.danger === false ? 'primary' : 'primary danger-action'}
            disabled={busy}
            onClick={confirm}
          >
            {request.confirmLabel}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
