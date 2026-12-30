import { useEffect, useState } from 'react';
import type { ConsoleState } from '../../../server/console-state.ts';
import { registrationView } from '../model.ts';
import type { ConsoleApp } from '../model.ts';
import { FeishuDialogShell } from './FeishuDialogShell.tsx';

// Progress of the "add Feishu" flow running in the /connect window. Mounted on every open;
// previousId is the registration that existed before this open and is ignored until a new flow shows up.
// onRetry must open /connect synchronously in the click handler (popup blocking).
type RegistrationDialogProps = {
  registration: ConsoleState['registration'];
  apps: ConsoleApp[];
  previousId?: string;
  onRetry: () => void;
  onDone: () => void;
  onConfigure: () => void;
  onManual: () => void;
  onClose: () => void;
};
export function RegistrationDialog({
  registration,
  apps,
  previousId,
  onRetry,
  onDone,
  onConfigure,
  onManual,
  onClose,
}: RegistrationDialogProps) {
  const [opening, setOpening] = useState(true);
  const [scanning, setScanning] = useState(false);
  const view = registrationView(registration, apps, { opening, previousId, scanning });

  useEffect(() => {
    if (opening && !view.opening) setOpening(false);
  }, [opening, view.opening]);

  const primary = view.link ? (
    <a className="primary connect-primary" href={view.link} target="_blank" rel="noopener noreferrer">
      前往飞书 ↗
    </a>
  ) : view.retry ? (
    <button type="button" className="primary connect-primary" onClick={onRetry}>
      重试
    </button>
  ) : view.done ? (
    <button type="button" className="primary connect-primary" onClick={onDone}>
      完成
    </button>
  ) : view.configure ? (
    <button type="button" className="primary connect-primary" onClick={onConfigure}>
      查看应用
    </button>
  ) : null;

  const footer =
    view.scan || view.manual ? (
      <>
        {view.scan && (
          <button type="button" className="text-button" onClick={() => setScanning((s) => !s)}>
            {view.scanLabel}
          </button>
        )}
        {view.manual && (
          <button type="button" className="text-button" onClick={onManual}>
            手动接入
          </button>
        )}
      </>
    ) : null;

  return (
    <FeishuDialogShell
      title={view.title}
      subtitle={view.subtitle}
      spinner={view.spinner}
      result={view.result as 'success' | 'problem' | null}
      qr={view.qr}
      qrId="registration-qr"
      message={view.message}
      primary={primary}
      footer={footer}
      onClose={onClose}
    />
  );
}
