"use client";

import { forwardRef, useImperativeHandle, useRef } from "react";
import { ActionForm, SubmitButton, type FormAction } from "@/components/forms";

export interface RemoveDialogHandle {
  open: () => void;
}

/**
 * "Remove from organization": says how many runs are in progress and lets the admin choose
 * whether they finish (default) or are cancelled. Opens with focus on Cancel.
 */
export const RemoveDialog = forwardRef<RemoveDialogHandle, { name: string; running: number; action: FormAction }>(function RemoveDialog(
  { name, running, action },
  handle,
) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useImperativeHandle(handle, () => ({
    open: () => {
      ref.current?.showModal();
      cancelRef.current?.focus();
    },
  }));
  return (
    <dialog ref={ref} className="dialog" aria-label={`Remove ${name}`}>
      <ActionForm action={action} inlineError onSuccess={() => ref.current?.close()}>
        <div className="dialog-head">
          <h2 className="dialog-title">Remove {name}?</h2>
        </div>
        <div className="dialog-body">
          <p>They lose access at once. What they wrote, commented and started stays, with their name on it. You can restore them later from Removed.</p>
          {running > 0 ? (
            <fieldset className="field choice">
              <legend>
                {name} has {running === 1 ? "1 run" : `${running} runs`} in progress.
              </legend>
              <label className="choice-row">
                <input type="radio" name="runs" value="finish" defaultChecked />
                <span>Let running agents finish</span>
              </label>
              <label className="choice-row">
                <input type="radio" name="runs" value="cancel" />
                <span>
                  Cancel their running agents
                  <span className="hint" style={{ display: "block" }}>
                    Queued runs never start. Running agents stop after their current step.
                  </span>
                </span>
              </label>
            </fieldset>
          ) : (
            <input type="hidden" name="runs" value="finish" />
          )}
        </div>
        <div className="dialog-foot">
          <button ref={cancelRef} type="button" className="btn btn-md" autoFocus onClick={() => ref.current?.close()}>
            Cancel
          </button>
          <SubmitButton className="btn btn-md btn-danger" pendingLabel="Removing…">
            Remove from organization
          </SubmitButton>
        </div>
      </ActionForm>
    </dialog>
  );
});

/** A button that opens the remove dialog. */
export function RemoveButton(props: { name: string; running: number; action: FormAction; className?: string; label?: string }) {
  const ref = useRef<RemoveDialogHandle>(null);
  return (
    <>
      <button type="button" className={props.className ?? "btn btn-md"} onClick={() => ref.current?.open()}>
        {props.label ?? "Remove from organization"}
      </button>
      <RemoveDialog ref={ref} name={props.name} running={props.running} action={props.action} />
    </>
  );
}
