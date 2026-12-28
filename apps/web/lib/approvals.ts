import "server-only";
import { approvalFloor, can, checkWorkspaceWork, explainApprovalRule, evaluateApproval, resolveRole, type ApprovalRule, type ApprovalRuleExplained, type ApprovalStatus, type ReviewInput, type WorkspaceGuest } from "@gustwork/core";
import { planReviews, teamMembers, teams, users, workspaces } from "@gustwork/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import { customRoles, organization } from "./auth";
import { db } from "./db";
import { orgPolicy } from "./policy";

type Workspace = typeof workspaces.$inferSelect & { teamName?: string | null; guests?: readonly WorkspaceGuest[] };
export type ReviewRow = typeof planReviews.$inferSelect & { canApprove: boolean };

export interface WorkspaceRule extends ApprovalRule {
  /** The stored setting: null is automatic. */
  setting: number | null;
  /** Minimum plan approvals (gustwork#190): the organization's floor for this workspace, 0 for none. */
  floor: number;
  /** The organization's setup answer that Automatic follows (gustwork#193): 1, 0, or null before anyone answered. */
  orgDefault: number | null;
  /** Where `required` comes from, in a sentence for workspace settings. */
  source: ApprovalRuleExplained["source"];
  why: string;
  updatedAt: Date | null;
}

/**
 * Active people in the organization, with whether each could approve plans in `ws` right now:
 * they hold "Approve plans" and can work in the workspace (team-owned workspaces are limited to the
 * team and its guest teams; a guest team at the View level can't approve, gustwork#221).
 */
export async function members(ws: Workspace) {
  const org = await organization();
  const [rows, memberships, custom] = await Promise.all([
    db
      .select({ id: users.id, name: users.name, role: users.role })
      .from(users)
      .where(and(eq(users.organizationId, org.id), eq(users.status, "active")))
      .orderBy(asc(users.name)),
    db.select({ userId: teamMembers.userId, teamId: teamMembers.teamId }).from(teamMembers),
    customRoles(),
  ]);
  return rows.map((u) => {
    const actor = { id: u.id, name: u.name, role: resolveRole(u.role, custom), teams: memberships.filter((m) => m.userId === u.id).map((m) => m.teamId), leads: [] };
    return { id: u.id, name: u.name, canApprove: can(actor, "approve_plans") && checkWorkspaceWork(actor, ws).allowed };
  });
}

/**
 * Minimum plan approvals (gustwork#190): the organization's floor for a workspace whose team is in a
 * business unit, else 0. Read whenever the rule is applied, so raising it holds for plans already in review.
 */
export async function approvalFloorFor(ws: Pick<Workspace, "teamId">): Promise<number> {
  const policy = await orgPolicy();
  if (!policy.minPlanApprovals || !ws.teamId) return 0;
  const [team] = await db.select({ unitId: teams.unitId }).from(teams).where(eq(teams.id, ws.teamId));
  return approvalFloor(policy, team?.unitId);
}

/**
 * The rule a workspace's plans follow: its own setting (Automatic follows the organization's setup
 * answer, `orgDefault`), raised to the organization's `floor`, which also turns off hand-off without approval.
 */
export function ruleFor(ws: Workspace, memberCount: number, floor = 0, orgDefault: number | null = null): WorkspaceRule {
  const { required, source, why } = explainApprovalRule(ws.requiredApprovals, memberCount, orgDefault, floor);
  return {
    setting: ws.requiredApprovals,
    floor,
    orgDefault,
    source,
    why,
    required,
    authorCanApprove: ws.authorCanApprove,
    allowOverride: ws.allowApprovalOverride && floor === 0,
    updatedAt: ws.approvalsUpdatedAt,
  };
}

/** Everything `ruleFor` needs besides the workspace: its eligible people, the floor and the organization's setup answer. */
export async function ruleInputs(ws: Workspace) {
  const [people, floor, org] = await Promise.all([members(ws), approvalFloorFor(ws), organization()]);
  return { people, floor, orgDefault: org.planApprovals, rule: ruleFor(ws, people.length, floor, org.planApprovals) };
}

/** Reviews of the given versions, each marked with whether its reviewer can still approve. */
export async function reviewsFor(versionIds: string[], people: Awaited<ReturnType<typeof members>>): Promise<ReviewRow[]> {
  if (!versionIds.length) return [];
  const rows = await db.select().from(planReviews).where(inArray(planReviews.planVersionId, versionIds)).orderBy(asc(planReviews.createdAt));
  const approver = new Map(people.map((p) => [p.id, p.canApprove]));
  return rows.map((r) => ({ ...r, canApprove: !!r.reviewerId && (approver.get(r.reviewerId) ?? false) }));
}

export const asReviewInput = (r: ReviewRow): ReviewInput => ({ reviewerId: r.reviewerId, reviewerName: r.reviewerName, state: r.state, canApprove: r.canApprove });

/**
 * The rule, this version's reviews and whether it may be handed off. `starter`: a fixed starter task
 * from the setup checklist, which skips the workspace's rule (gustwork#193) but not the organization's floor.
 */
export async function approvalState(ws: Workspace, version: { id: string; version: number; createdBy: string | null }, opts: { starter?: boolean } = {}) {
  const { people, floor, orgDefault } = await ruleInputs(ws);
  const rule = ruleFor(opts.starter ? { ...ws, requiredApprovals: 0 } : ws, people.length, floor, orgDefault);
  const reviews = await reviewsFor([version.id], people);
  const status: ApprovalStatus = evaluateApproval(rule, { number: version.version, authorId: version.createdBy }, reviews.map(asReviewInput));
  return { people, rule, reviews, status };
}
