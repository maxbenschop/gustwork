"use client";

import { useState, useTransition } from "react";
import { CopyButton } from "@/components/CopyButton";
import { ConfirmDialog } from "@/components/Dialog";
import { runAction } from "@/components/forms";
import { useToast } from "@/components/Toast";
import { resendInvite, revokeInvite } from "./actions";

/**
 * Resend issues a new link (the old one stops working) and shows it to copy, since Gustwork
 * keeps only a hash of each link. Revoke turns the link off, after a confirmation.
 */
export function InviteRowActions({ inviteId, email, canRevoke }: { inviteId: string; email: string; canRevoke: boolean }) {
  const [path, setPath] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const toast = useToast();
  const resend = () =>
    start(async () => {
      let next: string | null = null;
      let emailed: boolean | undefined;
      const r = await runAction(async () => {
        const res = await resendInvite(inviteId);
        if (res.ok) ({ path: next, emailed } = res.data);
        return res;
      });
      if (!r.ok) return toast(r.error, { tone: "bad" });
      setPath(next);
      if (emailed === false) toast(`New invite link for ${email} created, but Gustwork couldn't email it. Copy it and send it yourself.`, { tone: "bad" });
      else toast(emailed ? `New invite sent to ${email}. The old link no longer works.` : `New invite link for ${email} created. The old one no longer works.`);
    });
  return (
    <div className="row end" style={{ gap: 4 }}>
      {path ? (
        <CopyButton text={path} className="btn btn-ghost" announce={`Invite link for ${email} copied`} />
      ) : (
        <button type="button" className="btn btn-ghost" disabled={pending} aria-busy={pending || undefined} onClick={resend}>
          {pending ? "Resending…" : "Resend"}
        </button>
      )}
      {canRevoke && (
        <ConfirmDialog
          trigger="Revoke"
          triggerClassName="btn btn-ghost btn-danger-quiet"
          title={`Revoke the invitation for ${email}?`}
          consequences={<p>The invite link sent to {email} stops working at once. You can invite them again later.</p>}
          confirmLabel="Revoke invitation"
          pendingLabel="Revoking…"
          successMessage={`Invitation for ${email} revoked`}
          action={() => revokeInvite(inviteId)}
        />
      )}
    </div>
  );
}
