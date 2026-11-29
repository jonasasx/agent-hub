import { useEffect, type CSSProperties } from 'react';
import { useStore, type Toast } from '../../store';
import { UpdateBanner } from '../update/UpdateBanner';
import { useT } from '../../i18n';

/** UI review H2: toasts sit at the top right and go away after 4.5 s. */
const TTL_MS = 4500;

function ToastItem({ toast }: { toast: Toast }) {
  const tr = useT();
  const dismiss = useStore(s => s.dismissToast);
  useEffect(() => {
    const t = setTimeout(() => dismiss(toast.id), TTL_MS);
    return () => clearTimeout(t);
  }, [toast.id, dismiss]);
  const close = (
    <button type="button" className="icon-btn" aria-label={tr('workspace.toasts.close')} onClick={() => dismiss(toast.id)}>
      ×
    </button>
  );
  const role = toast.color === 'var(--bad)' ? 'alert' : 'status';
  const style = toast.color ? ({ '--gc': toast.color } as CSSProperties) : undefined;
  // a toast with an action: the title and the text over the full width, the action and «×» in a row below (like the update banner)
  if (toast.action) {
    return (
      <div className="toast has-action" role={role} style={style}>
        <div className="tt">
          <b>{toast.title}</b>
          <span>{toast.text}</span>
        </div>
        <div className="t-acts">
          <button
            type="button"
            className="btn"
            onClick={() => {
              toast.action!.run();
              dismiss(toast.id);
            }}
          >
            {toast.action.label}
          </button>
          {close}
        </div>
      </div>
    );
  }
  return (
    <div className="toast" role={role} style={style}>
      <div className="tt">
        <b>{toast.title}</b>
        <span>{toast.text}</span>
      </div>
      {close}
    </div>
  );
}

export function Toasts() {
  const toasts = useStore(s => s.toasts);
  return (
    <div className="toasts" aria-live="polite">
      {/* change client-versions D5: the new-version banner is pinned first */}
      <UpdateBanner />
      {toasts.map(t => (
        <ToastItem key={t.id} toast={t} />
      ))}
    </div>
  );
}
