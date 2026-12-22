import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { X, AlertTriangle, Info, CheckCircle2 } from 'lucide-react';

export type ToastLevel = 'info' | 'success' | 'error';
type Toast = { id: number; message: string; level: ToastLevel; action?: { label: string; onClick: () => void }; sticky?: boolean };
type Ctx = { notify: (message: string, level?: ToastLevel, action?: Toast['action']) => void };
const ToastContext = createContext<Ctx>({ notify: () => {} });
export const useToast = () => useContext(ToastContext);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const notify = useCallback((message: string, level: ToastLevel = 'info', action?: Toast['action']) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.filter((x) => x.message !== message).slice(-3), { id, message, level, action, sticky: Boolean(action) }]);
    if (!action) setTimeout(() => dismiss(id), level === 'error' ? 9000 : 5000);
  }, [dismiss]);
  const value = useMemo(() => ({ notify }), [notify]);
  const Icon = { info: Info, success: CheckCircle2, error: AlertTriangle };
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex flex-col items-center gap-2 px-4 sm:items-end sm:pr-6" aria-live="polite">
        {toasts.map((t) => {
          const I = Icon[t.level];
          return (
            <div key={t.id} className="fade-up card pointer-events-auto flex max-w-md items-start gap-2.5 px-3.5 py-2.5 text-sm" style={{ borderColor: t.level === 'error' ? 'var(--danger)' : undefined }}>
              <I size={16} className="mt-0.5 shrink-0" style={{ color: t.level === 'error' ? 'var(--danger)' : t.level === 'success' ? 'var(--ok)' : 'var(--accent)' }} />
              <div className="min-w-0 flex-1 break-words">{t.message}</div>
              {t.action && <button type="button" className="btn btn-primary btn-sm -my-1" onClick={t.action.onClick}>{t.action.label}</button>}
              <button type="button" className="icon-btn -mr-1.5 -mt-1 h-7 w-7" onClick={() => dismiss(t.id)} aria-label="Dismiss"><X size={14} /></button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}
