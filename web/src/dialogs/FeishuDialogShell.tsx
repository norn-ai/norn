import type { ReactNode } from 'react';
import { CloseButton, Dialog } from '../components/Dialog.tsx';

// Shared layout for Feishu QR/link confirmation dialogs (app registration, permission grant, owner login).
export function FeishuDialogShell({
  title,
  subtitle,
  spinner,
  result,
  qr,
  qrId,
  message,
  hint,
  primary,
  footer,
  onClose,
}: {
  title: string;
  subtitle?: string;
  spinner?: boolean;
  result?: 'success' | 'problem' | null;
  qr?: string | null;
  qrId?: string;
  message: string;
  hint?: string;
  primary?: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
}) {
  return (
    <Dialog open onClose={onClose} className="connect-dialog">
      <div className="dialog-body">
        <CloseButton className="icon dialog-close" onClick={onClose} />
        <div className="feishu-mark" aria-hidden="true">
          <svg>
            <use href="#i-feishu" />
          </svg>
        </div>
        <h2>{title}</h2>
        {subtitle && <p className="connect-subtitle">{subtitle}</p>}
        <div className="connect-visual">
          {spinner && <span className="spinner" />}
          {result && (
            <span className={result === 'success' ? 'result-icon success' : 'result-icon'}>
              {result === 'success' ? '✓' : '!'}
            </span>
          )}
          {qr && (
            <div className="qr">
              <img id={qrId} className="qr-image" src={qr} alt="飞书扫码" width="220" height="220" />
            </div>
          )}
        </div>
        <p className="connect-status" aria-live="polite">
          {message}
        </p>
        {hint && <p className="connect-hint">{hint}</p>}
        {primary}
        {footer && <div className="connect-footer">{footer}</div>}
      </div>
    </Dialog>
  );
}
