"use client";

import { useAction } from "@/components/forms";
import { useToast } from "@/components/Toast";
import type { ActionResult } from "@/lib/result";

/** "Remove" a guest team: reversible, so it acts at once and offers Undo, which adds it back as it was. */
export function RemoveGuestButton({
  team,
  guest,
  remove,
  restore,
}: {
  team: string;
  guest: { teamId: string; level: string; paths: string };
  remove: () => Promise<ActionResult<any> | void>;
  restore: (fd: FormData) => Promise<ActionResult<any> | void>;
}) {
  const toast = useToast();
  const { run, pending } = useAction();
  const undo = () => {
    const fd = new FormData();
    fd.set("teamId", guest.teamId);
    fd.set("level", guest.level);
    fd.set("paths", guest.paths);
    void restore(fd);
  };
  return (
    <button
      type="button"
      className="btn"
      disabled={pending}
      aria-busy={pending || undefined}
      aria-label={`Remove ${team}`}
      onClick={() => run(() => remove(), { onSuccess: () => toast(`${team} removed: its members no longer see this workspace`, { action: { label: "Undo", onClick: undo } }) })}
    >
      Remove
    </button>
  );
}
