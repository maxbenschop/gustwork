"use client";

import { useState } from "react";
import { editQueuedMessage, removeQueuedMessage } from "@/app/actions";
import { Avatar } from "../Avatar";
import { ActionForm, SubmitButton, useAction } from "../forms";

/**
 * A message waiting for the agent to finish its current turn. Its author can
 * still edit or remove it; everyone else sees it waiting, with its author.
 */
export function QueuedMessage(props: { id: string; content: string; author: { id: string; name: string } | null; mine: boolean; editable: boolean }) {
  const [editing, setEditing] = useState(false);
  const { run, pending } = useAction();

  return (
    <div className="msg-queued">
      <div className="msg-meta">
        {props.author && <Avatar id={props.author.id} name={props.author.name} size={20} />}
        <strong>{props.mine ? "You" : (props.author?.name ?? "Someone")}</strong>
        <span>Queued. Sends when the agent finishes this step.</span>
      </div>
      {editing ? (
        <ActionForm action={editQueuedMessage.bind(null, props.id)} onSuccess={() => setEditing(false)} className="stack" style={{ gap: 8 }}>
          <textarea name="question" required defaultValue={props.content} className="textarea" aria-label="Edit queued message" autoFocus />
          <div className="row end">
            <button type="button" className="btn" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <SubmitButton className="btn btn-primary">Save</SubmitButton>
          </div>
        </ActionForm>
      ) : (
        <div className="msg-queued-body">{props.content}</div>
      )}
      {props.mine && props.editable && !editing && (
        <div className="row end" style={{ gap: 6 }}>
          <button type="button" className="btn btn-ghost" onClick={() => setEditing(true)} disabled={pending}>
            Edit
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => run(() => removeQueuedMessage(props.id), { success: "Queued message removed" })} disabled={pending}>
            Remove
          </button>
        </div>
      )}
    </div>
  );
}
