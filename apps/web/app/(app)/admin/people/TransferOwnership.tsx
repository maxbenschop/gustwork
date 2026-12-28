"use client";

import { useId, useRef, useState } from "react";
import { ActionForm, SubmitButton, type FormAction } from "@/components/forms";

/** Owner only: choose an Admin, then type the organization's name to confirm. Opens with focus on Cancel. */
export function TransferOwnership({ orgName, candidates, action }: { orgName: string; candidates: { id: string; name: string; denied: string | null }[]; action: FormAction }) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [typed, setTyped] = useState("");
  const id = useId();
  const allowed = candidates.filter((c) => !c.denied);
  if (allowed.length === 0) return <p className="muted">There are no Admins yet. Make someone an Admin first.</p>;
  return (
    <>
      <div>
        <button
          type="button"
          className="btn btn-md"
          onClick={() => {
            ref.current?.showModal();
            cancelRef.current?.focus();
          }}
        >
          Transfer ownership
        </button>
      </div>
      <dialog ref={ref} className="dialog" aria-labelledby={`${id}-t`} onClose={() => setTyped("")}>
        <ActionForm action={action} inlineError onSuccess={() => ref.current?.close()}>
          <div className="dialog-head">
            <h2 className="dialog-title" id={`${id}-t`}>
              Transfer ownership
            </h2>
          </div>
          <div className="dialog-body">
            <p>The new owner gets sign-in settings and can transfer ownership again. You become an Admin.</p>
            <label className="field">
              New owner
              <select name="userId" className="select" required>
                {allowed.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <span className="hint">Only Admins can become the owner.</span>
            </label>
            <label className="field">
              Type {orgName} to confirm
              <input name="confirm" className="input" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
            </label>
          </div>
          <div className="dialog-foot">
            <button ref={cancelRef} type="button" className="btn btn-md" onClick={() => ref.current?.close()}>
              Cancel
            </button>
            <SubmitButton className="btn btn-md btn-danger" pendingLabel="Transferring…" disabled={typed !== orgName}>
              Transfer ownership
            </SubmitButton>
          </div>
        </ActionForm>
      </dialog>
    </>
  );
}
