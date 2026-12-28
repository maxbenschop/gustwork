"use client";

import { CircleAlert, LoaderCircle } from "lucide-react";
import { createContext, startTransition, useContext, useId, useRef, useState, useTransition } from "react";
import { requestFormReset, useFormStatus } from "react-dom";
import type { ActionFailure, ActionResult } from "@/lib/result";
import { useToast } from "./Toast";

/** A server action as forms call it: it returns an ActionResult (older ones return nothing). */
export type FormAction = (fd: FormData) => Promise<ActionResult<any> | void> | void;

/** `warning`: the action succeeded but has something to say about it (an action returns `{ warning }` as its data). */
type Outcome = { ok: true; warning?: string } | ActionFailure;

const GENERIC = "That didn't work. Try again in a moment.";

/** Calls an action and normalises the outcome, including a thrown error (whose message Next.js hides in production). */
export async function runAction(action: () => Promise<ActionResult<any> | void> | void): Promise<Outcome> {
  try {
    const r = await action();
    if (r && r.ok === false) return r;
    const warning = (r?.data as { warning?: unknown } | undefined)?.warning;
    return typeof warning === "string" && warning ? { ok: true, warning } : { ok: true };
  } catch (e) {
    // An action that redirects rejects its promise with a redirect signal while Next.js navigates: that is a success.
    if (typeof (e as { digest?: unknown })?.digest === "string" && (e as { digest: string }).digest.startsWith("NEXT_REDIRECT")) return { ok: true };
    const msg = e instanceof Error && e.message && !/server components render|digest/i.test(e.message) ? e.message : GENERIC;
    return { ok: false, error: msg };
  }
}

const Pending = createContext<boolean | null>(null);

/** Marks the field an error belongs to and moves focus there. */
function markField(form: HTMLFormElement, field: string | undefined, errId: string) {
  const el = field ? form.querySelector<HTMLElement>(`[name="${CSS.escape(field)}"]`) : null;
  if (!el) return;
  el.setAttribute("aria-invalid", "true");
  el.setAttribute("aria-errormessage", errId);
  el.focus();
}
function clearFields(form: HTMLFormElement) {
  for (const el of form.querySelectorAll("[aria-invalid]")) {
    el.removeAttribute("aria-invalid");
    el.removeAttribute("aria-errormessage");
  }
}

/**
 * A form that posts to a server action and reports the outcome instead of crashing the page.
 * It submits through onSubmit rather than `action`, because React resets a form after its action
 * runs, which would wipe what was typed when the save fails. On success the form resets as it
 * always did; on failure it keeps every value, marks the field at fault and shows the error:
 * above the fields with `inlineError`, otherwise in a toast.
 */
export function ActionForm({
  action,
  success,
  inlineError,
  keepValues,
  confirm,
  onSuccess,
  children,
  ...rest
}: {
  action: FormAction;
  /** Toast shown after a successful save. */
  success?: string;
  /** Show the error above the fields instead of in a toast. Use for forms with several fields. */
  inlineError?: boolean;
  /** Don't reset the fields after a successful save. */
  keepValues?: boolean;
  /** A plain question the browser asks before the action runs. Prefer ConfirmDialog for anything destructive. */
  confirm?: string;
  onSuccess?: () => void;
  children: React.ReactNode;
  ref?: React.Ref<HTMLFormElement>;
} & Omit<React.FormHTMLAttributes<HTMLFormElement>, "action" | "onSubmit" | "children">) {
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const busy = useRef(false);
  const errId = useId();
  const toast = useToast();

  return (
    <form
      {...rest}
      aria-busy={pending || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        if (busy.current) return;
        const form = e.currentTarget;
        if (confirm && !window.confirm(confirm)) return;
        const fd = new FormData(form, (e.nativeEvent as SubmitEvent).submitter);
        clearFields(form);
        busy.current = true;
        start(async () => {
          const r = await runAction(() => action(fd));
          busy.current = false;
          if (!r.ok) {
            if (inlineError) setError(r.error);
            else toast(r.error, { tone: "bad" });
            markField(form, r.field, errId);
            return;
          }
          setError(null);
          // After an await React no longer knows this is a transition, so say so again.
          if (!keepValues) startTransition(() => requestFormReset(form));
          if (success) toast(success);
          onSuccess?.();
        });
      }}
    >
      {error && (
        <div className="form-error" role="alert" id={errId}>
          <CircleAlert size={15} aria-hidden /> <span>{error}</span>
        </div>
      )}
      <Pending.Provider value={pending}>{children}</Pending.Provider>
    </form>
  );
}

/**
 * A submit button that shows it is working: disabled with a spinner while its form's action runs,
 * so a second click can't send the form twice. Works in an ActionForm, a FormDialog and a plain form.
 */
export function SubmitButton({
  children,
  pendingLabel,
  className = "btn btn-md btn-primary",
  disabled,
  pending: pendingProp,
  ...rest
}: { children: React.ReactNode; pendingLabel?: React.ReactNode; className?: string; disabled?: boolean; pending?: boolean } & Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  "type" | "className" | "disabled"
>) {
  const status = useFormStatus();
  const fromForm = useContext(Pending);
  const pending = pendingProp ?? fromForm ?? status.pending;
  return (
    <button type="submit" className={className} disabled={disabled || pending} aria-busy={pending || undefined} {...rest}>
      {pending && <LoaderCircle size={14} className="spin" aria-hidden />}
      {pending ? (pendingLabel ?? children) : children}
    </button>
  );
}

/** Lets a FormDialog share its pending state with SubmitButton. */
export const PendingProvider = Pending.Provider;

/** Runs an action from a click handler (not a form): pending state, and a toast when it fails. */
export function useAction() {
  const toast = useToast();
  const [pending, start] = useTransition();
  const run = (action: () => Promise<ActionResult<any> | void> | void, opts: { success?: string; onSuccess?: () => void; onError?: (error: string) => void } = {}) =>
    start(async () => {
      const r = await runAction(action);
      if (r.ok) {
        if (opts.success) toast(opts.success);
        opts.onSuccess?.();
      } else if (opts.onError) opts.onError(r.error);
      else toast(r.error, { tone: "bad" });
    });
  return { run, pending };
}

/** The value of a successful action, or throws its message: for client code that awaits an action in try/catch. */
export function unwrap<T>(r: ActionResult<T>): T {
  if (!r.ok) throw new Error(r.error);
  return r.data;
}
