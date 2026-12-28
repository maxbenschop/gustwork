import type { PlanReviewBadge, ReviewState } from "@gustwork/core";
import { UserPlus } from "lucide-react";
import { approvePlanVersion, requestChanges, requestReview } from "@/app/actions";
import { FormDialog } from "@/components/Dialog";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge } from "@/components/StatusPill";
import { ApproverShortage, type Shortage } from "./ApproverShortage";

const STATE_WORD: Record<ReviewState, string> = { requested: "Requested", approved: "Approved", changes_requested: "Changes requested" };
const STATE_TONE: Record<ReviewState, "ok" | "warn" | "neutral"> = { requested: "neutral", approved: "ok", changes_requested: "warn" };

const BADGE: Record<PlanReviewBadge, { label: string; tone: "ok" | "warn" | "info" | "neutral" }> = {
  draft: { label: "Draft", tone: "neutral" },
  in_review: { label: "In review", tone: "neutral" },
  changes_requested: { label: "Changes requested", tone: "warn" },
  approved: { label: "Approved", tone: "ok" },
  handed_off: { label: "Handed off", tone: "info" },
};

export function PlanBadge({ badge }: { badge: PlanReviewBadge }) {
  return <Badge tone={BADGE[badge].tone}>{BADGE[badge].label}</Badge>;
}

export interface ReviewView {
  id: string;
  reviewerId: string | null;
  name: string;
  state: ReviewState;
  /** False once the reviewer left or lost "Approve plans": shown, but not counted. */
  counts: boolean;
  body: string;
}

