import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';

export type ToastTone = 'info' | 'error';

/** Optional button on a toast, e.g. Undo. The toast closes when it is pressed. */
export interface ToastAction {
  label: string;
  onClick: () => void;
}
export type ShowToast = (message: string, tone?: ToastTone, action?: ToastAction) => void;

interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
  action?: ToastAction;
}

const MAX_VISIBLE = 3;

const ToastContext = createContext<ShowToast | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(0);

  const dismiss = useCallback((id: number) => setItems((prev) => prev.filter((item) => item.id !== id)), []);

  // Same timings as the legacy UI: actions stay longest, errors a little longer than plain messages.
  const show = useCallback<ShowToast>(
    (message, tone = 'info', action) => {
      const id = ++nextId.current;
      setItems((prev) => [...prev.slice(-(MAX_VISIBLE - 1)), { id, message, tone, action }]);
      window.setTimeout(() => dismiss(id), action ? 6000 : tone === 'error' ? 4200 : 3500);
    },
    [dismiss],
  );

  return (
    <ToastContext.Provider value={show}>
      {children}
      <div role="status" aria-live="polite" className="pointer-events-none fixed bottom-4 left-1/2 z-[60] flex -translate-x-1/2 flex-col items-center gap-2">
        {items.map((item) => (
          <div
            key={item.id}
            className={`pointer-events-auto animate-toast-in flex items-center gap-3 rounded-md px-4 py-2 text-13 shadow-toast ${item.tone === 'error' ? 'bg-danger text-canvas' : 'bg-solid text-on-solid'}`}
          >
            <span>{item.message}</span>
            {item.action && (
              <button
                type="button"
                onClick={() => {
                  dismiss(item.id);
                  item.action?.onClick();
                }}
                className="cursor-pointer rounded-xs font-semibold underline underline-offset-2"
              >
                {item.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/** `const toast = useToast(); toast('Pinned 1 session');` Errors use tone 'error'. Needs ToastProvider above it. */
export function useToast(): ShowToast {
  const show = useContext(ToastContext);
  if (!show) throw new Error('useToast must be used inside ToastProvider');
  return show;
}
