/**
 * The short path for small changes (gustwork#195): "Make this change" on a new session. The agent
 * writes a short plan, and when the workspace's plans need no approval it is handed off at once,
 * as one pull request, without the hand-off dialog. When they do, the session behaves like
 * "Write a plan" and says why. Pure functions only: the web app decides when the session starts,
 * and the worker hands the plan off when its run ends (@gustwork/db short-path.ts).
 */

import { approvalWords } from "./approvals";

/** What the web app saves on the queued message, and the worker on the plan run's inputs, for the hand-off after the plan. */
export interface ShortPathHandOff {
  /** The branch the one pull request goes on, named when the session started. */
  branch: string;
  branchPrefix: string;
  environmentId: string | null;
  /**
   * Set when the change was asked for with `/gustwork fix` on an issue: who commented, as the
   * tracker names them (may be empty). Nobody is signed in then, so the hand-off has no person.
   */
  issueSender?: string;
}

export type ShortPathDecision = { short: true } | { short: false; reason: string };

/**
 * Whether "Make this change" may skip review: only when the plan needs no approval (`required`, the
 * workspace's rule as it applies, organization floor included) and the person may hand off.
 */
export function shortPathDecision(o: { required: number; canHandOff: boolean }): ShortPathDecision {
  if (o.required > 0) {
    return { short: false, reason: `Plans in this workspace need ${approvalWords(o.required)} before an agent starts, so this is a plan to review first. Hand it off once it is approved.` };
  }
  if (!o.canHandOff) {
    return { short: false, reason: "You can't hand off plans, so this is a plan for someone who can. Ask them to hand it off." };
  }
  return { short: true };
}

/**
 * What the plan run is asked, in place of the request alone: the plan prompt asks for a PR stack,
 * which a small change does not need.
 */
export function shortPlanRequest(request: string): string {
  return [
    request.trim(),
    "This is a small change on Gustwork's short path: your plan is handed off as one pull request as soon as you write it, without a review. Write a short plan instead of the sections asked for below, in this shape:",
    "# <Short title>\n\n- Files: the files you will change\n- Approach: what you will change, in one to three sentences\n- Check: how the change will be checked (tests to add or run)",
    "No PR stack. If the request turns out to be bigger than a small change, say so at the top of the plan in one sentence, so whoever reads it can stop the run.",
  ].join("\n\n");
}

/** Reads a `ShortPathHandOff` back from a run's inputs (JSON). Null when the run is not on the short path. */
export function shortPathOf(inputs: Record<string, unknown>): ShortPathHandOff | null {
  const s = inputs.shortPath;
  if (!s || typeof s !== "object") return null;
  const { branch, branchPrefix, environmentId, issueSender } = s as Record<string, unknown>;
  if (typeof branch !== "string" || !branch || typeof branchPrefix !== "string") return null;
  return { branch, branchPrefix, environmentId: typeof environmentId === "string" ? environmentId : null, ...(typeof issueSender === "string" ? { issueSender } : {}) };
}