export interface Candidate {
  id: string;
  name: string;
  /** Their review of this version, if any. */
  state?: ReviewState;
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

function Reviewer({ name, word, tone, label, outdated, note }: { name: string; word: string; tone: "ok" | "warn" | "neutral"; label: string; outdated?: boolean; note?: string }) {
  return (
    <li className={`reviewer${outdated ? " outdated" : ""}`} aria-label={label}>
      <span className="avatar" data-tone={outdated ? "neutral" : tone} aria-hidden="true">
        {initials(name)}
      </span>
      <span className="reviewer-name truncate" aria-hidden="true">
        {name}
      </span>
      <span aria-hidden="true">
        <Badge tone={outdated ? "neutral" : tone}>{word}</Badge>
      </span>
      {note && (
        <span className="reviewer-note" aria-hidden="true">
          {note}
        </span>
      )}
    </li>
  );
}

/** "Request review": pick teammates who can approve this version. */
export function RequestReviewDialog({ versionId, version, candidates, unavailable, label = "Request review", className = "btn" }: { versionId: string; version: number; candidates: Candidate[]; unavailable?: string | null; label?: string; className?: string }) {
  const open = candidates.filter((c) => c.state !== "approved");
  return (
    <FormDialog
      trigger={
        <>
          <UserPlus size={14} /> {label}
        </>
      }
      triggerClassName={className}
      unavailable={unavailable}
      title="Request review"
      description={`Reviewers can approve Version ${version} or request changes. A new version needs their review again.`}
      submitLabel="Request review"
      pendingLabel="Requesting…"
      successMessage="Review requested"
      submitDisabled={open.length === 0}
      action={requestReview.bind(null, versionId)}
    >
      {candidates.length === 0 ? (
        <p className="warn-note">No one else can approve plans yet. Ask an admin to give someone the Approve plans permission.</p>
      ) : (
        <fieldset className="field choice">
          <legend>Reviewers</legend>
          {candidates.map((c) => (
            <label key={c.id} className="choice-row">
              <input type="checkbox" name="reviewer" value={c.id} disabled={c.state === "approved"} defaultChecked={c.state === "requested"} />
              <span>
                <strong>{c.name}</strong>
                {c.state && <span className="hint">{c.state === "approved" ? `Already approved Version ${version}` : STATE_WORD[c.state]}</span>}
              </span>
            </label>
          ))}
        </fieldset>
      )}
      <label className="field">
        Note
        <textarea name="note" className="textarea" placeholder="Mostly the rollback step in section 3." />
        <span className="hint">Optional.</span>
      </label>
    </FormDialog>
  );
}

/**
 * The review strip under the version row: "Approvals 1 of 2", each reviewer with a status word,
 * older versions' reviews in gray with "Re-request review", and "Request review".
 */
export function ReviewStrip(props: {
  versionId: string;
  version: number;
  required: number;
  approvals: number;
  reviews: ReviewView[];
  /** Reviews of earlier versions by people who haven't reviewed this one yet. */
  outdated: (ReviewView & { version: number })[];
  candidates: Candidate[];
  /** Set when the version needs an approval nobody can give. */
  shortage: Shortage | null;
  requestDenied: string | null;
  /** Why the current person can't approve, when they can't: shown as a note. */
  approveNote: string | null;
  ruleChanged: string | null;
}) {
  const reRequest = props.outdated.filter((r) => r.reviewerId && r.counts && props.candidates.some((c) => c.id === r.reviewerId));
  return (
    <div className="review-strip">
      <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
        <strong className="review-count" aria-live="polite">
          {props.required > 0 ? `Approvals ${props.approvals} of ${props.required}` : props.approvals ? `${props.approvals} ${props.approvals === 1 ? "approval" : "approvals"}` : "Reviews"}
        </strong>
        {props.ruleChanged && <span className="faint">{props.ruleChanged}</span>}
        <span className="grow" />
        {reRequest.length > 0 && !props.requestDenied && (
          <ActionForm action={requestReview.bind(null, props.versionId)} success="Review requested again">
            {reRequest.map((r) => (
              <input key={r.id} type="hidden" name="reviewer" value={r.reviewerId!} />
            ))}
            <SubmitButton className="btn">Re-request review</SubmitButton>
          </ActionForm>
        )}
        <RequestReviewDialog versionId={props.versionId} version={props.version} candidates={props.candidates} unavailable={props.requestDenied} />
      </div>
      {props.reviews.length === 0 && props.outdated.length === 0 ? (
        <p className="faint">No reviews yet</p>
      ) : (
        <ul className="reviewers" aria-label="Reviewers">
          {props.reviews.map((r) => (
            <Reviewer
              key={r.id}
              name={r.name}
              word={STATE_WORD[r.state]}
              tone={STATE_TONE[r.state]}
              label={`${r.name}, ${STATE_WORD[r.state].toLowerCase()}${r.state === "requested" ? "" : ` Version ${props.version}`}${r.counts ? "" : ", not counted"}`}
              outdated={!r.counts}
              note={r.state === "changes_requested" ? r.body : undefined}
            />
          ))}
          {props.outdated.map((r) => (
            <Reviewer key={r.id} name={r.name} word={`${STATE_WORD[r.state]} Version ${r.version}`} tone={STATE_TONE[r.state]} label={`${r.name}, ${STATE_WORD[r.state].toLowerCase()} Version ${r.version}, outdated`} outdated />
          ))}
        </ul>
      )}
      {props.shortage && (
        <p className="warn-note">
          <ApproverShortage shortage={props.shortage} />
        </p>
      )}
      {props.approveNote && <p className="faint">{props.approveNote}</p>}
    </div>
  );
}

/** Gray card above the plan for someone who can approve it: "Ana requested your review of Version 3". */
export function ReviewerCard({ versionId, version, requestedBy, mine }: { versionId: string; version: number; requestedBy: string | null; mine?: ReviewState }) {
  const title =
    mine === "changes_requested"
      ? `You requested changes to Version ${version}`
      : requestedBy
        ? `${requestedBy} requested your review of Version ${version}`
        : `Review Version ${version}`;
  return (
    <section className="reviewer-card" aria-label="Your review">
      <strong>{title}</strong>
      <p className="faint">Select text in the plan to comment on it.</p>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <ActionForm action={approvePlanVersion.bind(null, versionId)} success={`Version ${version} approved`}>
          <SubmitButton pendingLabel="Approving…">Approve version {version}</SubmitButton>
        </ActionForm>
        <FormDialog
          trigger="Request changes"
          triggerClassName="btn btn-md"
          title="Request changes"
          description={`Hand off stays unavailable until you approve Version ${version} or the plan is revised.`}
          submitLabel="Request changes"
          pendingLabel="Sending…"
          successMessage="Changes requested"
          action={requestChanges.bind(null, versionId)}
        >
          <label className="field">
            What needs to change
            <textarea name="body" className="textarea" required placeholder="The migration needs a rollback step before step 4." />
          </label>
        </FormDialog>
      </div>
    </section>
  );
}

/** Shown in the strip to people without "Approve plans". */
export const NO_REVIEW_ACCESS = "Only members with review access can approve.";
