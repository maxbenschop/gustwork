import type { StackState } from "@gustwork/core";
import { StatusBadge, type StatusKind } from "@/components/StatusPill";
import { STACK_STATE } from "@/lib/labels";

/** Each state's icon from the run-status family; in review has none (it waits on GitHub, not on anyone here). */
const KIND: Record<StackState, StatusKind | null> = {
  waiting: "queued",
  implementing: "running",
  ci_running: "running",
  restacking: "running",
  ci_failed: "failed",
  in_review: null,
  changes_requested: "needs_you",
  needs_you: "needs_you",
  approved: "succeeded",
  merged: "succeeded",
  skipped: "cancelled",
  failed: "failed",
};

/** A stack step's state, as the stack table, the session card and the plan pane all show it. */
export function StackBadge({ state, label }: { state: StackState; label?: string }) {
  const s = STACK_STATE[state];
  return (
    <StatusBadge kind={KIND[state]} label={label ? `${label}: ${s.label}` : undefined}>
      {s.label}
    </StatusBadge>
  );
}
