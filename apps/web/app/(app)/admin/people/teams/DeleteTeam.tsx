"use client";

import { useRef } from "react";
import { ActionForm, SubmitButton, type FormAction } from "@/components/forms";

/** Deleting a team asks where each of its workspaces should go. Opens with focus on Cancel. */
export function DeleteTeam(props: {
  teamName: string;
  workspaces: { id: string; name: string }[];
  otherTeams: { id: string; name: string }[];
  action: FormAction;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        type="button"
        className="btn btn-md"
        onClick={() => {
          ref.current?.showModal();
          cancelRef.current?.focus();
        }}
      >
        Delete team
      </button>
      <dialog ref={ref} className="dialog" aria-label={`Delete ${props.teamName}`}>
        <ActionForm action={props.action} inlineError onSuccess={() => ref.current?.close()}>
          <div className="dialog-head">
            <h2 className="dialog-title">Delete {props.teamName}?</h2>
          </div>
          <div className="dialog-body">
            <p>Its members stay in the organization. They lose access to the team's workspaces unless another of their teams owns them.</p>
            {props.workspaces.length > 0 && (
              <fieldset className="field">
                <legend>Where should its workspaces go?</legend>
                {props.workspaces.map((w) => (
                  <label key={w.id} className="field">
                    {w.name}
                    <select name={`ws:${w.id}`} className="select" defaultValue={props.otherTeams[0]?.id ?? ""}>
                      {props.otherTeams.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                      <option value="">No team (admins only)</option>
                    </select>
                  </label>
                ))}
              </fieldset>
            )}
          </div>
          <div className="dialog-foot">
            <button ref={cancelRef} type="button" className="btn btn-md" onClick={() => ref.current?.close()}>
              Cancel
            </button>
            <SubmitButton className="btn btn-md btn-danger" pendingLabel="Deleting…">
              Delete team
            </SubmitButton>
          </div>
        </ActionForm>
      </dialog>
    </>
  );
}
