import { DEPLOY_STATUS_LABEL, type DeployStatus } from "@gustwork/core/deploys";
import type { RunStatus } from "@gustwork/db";
import { PLAN_LIMIT_LABEL, REVIEW_CAP_LABEL, STATUS_LABEL } from "@/lib/labels";
import { RUN_STAGES, stageAccessibleName, type RunStage } from "@/lib/run-stage";
import { CancelledIcon, FailedIcon, NeedsYouIcon, QueuedIcon, RunningRing, StageTicks, SucceededIcon } from "./StatusIcon";

/**
 * Taken over and needs you share the amber icon: either way the run waits on a person
 * (the one who took over hands back; the run's owner answers or decides).
 */
function RunStatusIcon({ status, stage }: { status: RunStatus; stage?: RunStage | null }) {
  switch (status) {
    case "queued":
      return <QueuedIcon />;
    case "running":
      return stage == null ? <RunningRing /> : <StageTicks stage={stage} />;
    case "needs_human":
    case "taken_over":
      return <NeedsYouIcon />;
    case "succeeded":
      return <SucceededIcon />;
    case "failed":
      return <FailedIcon />;
    case "cancelled":
      return <CancelledIcon />;
  }
}

/**
 * A run's status: icon and label. While running, `stage` (lib/run-progress.ts) shows the stage
 * ticks and "Running · CI"; without it, the compact ring and "Running". `live` makes it a polite
 * live region, so screen readers hear the stage change and the run finish (once per page).
 * `held`: the organization is at its plan's concurrency limit, so a queued run waits for one of its own to finish.
 */
export function StatusPill({
  status,
  stage,
  live,
  doing,
  held = false,
  reviewHeld = false,
}: {
  status: RunStatus;
  stage?: RunStage | null;
  live?: boolean;
  /** What the run does now, where the stage's name alone says too little: "Fixing review findings". */
  doing?: string;
  held?: boolean;
  /** A hand-off waiting for review capacity (gustwork#214): `runs.held_for_review_at` is set. */
  reviewHeld?: boolean;
}) {
  const staged = status === "running" && stage != null;
  const forReview = reviewHeld && status === "queued";
  const waiting = held && status === "queued" && !forReview;
  const title = forReview
    ? "Its workspace has as many agent pull requests awaiting review as its cap allows. It starts when one is merged, closed or approved."
    : waiting
      ? "It starts when one of this organization's running runs finishes."
      : undefined;
  return (
    <span className="badge status-pill" role={live ? "status" : undefined} title={title}>
      <RunStatusIcon status={status} stage={stage} />
      {staged ? (
        <>
          <span aria-hidden="true">
            {STATUS_LABEL.running}
            <span className="status-stage"> · {doing ?? RUN_STAGES[stage]}</span>
          </span>
          <span className="sr-only">{stageAccessibleName(stage, doing)}</span>
        </>
      ) : forReview ? (
        REVIEW_CAP_LABEL
      ) : waiting ? (
        PLAN_LIMIT_LABEL
      ) : (
        STATUS_LABEL[status]
      )}
    </span>
  );
}

export function Badge({ tone, children }: { tone: "ok" | "bad" | "warn" | "info" | "neutral"; children: React.ReactNode }) {
  return (
    <span className="badge" data-tone={tone}>
      {children}
    </span>
  );
}

/** A status the run-status family has an icon for, outside a run: sessions in flight, stack PRs, deploys. */
export type StatusKind = "queued" | "running" | "needs_you" | "succeeded" | "failed" | "cancelled";

const KIND_ICON: Record<StatusKind, () => React.ReactNode> = {
  queued: QueuedIcon,
  running: RunningRing,
  needs_you: NeedsYouIcon,
  succeeded: SucceededIcon,
  failed: FailedIcon,
  cancelled: CancelledIcon,
};

/** Icon and label in the status pill's shape. `kind` null shows the label alone. */
export function StatusBadge({ kind, children, label }: { kind: StatusKind | null; children: React.ReactNode; label?: string }) {
  const Icon = kind ? KIND_ICON[kind] : null;
  return (
    <span className="badge status-pill" aria-label={label}>
      {Icon && <Icon />}
      {children}
    </span>
  );
}

const DEPLOY_KIND: Record<DeployStatus, StatusKind> = {
  queued: "queued",
  in_progress: "running",
  success: "succeeded",
  failure: "failed",
  rolled_back: "failed",
};

/** What happened after merge: "Deployed", "Rolled back"... (docs/deploys.md). Deploys have no stages: the compact ring while one runs. */
export function DeployPill({ status, environment }: { status: DeployStatus; environment?: string }) {
  return (
    <StatusBadge kind={DEPLOY_KIND[status]}>
      {DEPLOY_STATUS_LABEL[status]}
      {environment ? ` in ${environment}` : ""}
    </StatusBadge>
  );
}
