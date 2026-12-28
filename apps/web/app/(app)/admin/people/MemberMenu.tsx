"use client";

import { Ellipsis } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { RemoveDialog, type RemoveDialogHandle } from "./RemoveDialog";
import { ActionForm, type FormAction } from "@/components/forms";

/**
 * The ⋯ menu on a member row: Change role, Manage teams, Sign out everywhere, Remove from organization.
 * Items the current person can't use stay visible and say why.
 */
export function MemberMenu(props: {
  userId: string;
  name: string;
  running: number;
  /** Null when allowed, else why not ("Transfer ownership first"). */
  noChange: string | null;
  noRemove: string | null;
  removeAction: FormAction | null;
  /** Ends all of this person's sessions; null when the current person may not (same rules as Change role). */
  signOutAction: FormAction | null;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const dialog = useRef<RemoveDialogHandle>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  const page = `/admin/people/members/${props.userId}`;
  const disabled = (label: string, reason: string) => (
    <div className="menu-item" role="menuitem" aria-disabled="true" title={reason} style={{ display: "grid", gap: 2, cursor: "default", color: "var(--text-4)" }}>
      {label}
      <span className="faint" style={{ fontSize: 12, fontWeight: 400 }}>
        {reason}
      </span>
    </div>
  );
  return (
    <div className="menu-wrap" ref={wrap}>
      <button type="button" className="btn btn-ghost btn-icon" aria-label={`Actions for ${props.name}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Ellipsis size={16} />
      </button>
      {open && (
        <div className="menu menu-right" role="menu">
          {props.noChange ? (
            disabled("Change role", props.noChange)
          ) : (
            <Link href={`${page}#role`} className="menu-item" role="menuitem">
              Change role
            </Link>
          )}
          {props.noChange ? (
            disabled("Manage teams", props.noChange)
          ) : (
            <Link href={`${page}#teams`} className="menu-item" role="menuitem">
              Manage teams
            </Link>
          )}
          {props.signOutAction ? (
            <ActionForm action={props.signOutAction} success={`${props.name} is signed out everywhere`} onSuccess={() => setOpen(false)}>
              <button className="menu-item" role="menuitem">
                Sign out everywhere
              </button>
            </ActionForm>
          ) : (
            disabled("Sign out everywhere", props.noChange ?? "Not available")
          )}
          {props.noRemove || !props.removeAction ? (
            disabled("Remove from organization", props.noRemove ?? "Not available")
          ) : (
            <button
              type="button"
              className="menu-item"
              role="menuitem"
              style={{ color: "var(--bad-fg)" }}
              onClick={() => {
                setOpen(false);
                dialog.current?.open();
              }}
            >
              Remove from organization
            </button>
          )}
        </div>
      )}
      {props.removeAction && <RemoveDialog ref={dialog} name={props.name} running={props.running} action={props.removeAction} />}
    </div>
  );
}
