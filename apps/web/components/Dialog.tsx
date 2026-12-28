"use client";

import { CircleAlert, X } from "lucide-react";
import type { PresenceActivity } from "@gustwork/core/presence";
import { useEffect, useId, useRef, useState, useTransition } from "react";
import { type FormAction, PendingProvider, runAction, SubmitButton } from "./forms";
import { useLive } from "./session/Live";
import { useToast } from "./Toast";
import { Unavailable } from "./Unavailable";

const FOCUSABLE = "input:not([type=hidden]):not([disabled]), textarea:not([disabled]), select:not([disabled])";

/**
 * A trigger button plus a modal form that posts to a server action.
 * The dialog stays open while the action runs and closes only when it succeeds; an error is shown
 * inside the dialog (and on the field it names), so nothing typed is lost. The first field gets focus.
 */
export function FormDialog(props: {
  trigger: React.ReactNode;
  triggerClassName?: string;
  triggerDisabled?: boolean;
  /** Set when the current person may not use this: the trigger is shown unavailable with this reason. */
  unavailable?: string | null;
  title: string;
  description?: React.ReactNode;
  submitLabel: string;
  /** Label while saving, e.g. "Creating…". Defaults to the submit label. */
  pendingLabel?: string;
  /** Toast after a successful save. */
  successMessage?: string;
  /** Style the submit button as destructive. */
  danger?: boolean;
  /** Shown above the fields, e.g. why the form can't be submitted yet. */
  notice?: React.ReactNode;
  /** Disables submit; pair with `submitDescribedBy` pointing at the notice that says why. */
  submitDisabled?: boolean;
  submitDescribedBy?: string;
  /** Open the dialog on first render (e.g. from a ?new= link). */
  defaultOpen?: boolean;
  action: FormAction;
  onSuccess?: () => void;
  /** In a session: what others see you doing while this dialog is open ("Ana is handing off this plan"). */
  activity?: PresenceActivity;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [pending, start] = useTransition();
  const busy = useRef(false);
  const titleId = useId();
  const descId = useId();
  const errId = useId();
  const toast = useToast();
  const { setActivity } = useLive();

  const clearInvalid = () => formRef.current?.querySelectorAll("[aria-invalid]").forEach((el) => el.removeAttribute("aria-invalid"));
  const open = () => {
    setError(null);
    setDirty(false);
    clearInvalid();
    ref.current?.showModal();
    if (props.activity) setActivity(props.activity);
    // Put the cursor in the first field, not on the close button.
    requestAnimationFrame(() => (formRef.current?.querySelector<HTMLElement>("[autofocus]") ?? formRef.current?.querySelector<HTMLElement>(FOCUSABLE))?.focus());
  };
  // Not while saving: an error set inside a closed dialog would never be seen.
  const close = () => {
    if (!busy.current) ref.current?.close();
  };

  useEffect(() => {
    if (props.defaultOpen) open();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.defaultOpen]);

  if (props.unavailable) {
    return (
      <Unavailable reason={props.unavailable} className={props.triggerClassName ?? "btn btn-primary btn-md"}>
        {props.trigger}
      </Unavailable>
    );
  }
  return (
    <>
      <button type="button" className={props.triggerClassName ?? "btn btn-primary btn-md"} disabled={props.triggerDisabled} onClick={open}>
        {props.trigger}
      </button>
      <dialog
        ref={ref}
        className="dialog"
        aria-labelledby={titleId}
        aria-describedby={props.description ? descId : undefined}
        onClose={() => props.activity && setActivity(null)}
        // Escape waits for the save to finish too.
        onCancel={(e) => {
          if (busy.current) e.preventDefault();
        }}
        // A click on the backdrop closes the dialog unless something has been typed.
        onMouseDown={(e) => {
          if (e.target === ref.current && !dirty && !pending) close();
        }}
      >
        <form
          ref={formRef}
          onInput={() => setDirty(true)}
          aria-busy={pending || undefined}
          // Submit through onSubmit, not `action`: React resets a form after its action finishes,
          // which would wipe what was typed when the save reports an error.
          onSubmit={(e) => {
            e.preventDefault();
            if (busy.current) return;
            const fd = new FormData(e.currentTarget, (e.nativeEvent as SubmitEvent).submitter);
            clearInvalid();
            busy.current = true;
            start(async () => {
              const r = await runAction(() => props.action(fd));
              busy.current = false;
              if (!r.ok) {
                setError(r.error);
                // Browsers let a second Escape close a dialog anyway; then the error goes to a toast.
                if (!ref.current?.open) toast(r.error, { tone: "bad" });
                const el = r.field ? formRef.current?.querySelector<HTMLElement>(`[name="${CSS.escape(r.field)}"]`) : null;
                if (el) {
                  el.setAttribute("aria-invalid", "true");
                  el.setAttribute("aria-errormessage", errId);
                  el.focus();
                }
                return;
              }
              setError(null);
              close();
              formRef.current?.reset();
              if (r.warning) toast(r.warning, { tone: "warn" });
              else if (props.successMessage) toast(props.successMessage);
              props.onSuccess?.();
            });
          }}
        >
          <div className="dialog-head">
            <h2 className="dialog-title" id={titleId}>
              {props.title}
            </h2>
            <button type="button" className="btn btn-ghost btn-icon" aria-label="Close" disabled={pending} onClick={close}>
              <X size={16} />
            </button>
          </div>
          <div className="dialog-body">
            {props.notice}
            {props.description && (
              <p className="muted" id={descId}>
                {props.description}
              </p>
            )}
            {error && (
              <div className="form-error" role="alert" id={errId}>
                <CircleAlert size={15} aria-hidden /> <span>{error}</span>
              </div>
            )}
            <PendingProvider value={pending}>{props.children}</PendingProvider>
          </div>
          <div className="dialog-foot">
            <button type="button" className="btn btn-md" disabled={pending} onClick={close}>
              Cancel
            </button>
            <SubmitButton
              className={`btn btn-md ${props.danger ? "btn-danger" : "btn-primary"}`}
              pendingLabel={props.pendingLabel}
              disabled={props.submitDisabled}
              pending={pending}
              aria-describedby={props.submitDescribedBy}
            >
              {props.submitLabel}
            </SubmitButton>
          </div>
        </form>
      </dialog>
    </>
  );
}

/**
 * Confirmation for a destructive action: says what will happen, uses a red button, and for the
 * most serious cases asks the person to type the name first (as GitHub and Vercel do).
 */
export function ConfirmDialog(props: {
  trigger: React.ReactNode;
  triggerClassName?: string;
  unavailable?: string | null;
  title: string;
  /** What will happen, in plain words: what is lost, who is affected. */
  consequences: React.ReactNode;
  confirmLabel: string;
  pendingLabel?: string;
  successMessage?: string;
  /** When set, the confirm button stays disabled until this exact text is typed. */
  typeToConfirm?: string;
  /** Hidden fields sent with the action. */
  fields?: Record<string, string>;
  action: FormAction;
  onSuccess?: () => void;
}) {
  const [typed, setTyped] = useState("");
  return (
    <FormDialog
      trigger={props.trigger}
      triggerClassName={props.triggerClassName ?? "btn btn-md"}
      unavailable={props.unavailable}
      title={props.title}
      submitLabel={props.confirmLabel}
      pendingLabel={props.pendingLabel}
      successMessage={props.successMessage}
      danger
      submitDisabled={!!props.typeToConfirm && typed !== props.typeToConfirm}
      action={props.action}
      onSuccess={() => {
        setTyped("");
        props.onSuccess?.();
      }}
    >
      <div className="prose">{props.consequences}</div>
      {Object.entries(props.fields ?? {}).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      {props.typeToConfirm && (
        <label className="field">
          <span>
            Type <strong className="code">{props.typeToConfirm}</strong> to confirm
          </span>
          <input className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
        </label>
      )}
    </FormDialog>
  );
}
