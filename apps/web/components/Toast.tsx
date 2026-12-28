"use client";

import { Check, CircleAlert, X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";

type Tone = "ok" | "warn" | "bad";
type ToastAction = { label: string; onClick: () => void };
type Toast = { id: number; message: string; tone: Tone; action?: ToastAction };
/** `onClose` runs once when the toast goes away without its action being used (timed out, dismissed, pushed out). */
type Show = (message: string, opts?: { tone?: Tone; action?: ToastAction; ms?: number; onClose?: () => void }) => void;

const Ctx = createContext<Show>(() => {});

/** Shows a short confirmation or error at the bottom of the screen. Works from anywhere under the provider. */
export function useToast() {
  return useContext(Ctx);
}

/**
 * One always-mounted live region (so screen readers announce every toast), with an optional
 * action such as Undo. Toasts pause while hovered or focused.
 */
export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const next = useRef(1);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const closers = useRef(new Map<number, () => void>());

  /** `acted`: the toast's action was used, so its `onClose` must not run. */
  const dismiss = useCallback((id: number, acted = false) => {
    setItems((xs) => xs.filter((t) => t.id !== id));
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    const close = closers.current.get(id);
    closers.current.delete(id);
    if (close && !acted) close();
  }, []);

  const schedule = useCallback((id: number, ms: number) => {
    clearTimeout(timers.current.get(id));
    timers.current.set(id, setTimeout(() => dismiss(id), ms));
  }, [dismiss]);

  const show: Show = useCallback(
    (message, opts = {}) => {
      const id = next.current++;
      const tone = opts.tone ?? "ok";
      if (opts.onClose) closers.current.set(id, opts.onClose);
      setItems((xs) => {
        // Only three toasts at a time: the oldest goes, and its onClose runs.
        for (const old of xs.slice(0, -2)) queueMicrotask(() => dismiss(old.id));
        return [...xs.slice(-2), { id, message, tone, action: opts.action }];
      });
      schedule(id, opts.ms ?? (opts.action || tone !== "ok" ? 6000 : 3000));
    },
    [schedule, dismiss],
  );

  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  return (
    <Ctx.Provider value={show}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className="toast" data-tone={t.tone} onMouseEnter={() => clearTimeout(timers.current.get(t.id))} onMouseLeave={() => schedule(t.id, 2500)}>
            {t.tone !== "ok" ? <CircleAlert size={15} strokeWidth={2.5} /> : <Check size={15} strokeWidth={2.5} />}
            <span className="grow">{t.message}</span>
            {t.action && (
              <button
                type="button"
                className="toast-action"
                onClick={() => {
                  t.action!.onClick();
                  dismiss(t.id, true);
                }}
              >
                {t.action.label}
              </button>
            )}
            <button type="button" className="toast-close" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}
