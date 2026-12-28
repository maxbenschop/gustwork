"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { ActionForm, SubmitButton, type FormAction } from "@/components/forms";

export interface EditorPermission {
  id: string;
  label: string;
  description: string;
  /** Every permission this one needs, transitively. */
  needs: string[];
  /** False when the editor doesn't hold it: "You can't grant permissions you don't hold." */
  grantable: boolean;
}

export interface EditorProps {
  groups: { id: string; label: string; permissions: EditorPermission[] }[];
  bases: { key: string; label: string; permissions: string[] }[];
  initial: { name: string; description: string; basedOn: string; permissions: string[] };
  submitLabel: string;
  action: FormAction;
}

/**
 * "New role" and "Edit role": name, the role to start from, grouped permission
 * checkboxes with counts, automatic dependencies (announced), and a summary of
 * the changes from the base role.
 */
export function RoleEditor(props: EditorProps) {
  const all = useMemo(() => props.groups.flatMap((g) => g.permissions), [props.groups]);
  const byId = useMemo(() => new Map(all.map((p) => [p.id, p])), [all]);
  const [basedOn, setBasedOn] = useState(props.initial.basedOn);
  const [on, setOn] = useState(() => new Set(props.initial.permissions));
  const [announce, setAnnounce] = useState("");
  const base = props.bases.find((b) => b.key === basedOn)!;
  const label = (id: string) => byId.get(id)?.label ?? id;

  const toggle = (id: string, checked: boolean) => {
    const next = new Set(on);
    let extra: string[];
    if (checked) {
      extra = [id, ...byId.get(id)!.needs].filter((p) => !next.has(p) && p !== id);
      [id, ...extra].forEach((p) => next.add(p));
      setAnnounce(extra.length ? `${label(id)} turned on. Also turned on, because it needs them: ${extra.map(label).join(", ")}.` : "");
    } else {
      extra = all.filter((p) => p.id !== id && next.has(p.id) && p.needs.includes(id)).map((p) => p.id);
      [id, ...extra].forEach((p) => next.delete(p));
      setAnnounce(extra.length ? `${label(id)} turned off. Also turned off, because they need it: ${extra.map(label).join(", ")}.` : "");
    }
    setOn(next);
  };

  const added = all.filter((p) => on.has(p.id) && !base.permissions.includes(p.id)).map((p) => p.label);
  const removed = all.filter((p) => !on.has(p.id) && base.permissions.includes(p.id)).map((p) => p.label);
  const summary = [added.length ? `added ${added.join(", ")}` : "", removed.length ? `removed ${removed.join(", ")}` : ""].filter(Boolean).join("; ");

  return (
    <ActionForm action={props.action} inlineError keepValues className="stack" style={{ gap: 20 }}>
      <div className="row" style={{ gap: 12, alignItems: "start", flexWrap: "wrap" }}>
        <label className="field grow">
          Name
          <input name="name" className="input" required maxLength={60} defaultValue={props.initial.name} placeholder="Release manager" />
        </label>
        <label className="field">
          Start from
          <select
            name="basedOn"
            className="select"
            value={basedOn}
            onChange={(e) => {
              const b = props.bases.find((x) => x.key === e.target.value)!;
              setBasedOn(b.key);
              setOn(new Set(b.permissions));
              setAnnounce(`Permissions reset to ${b.label}.`);
            }}
          >
            {props.bases.map((b) => (
              <option key={b.key} value={b.key}>
                {b.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="field">
        Description
        <input name="description" className="input" maxLength={200} defaultValue={props.initial.description} placeholder="Hands off approved plans and cancels runs. Can't change settings." />
      </label>

      <div className="changes" role="status">
        {summary ? `Changes from ${base.label}: ${summary}.` : `Same permissions as ${base.label}.`}
      </div>
      <p className="sr-only" aria-live="polite">
        {announce}
      </p>

      <div>
        {props.groups.map((g) => {
          const held = g.permissions.filter((p) => on.has(p.id)).length;
          return (
            <fieldset key={g.id} className="perm-group" style={{ border: 0, margin: 0, borderTop: "1px solid var(--border)" }}>
              <legend className="sr-only">
                {g.label}, {held} of {g.permissions.length} on
              </legend>
              <div className="perm-group-head" aria-hidden="true">
                <h3>{g.label}</h3>
                <span className="faint">
                  {held}/{g.permissions.length}
                </span>
              </div>
              {g.permissions.map((p) => (
                <label key={p.id} className="perm-row">
                  <input
                    type="checkbox"
                    name="permissions"
                    value={p.id}
                    checked={on.has(p.id)}
                    disabled={!p.grantable}
                    onChange={(e) => toggle(p.id, e.target.checked)}
                    aria-describedby={`perm-${p.id}`}
                  />
                  <span>
                    <strong>{p.label}</strong>
                    <span id={`perm-${p.id}`} className="hint">
                      {p.grantable ? p.description : `${p.description} You can't grant this because you don't hold it.`}
                      {p.needs.length > 0 && ` Needs ${p.needs.map(label).join(", ")}.`}
                    </span>
                  </span>
                </label>
              ))}
            </fieldset>
          );
        })}
      </div>

      <div className="row" style={{ borderTop: "1px solid var(--border)", paddingTop: 16 }}>
        <SubmitButton pendingLabel="Saving…">{props.submitLabel}</SubmitButton>
        <Link href="/admin/people/roles" className="btn btn-md">
          Cancel
        </Link>
      </div>
    </ActionForm>
  );
}
