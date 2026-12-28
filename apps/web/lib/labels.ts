import type { CodeHostTerms, StackState } from "@gustwork/core";
import type { RunStatus } from "@gustwork/db";

/** Names users see, instead of blueprint ids. */
export const BLUEPRINT_LABEL: Record<string, string> = {
  research: "Research",
  plan: "Plan",
  "implement-plan": "Implementation",
  "implement-stack": "Stacked implementation",
  "review-pr": "PR review",
  "restack-stack": "Restack",
  "address-feedback": "Review feedback",
  "map-tests": "Test map",
  "readiness-fix": "Readiness fix",
};

/** Repo blueprints (`repo:<name>`) show their own name. With `terms`, a review is named the way the code host names a change ("MR review" on GitLab). */
export const blueprintLabel = (id: string, terms?: Pick<CodeHostTerms, "abbr">) =>
  id === "review-pr" && terms ? `${terms.abbr} review` : (BLUEPRINT_LABEL[id] ?? id.replace(/^repo:/, ""));

export const STATUS_LABEL: Record<RunStatus, string> = {
  queued: "Queued",
  running: "Running",
  taken_over: "Taken over",
  succeeded: "Succeeded",
  failed: "Failed",
  needs_human: "Needs you",
  cancelled: "Cancelled",
};

/** Hosted: a queued run waiting because its organization is running as many as its plan allows (docs/hosted.md section 4). */
export const PLAN_LIMIT_LABEL = "Queued: plan limit reached";

/** A hand-off held by its workspace's (or team's) cap on open agent pull requests (gustwork#214). */
export const REVIEW_CAP_LABEL = "Waiting for review capacity";

/** The agents a hand-off can choose from. */
export const HARNESS_LABEL: Record<string, string> = { auto: "Automatic", "claude-code": "Claude Code", codex: "Codex CLI" };

export type Tone = "ok" | "bad" | "warn" | "info" | "neutral";

/** How each PR of a stack shows its state. */
export const STACK_STATE: Record<StackState, { label: string; tone: Tone }> = {
  waiting: { label: "Waiting", tone: "neutral" },
  implementing: { label: "Implementing", tone: "info" },
  ci_running: { label: "CI running", tone: "info" },
  ci_failed: { label: "CI failed", tone: "bad" },
  in_review: { label: "In review", tone: "neutral" },
  changes_requested: { label: "Changes requested", tone: "warn" },
  approved: { label: "Approved", tone: "ok" },
  merged: { label: "Merged", tone: "ok" },
  needs_you: { label: "Needs you", tone: "warn" },
  skipped: { label: "Skipped", tone: "neutral" },
  restacking: { label: "Restacking", tone: "info" },
  failed: { label: "Failed", tone: "bad" },
};
/** Still in flight: pages showing such a run keep refreshing. A taken-over run is waiting for a person, not finished. */
export const isLive = (status: RunStatus) => status === "queued" || status === "running" || status === "taken_over";
