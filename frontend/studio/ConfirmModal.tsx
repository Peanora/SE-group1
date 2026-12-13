import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'primary';
}

export function useConfirmDialog() {
  const [state, setState] = useState<ConfirmOptions | null>(null);
  const resolverRef = useRef<((accepted: boolean) => void) | null>(null);

  const confirm = useCallback((options: ConfirmOptions) => new Promise<boolean>(resolve => {
    resolverRef.current?.(false);
    resolverRef.current = resolve;
    setState(options);
  }), []);

  const settle = useCallback((accepted: boolean) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setState(null);
    resolve?.(accepted);
  }, []);

  return { confirmState: state, confirm, settleConfirm: settle };
}

export function ConfirmModal({
  options,
  onResolve,
}: {
  options: ConfirmOptions | null;
  onResolve: (accepted: boolean) => void;
}) {
  useEffect(() => {
    if (!options) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onResolve(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [options, onResolve]);

  if (!options) return null;
  const isDanger = options.tone !== 'primary';

  return (
    <div
      className="st-modal-backdrop"
      role="presentation"
      onClick={e => { if (e.target === e.currentTarget) onResolve(false); }}
    >
      <div
        className="st-modal tf-confirm-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="tf-confirm-title"
        aria-describedby="tf-confirm-desc"
        data-testid="confirm-modal"
      >
        <div className="st-modal-head">
          <div className="st-modal-title">
            <AlertTriangle size={17} className={isDanger ? 'tf-text-fail' : 'tf-text-accent'} />
            <h2 id="tf-confirm-title">{options.title}</h2>
          </div>
          <button type="button" className="st-icon-btn" onClick={() => onResolve(false)} aria-label="关闭">
            <X size={16} />
          </button>
        </div>
        <div className="st-modal-body">
          <p id="tf-confirm-desc" className="tf-confirm-desc">{options.message}</p>
        </div>
        <div className="st-modal-foot">
          <button
            type="button"
            className="st-btn st-btn-ghost"
            data-testid="confirm-modal-cancel"
            onClick={() => onResolve(false)}
          >
            {options.cancelLabel || '取消'}
          </button>
          <button
            type="button"
            className={`st-btn ${isDanger ? 'st-btn-danger' : 'st-btn-primary'}`}
            data-testid="confirm-modal-accept"
            onClick={() => onResolve(true)}
          >
            {options.confirmLabel || '确认'}
          </button>
        </div>
      </div>
    </div>
  );
}
