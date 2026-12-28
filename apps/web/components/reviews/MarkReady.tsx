"use client";

import { Eye } from "lucide-react";
import { markReadyForReview } from "@/app/(app)/reviews/actions";
import { useAction } from "@/components/forms";
import { useToast } from "@/components/Toast";
import { Unavailable } from "@/components/Unavailable";

/** What "Mark ready for review" needs to know about one agent pull request (the stack table and the review inbox). */
export type ReadyState = {
  id: string;
  /** A request is with the worker: the host hasn't answered yet. */
  pending: boolean;
  /** Why the host refused the last request. */
  error: string | null;
};

/**
 * "Mark ready for review" on one draft pull request (gustwork#204).
 * Only that one leaves draft. `denied` is why this person can't (no "Hand off to agents").
 * `what` is the tooltip: what marking it ready does on this code host.
 */
export function MarkReady({ pr, denied, what }: { pr: ReadyState; denied: string | null; what: string }) {
  const { run, pending } = useAction();
  const toast = useToast();
  const label = (
    <>
      <Eye size={14} strokeWidth={2.25} aria-hidden /> Mark ready for review
    </>
  );
  if (pr.pending) {
    return (
      <span className="dim" role="status">
        Marking ready…
      </span>
    );
  }
  return (
    <>
      {denied ? (
        <Unavailable reason={denied} className="btn btn-md">
          {label}
        </Unavailable>
      ) : (
        <button
          type="button"
          className="btn btn-md"
          disabled={pending}
          aria-busy={pending || undefined}
          title={what}
          onClick={() =>
            run(async () => {
              const r = await markReadyForReview(pr.id);
              if (r.ok) toast(r.data.pending ? "Still marking it ready. This page updates when it is done." : "Marked ready for review");
              return r;
            })
          }
        >
          {pending ? "Marking ready…" : label}
        </button>
      )}
      {pr.error && (
        <span className="ready-error text-bad" role="alert">
          Couldn&apos;t mark it ready: {pr.error}
        </span>
      )}
    </>
  );
}
