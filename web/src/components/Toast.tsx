import { useEffect } from 'react';
import { Icon } from './Icon.tsx';

// A toast: its text, tone (info or error), and an id that makes a toast of the same text new.
export type ToastTone = 'info' | 'error';
export type ToastMessage = { text: string; id: number; tone?: ToastTone };

// toast: { text, id, tone } or null. A new toast replaces the current one and restarts the 6.5s timer.
// Error toasts use alert styling and offer a manual dismiss button.
export function Toast({ toast, onExpire }: { toast: ToastMessage | null; onExpire: () => void }) {
  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(onExpire, 6500);
    return () => clearTimeout(timer);
  }, [toast, onExpire]);

  const isError = toast?.tone === 'error';
  const className = toast ? (isError ? 'toast toast--error' : 'toast') : 'toast hidden';

  return (
    <div className={className} role={isError ? 'alert' : 'status'}>
      <span className="toast-text">{toast?.text}</span>
      {isError && (
        <button type="button" className="icon toast-close" aria-label="关闭提示" onClick={onExpire}>
          <Icon name="close" />
        </button>
      )}
    </div>
  );
}
