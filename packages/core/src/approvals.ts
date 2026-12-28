/**
 * Plan approvals before hand-off (docs/decisions.md #3). Pure functions only:
 * the web app loads the rule, the version and its reviews, and asks these
 * functions whether the version may be handed off and what is missing.
 *
 * - Approvals belong to one plan version. A new version starts with none.
 * - Only people who can approve right now count: still in the organization,
 *   still holding "Approve plans", and not the person who triggered the version
 *   (unless the workspace allows authors to approve their own plans).
 * - "Changes requested" by an eligible reviewer blocks the hand-off until that
 *   reviewer approves or the plan is revised.
 */

import { check, type Actor, type Decision } from "./permissions";

export const MAX_REQUIRED_APPROVALS = 3;

export type ReviewState = "requested" | "approved" | "changes_requested";

/** A workspace's approval rule, with `required` already resolved (see `effectiveRequiredApprovals`). */
export interface ApprovalRule {
  required: number;
  /** Whether the person who triggered a version may approve it. */
  authorCanApprove: boolean;
  /** Whether people with "Hand off without approval" may skip the rule, with a reason. */
  allowOverride: boolean;
}

const clamp = (n: number) => Math.max(0, Math.min(MAX_REQUIRED_APPROVALS, Math.trunc(n)));

/**
 * The stored setting is a number from 0 to 3, or null for automatic. Automatic follows the
 * organization's answer to the setup question "Should plans need a teammate's approval before an
 * agent starts?" (`orgDefault`: 1 for yes, 0 for no). Before anyone answered (null), automatic
 * needs no approvals while the organization has one member and one once a second person joins.
 */
export function effectiveRequiredApprovals(setting: number | null, memberCount: number, orgDefault: number | null = null): number {
  // Loose: a row read before the column existed has undefined, which means the same as null.
  if (setting != null) return clamp(setting);
  if (orgDefault != null) return clamp(orgDefault);
  return memberCount > 1 ? 1 : 0;
}

/** Where a workspace's rule comes from, for "which rule is in force and why" in its settings. */
export type ApprovalRuleSource = "workspace" | "organization" | "members" | "floor";

export interface ApprovalRuleExplained {
  required: number;
  source: ApprovalRuleSource;
  /** One sentence: "Plans don't need a teammate's approval: your organization chose that in setup." */
  why: string;
}

export const approvalWords = (n: number) => (n === 0 ? "no approvals" : n === 1 ? "1 approval" : `${n} approvals`);

/**
 * The approvals a workspace's plans need and why, from its setting, the organization's setup
 * answer, its active members and the organization's floor (Minimum plan approvals, gustwork#190).
 */
export function explainApprovalRule(setting: number | null, memberCount: number, orgDefault: number | null, floor = 0): ApprovalRuleExplained {
  const own = effectiveRequiredApprovals(setting, memberCount, orgDefault);
  const required = Math.min(MAX_REQUIRED_APPROVALS, Math.max(floor, own));
  if (required > own) {
    return { required, source: "floor", why: `Plans need ${approvalWords(required)}: organization policy requires at least ${floor} in its business units' workspaces.` };
  }
  if (setting != null) {
    return { required, source: "workspace", why: required === 0 ? "Plans don't need approval: this workspace is set to None." : `Plans need ${approvalWords(required)}: this workspace is set to ${required}.` };
  }
  if (orgDefault != null) {
    return {
      required,
      source: "organization",
      why: required === 0 ? "Plans don't need a teammate's approval: your organization chose that in setup." : "Plans need a teammate's approval: your organization chose that in setup.",
    };
  }
  return {
    required,
    source: "members",
    why: required === 0 ? "Plans don't need approval while you are the only member. Once a second person joins they need 1." : "Plans need 1 approval because the organization has more than one member.",
  };
}

export interface ReviewInput {
  /** Null once the reviewer has left the organization. */
  reviewerId: string | null;
  reviewerName: string;
  state: ReviewState;
  /** Whether this person holds "Approve plans" right now. */
  canApprove: boolean;
}

export interface ApprovalStatus {
  required: number;
  /** Approvals that count toward `required`. */
  approvals: number;
  approvedBy: string[];
  changesRequestedBy: string[];
  met: boolean;
  /** Short reason when not met: "Version 4 needs 1 more approval". Empty when met. */
  title: string;
  /** What to do about it: "Ben approved. Request review from one more person." */
  detail: string;
}

