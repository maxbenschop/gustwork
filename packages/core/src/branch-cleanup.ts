/**
 * Cleaning up after runs that ended without a merge (gustwork#199): how long Gustwork waits, and
 * which pull requests it may close. Pure; the worker's sweep (apps/worker/src/branch-cleanup.ts)
 * asks the code host and does the closing and deleting.
 *
 * A run that failed or was cancelled leaves its branches, and the draft pull requests on them, on
 * the code host. Once the grace period has passed and no newer run continued on the branch, the
 * sweep closes the drafts nobody touched and deletes the branches that are not the head of an open
 * pull request. A pull request a person took over is never closed, and its branch never deleted.
 */
import type { PullRequestStatus } from "./ports";

/** Days after a failed or cancelled run ends before its branches and drafts are removed. */
export const DEFAULT_BRANCH_CLEANUP_DAYS = 14;
export const MAX_BRANCH_CLEANUP_DAYS = 365;

/**
 * The install's grace period, from GUSTWORK_BRANCH_CLEANUP_DAYS: a number of days, or "never"
 * ("off", "0") to leave everything on the host. Null is never. Anything else is the default.
 */
export function installBranchCleanupDays(raw: string | undefined): number | null {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "never" || v === "off" || v === "0") return null;
  const days = Number(v);
  if (!v || !Number.isInteger(days) || days < 1) return DEFAULT_BRANCH_CLEANUP_DAYS;
  return Math.min(days, MAX_BRANCH_CLEANUP_DAYS);
}

/**
 * The grace period in force for an organization: its own setting (`organizations.branch_cleanup_days`,
 * where 0 is never), else the install's. Null: never clean up.
 */
export function branchCleanupDays(setting: number | null | undefined, install: number | null): number | null {
  if (setting === null || setting === undefined) return install;
  if (!Number.isInteger(setting) || setting <= 0) return null;
  return Math.min(setting, MAX_BRANCH_CLEANUP_DAYS);
}

export type AbandonedVerdict = { close: true } | { close: false; why: string };

/**
 * Whether an open pull request of an ended run is abandoned, so the sweep may close it. Only a draft
 * nobody reviewed is: marking it ready or reviewing it is a person taking it over. A host that can't
 * say whether it is a draft gets the benefit of the doubt.
 */
export function abandonedPullRequest(status: Pick<PullRequestStatus, "state" | "draft" | "review" | "firstReviewedAt">): AbandonedVerdict {
  if (status.state !== "open") return { close: false, why: `already ${status.state}` };
  if (status.draft !== true) return { close: false, why: "no longer a draft: somebody marked it ready for review" };
  if (status.review.state !== "none" || status.firstReviewedAt) return { close: false, why: "somebody reviewed it" };
  return { close: true };
}

/** What Gustwork says on a draft as it closes it. */
export function abandonedComment(ended: "failed" | "cancelled", days: number): string {
  const how = ended === "cancelled" ? "was cancelled" : "failed";
  return `Gustwork closed this draft and deleted its branch: the run that opened it ${how} more than ${days} ${days === 1 ? "day" : "days"} ago and nobody continued it. Reopen it if the work is still needed.`;
}
