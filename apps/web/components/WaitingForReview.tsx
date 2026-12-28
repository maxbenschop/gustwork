import { REVIEW_CAP_NEXT } from "@gustwork/core";
import type { WaitingView } from "@gustwork/db";
import { startHandoffAnyway } from "@/app/actions";
import { FormDialog } from "@/components/Dialog";

/** How many of the pull requests in the way the notice links to; the rest are summed up. */
const SHOWN = 5;

/**
 * A hand-off waiting for review capacity (gustwork#214), on its session and its run page: why it waits,
 * the agent pull requests whose review frees a slot, and "Start anyway" for people allowed to skip the cap.
 * `denied` is why this person can't start it anyway, if they can't.
 */
export function WaitingForReview({ runId, view, denied, compact = false }: { runId: string; view: WaitingView; denied: string | null; compact?: boolean }) {
  const shown = view.prs.slice(0, SHOWN);
  const more = view.prs.length - shown.length;
  return (
    <div className="banner" data-tone="warn" role="status" style={compact ? { margin: "4px 0 12px" } : undefined}>
      <div className="stack" style={{ gap: 6, minWidth: 0 }}>
        <p>
          <strong>{view.reason}</strong>
          {REVIEW_CAP_NEXT}
        </p>
        {shown.length > 0 && (
          <ul className="plain-list" aria-label="Agent pull requests awaiting review">
            {shown.map((pr) => (
              <li key={pr.url} className="truncate">
                <a href={pr.url} className="link" target="_blank" rel="noreferrer">
                  {pr.repo}#{pr.number}
                </a>{" "}
                {pr.title}
              </li>
            ))}
            {more > 0 && <li>and {more} more in the review inbox</li>}
          </ul>
        )}
        <div className="row">
          <FormDialog
            trigger="Start anyway"
            triggerClassName="btn btn-md"
            unavailable={denied}
            title="Start this hand-off now?"
            description="It starts over the review cap, adding to the pull requests waiting for review. Your reason goes to the audit log and this session."
            submitLabel="Start anyway"
            pendingLabel="Starting…"
            successMessage="Hand-off started"
            action={startHandoffAnyway.bind(null, runId)}
          >
            <label className="field">
              Why can&apos;t it wait?
              <textarea name="reason" className="textarea" rows={3} required maxLength={1000} placeholder="Fix for a production incident" />
            </label>
          </FormDialog>
        </div>
      </div>
    </div>
  );
}