/** Whether a review counts: the reviewer is still here, can approve, and isn't the version's author (unless allowed). */
export function reviewCounts(rule: Pick<ApprovalRule, "authorCanApprove">, authorId: string | null, r: ReviewInput): boolean {
  if (!r.reviewerId || !r.canApprove) return false;
  return rule.authorCanApprove || r.reviewerId !== authorId;
}

const WORDS = ["no", "one", "two", "three"];
const people = (n: number) => `${WORDS[n] ?? n} more ${n === 1 ? "person" : "people"}`;
const names = (list: string[]) => (list.length <= 1 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`);

export function evaluateApproval(rule: ApprovalRule, version: { number: number; authorId: string | null }, reviews: readonly ReviewInput[]): ApprovalStatus {
  const counting = reviews.filter((r) => reviewCounts(rule, version.authorId, r));
  const approvedBy = counting.filter((r) => r.state === "approved").map((r) => r.reviewerName);
  const changesRequestedBy = counting.filter((r) => r.state === "changes_requested").map((r) => r.reviewerName);
  const approvals = approvedBy.length;
  const missing = Math.max(0, rule.required - approvals);
  const base = { required: rule.required, approvals, approvedBy, changesRequestedBy };

  if (changesRequestedBy.length) {
    return {
      ...base,
      met: false,
      title: `${names(changesRequestedBy)} requested changes to Version ${version.number}`,
      detail: `Revise the plan, or ask ${changesRequestedBy.length === 1 ? "them" : "each of them"} to approve Version ${version.number}.`,
    };
  }
  if (missing > 0) {
    const approved = approvals ? `${names(approvedBy)} approved.` : "No one has approved it yet.";
    return {
      ...base,
      met: false,
      title: `Version ${version.number} needs ${missing} more ${missing === 1 ? "approval" : "approvals"}`,
      detail: `${approved} Request review from ${people(missing)}.`,
    };
  }
  return { ...base, met: true, title: "", detail: "" };
}

/** "Approve version 3": needs "Approve plans", and the author can't approve their own version unless the workspace allows it. */
export function checkApprove(actor: Actor, rule: Pick<ApprovalRule, "authorCanApprove">, authorId: string | null): Decision {
  const base = check(actor, "approve_plans");
  if (!base.allowed) return base;
  if (!rule.authorCanApprove && authorId && authorId === actor.id) {
    return { allowed: false, reason: "You started this version, so someone else needs to approve it." };
  }
  return base;
}

/** Handing off without approval: the workspace must allow it and the person needs "Hand off without approval". */
export function checkHandOffOverride(actor: Actor, rule: Pick<ApprovalRule, "allowOverride">): Decision {
  if (!rule.allowOverride) return { allowed: false, reason: "This workspace doesn't allow handing off without approval." };
  return check(actor, "hand_off_without_approval");
}

/** How many people could approve a version, for the settings warning "This workspace has 1 eligible reviewer". */
export function eligibleReviewerCount(approverCount: number, rule: Pick<ApprovalRule, "authorCanApprove">): number {
  return rule.authorCanApprove ? approverCount : Math.max(0, approverCount - 1);
}

/**
 * Why nobody is left to approve a version that still needs approvals, or null when someone is
 * (gustwork#315). `eligible`: the people who could approve this version now, its author left out
 * unless the workspace lets authors approve. `fix` says what an admin has to do: give the
 * workspace a team, or put someone who can approve in the team it has.
 */
export function approverShortage(status: Pick<ApprovalStatus, "required" | "approvals">, eligible: number, ws: { teamId: string | null; teamName?: string | null }): { reason: string; fix: "assign_team" | "add_people" } | null {
  if (status.approvals >= status.required || eligible > 0) return null;
  return ws.teamId
    ? { reason: `No one else in ${ws.teamName ?? "this workspace's team"} can approve plans yet.`, fix: "add_people" }
    : { reason: "This workspace has no team, so only admins can see it and no one else can approve its plans.", fix: "assign_team" };
}

/** The plan's title badge. */
export type PlanReviewBadge = "draft" | "in_review" | "changes_requested" | "approved" | "handed_off";

export function planReviewBadge(handedOff: boolean, status: ApprovalStatus, reviews: readonly ReviewInput[]): PlanReviewBadge {
  if (handedOff) return "handed_off";
  if (status.changesRequestedBy.length) return "changes_requested";
  if (status.required > 0 && status.met) return "approved";
  if (status.required === 0 && status.approvals > 0) return "approved";
  if (reviews.length) return "in_review";
  return "draft";
}
