"use client";

import { HOLD_KIND_LABEL, HOLD_KINDS, MAX_HOLD_REASON, type HoldKind } from "@gustwork/core/holds";
import { useState } from "react";
import { FormDialog } from "@/components/Dialog";
import { placeLegalHold } from "./actions";

/**
 * "Place a legal hold" on Admin → Data (gustwork#223): what to
 * hold (a workspace, a session by its link, or a person), and why. One dialog, its fields follow the kind.
 */
export function PlaceHoldDialog({ workspaces, people, unavailable }: { workspaces: { id: string; name: string }[]; people: { id: string; name: string }[]; unavailable: string | null }) {
  const [kind, setKind] = useState<HoldKind>("workspace");
  return (
    <FormDialog
      trigger="Place a legal hold"
      triggerClassName="btn btn-md"
      unavailable={unavailable}
      title="Place a legal hold"
      description="Held data is skipped by the nightly purge and can't be deleted or erased until you release the hold."
      submitLabel="Place hold"
      pendingLabel="Placing…"
      successMessage="Legal hold placed"
      action={placeLegalHold}
      onSuccess={() => setKind("workspace")}
    >
      <fieldset className="field choice">
        <legend>Hold</legend>
        {HOLD_KINDS.map((k) => (
          <label key={k} className="choice-row">
            <input type="radio" name="kind" value={k} checked={kind === k} onChange={() => setKind(k)} />
            <span>
              <strong>{HOLD_KIND_LABEL[k]}</strong>
              <span className="hint" style={{ display: "block" }}>
                {k === "workspace" ? "Everything in it: sessions, plans, messages and runs." : k === "session" ? "One session with its plans, messages and runs." : "The sessions and runs they started and the messages they wrote, in every workspace."}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      {kind === "workspace" && (
        <label className="field">
          Workspace
          <select name="workspaceId" className="select" required defaultValue="">
            <option value="" disabled>
              Choose a workspace
            </option>
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {kind === "session" && (
        <label className="field">
          Session link
          <input name="session" className="input" required placeholder="https://…/w/…/s/…" autoComplete="off" spellCheck={false} aria-describedby="hold-session-hint" />
          <span className="hint" id="hold-session-hint">
            Copy it from the session&apos;s ⋯ menu, or paste its ID.
          </span>
        </label>
      )}
      {kind === "person" && (
        <label className="field">
          Person
          <select name="userId" className="select" required defaultValue="">
            <option value="" disabled>
              Choose a person
            </option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="field">
        Reason
        <textarea name="reason" className="textarea" rows={3} required maxLength={MAX_HOLD_REASON} placeholder="Case 2026-14: contract dispute with Northwind" aria-describedby="hold-reason-hint" />
        <span className="hint" id="hold-reason-hint">
          Shown wherever a delete is refused because of this hold, and in the audit log.
        </span>
      </label>
    </FormDialog>
  );
}
