import { approvalFloor, auditEvent, explainApprovalRule, issueSenderName, otherRepos, parsePrStack, repoList, shortPathOf, SYSTEM_ACTOR, TRACKER_NAMES, type AuditActor } from "@gustwork/core";
import { and, count, desc, eq, like, ne, notInArray, sql } from "drizzle-orm";
import type { Db } from "./index";
import { loadOrgPolicy } from "./policy";
import { holdForReviewCap } from "./review-cap";
import { lockTurns } from "./turns";
import { auditEvents, messages, organizations, planVersions, plans, runEvents, runs, sessions, teamMembers, teams, users, workspaces } from "./schema";

/*
 * The short path for small changes (gustwork#195, rules in @gustwork/core short-path.ts). The web
 * app decided when the session started that this plan may skip review, named the branch and saved
 * both on the plan run's inputs (`shortPath`). When that run has written its plan, the worker calls
 * `handOffShortPlan`: the plan goes to an agent as one pull request, with no dialog.
 *
 * The approval rule is read again here, since it may have changed while the plan was written. When
 * the plan now needs approval, nothing is handed off and the session says why; the plan then waits
 * like any other, and is handed off from the session once approved.
 *
 * `/gustwork fix` on an issue (HALL-115) takes the same path with nobody signed in: the hand-off
 * run has no creator, and the audit log names the System after the tracker account that commented,
 * as it does for `/gustwork implement`.
 */

export type ShortPathOutcome = { runId: string } | { skipped: string };

/** The approvals the workspace's plans need right now: as `approvalState` in the web app computes `required`. */
async function requiredApprovals(db: Db, ws: typeof workspaces.$inferSelect): Promise<number> {
  const [[org], [members], policy, [team]] = await Promise.all([
    db.select({ planApprovals: organizations.planApprovals }).from(organizations).where(eq(organizations.id, ws.organizationId)),
    db.select({ n: count() }).from(users).where(and(eq(users.organizationId, ws.organizationId), eq(users.status, "active"))),
    loadOrgPolicy(db),
    ws.teamId ? db.select({ unitId: teams.unitId }).from(teams).where(eq(teams.id, ws.teamId)) : Promise.resolve([]),
  ]);
  const floor = ws.teamId ? approvalFloor(policy, team?.unitId) : 0;
  return explainApprovalRule(ws.requiredApprovals, members?.n ?? 0, org?.planApprovals ?? null, floor).required;
}

/** A note in the session, for a short-path plan that stays a plan. */
async function stayAPlan(db: Db, run: typeof runs.$inferSelect, why: string): Promise<ShortPathOutcome> {
  if (run.sessionId) {
    await db.insert(messages).values({ sessionId: run.sessionId, role: "assistant", kind: "event", content: `Not handed off: ${why}`, runId: run.id });
  }
  return { skipped: why };
}

/**
 * Hands off the plan a finished short-path plan run wrote, as one pull request. Returns the new
 * run, which the caller enqueues (and then tells the session's pages), or why nothing was handed off.
 */
export async function handOffShortPlan(db: Db, run: typeof runs.$inferSelect): Promise<ShortPathOutcome | null> {
  const short = shortPathOf(run.inputs);
  if (!short || run.blueprint !== "plan" || !run.sessionId) return null;
  const [written] = await db
    .select({ planVersionId: messages.planVersionId })
    .from(messages)
    .where(and(eq(messages.runId, run.id), eq(messages.kind, "plan")))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  if (!written?.planVersionId) return null; // The run answered without a plan: nothing to hand off.
  const [row] = await db
    .select({ v: planVersions, plan: plans, session: sessions, ws: workspaces })
    .from(planVersions)
    .innerJoin(plans, eq(planVersions.planId, plans.id))
    .innerJoin(sessions, eq(plans.sessionId, sessions.id))
    .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
    .where(eq(planVersions.id, written.planVersionId));
  if (!row) return null;
  const { v, plan, session, ws } = row;

  // One pull request can't span repositories (gustwork#213): this run would implement the other repository's steps here.
  const elsewhere = otherRepos(parsePrStack(v.content), ws.repo);
  if (elsewhere.length) return stayAPlan(db, run, `the plan has steps in ${repoList(elsewhere)}. Hand it off from the session, which starts a run in each repository.`);
  const required = await requiredApprovals(db, ws);
  if (required > 0) {
    return stayAPlan(db, run, `plans in this workspace now need ${required === 1 ? "1 approval" : `${required} approvals`} before an agent starts. Hand it off once it is approved.`);
  }
  // Asked from an issue: the web app checked who may start work there, and no Gustwork user did.
  const issue = short.issueSender !== undefined && !run.createdBy ? session.issue : null;
  const [by] = run.createdBy ? await db.select({ id: users.id, name: users.name, status: users.status }).from(users).where(eq(users.id, run.createdBy)) : [];
  if (!issue && (!by || by.status !== "active")) return stayAPlan(db, run, "the person who asked for this change is no longer in the organization.");
  const byId = issue ? null : by!.id;
  const actor: AuditActor = issue
    ? { ...SYSTEM_ACTOR, name: [TRACKER_NAMES[issue.tracker], issueSenderName(issue, short.issueSender ?? "")].filter(Boolean).join(" ") }
    : { id: by!.id, name: by!.name, kind: "person" };
  const actorTeamIds = byId ? (await db.select({ id: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, byId))).map((t) => t.id) : [];

  const blueprint = "implement-plan";
  const outcome = await db.transaction(async (tx): Promise<ShortPathOutcome> => {
    // The same lock as "Hand off": someone pressing it while this runs sees this hand-off, or this one sees theirs.
    await tx.select({ id: plans.id }).from(plans).where(eq(plans.id, plan.id)).for("update");
    // And the session's turn lock: two plan runs of one session may have written different plans.
    await lockTurns(tx, session.id);
    const earlier = await tx.select({ blueprint: runs.blueprint, status: runs.status }).from(runs).where(eq(runs.planVersionId, v.id));
    if (earlier.some((r) => r.blueprint.startsWith("implement") && r.status !== "failed" && r.status !== "cancelled")) return { skipped: "already handed off" };
    // One short-path pull request per session. A second plan can come from the same request (a
    // question answered after `/gustwork fix` was sent again, HALL-115): it is a new version, so
    // the check above misses it, and it would open a second pull request nobody reviewed.
    const [other] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.sessionId, session.id), like(runs.blueprint, "implement%"), sql`${runs.inputs}->>'shortPath' = 'true'`, ne(runs.planVersionId, v.id), notInArray(runs.status, ["failed", "cancelled"])))
      .limit(1);
    if (other) {
      const why = "this session already has a pull request from the short path. Hand this plan off from the session if it is wanted as well.";
      await tx.insert(messages).values({ sessionId: session.id, role: "assistant", kind: "event", content: `Not handed off: ${why}`, runId: run.id });
      return { skipped: why };
    }
    const [next] = await tx
      .insert(runs)
      .values({
        workspaceId: ws.id,
        sessionId: session.id,
        planVersionId: v.id,
        blueprint,
        inputs: { plan: v.content, title: plan.title, instructions: plan.title, shortPath: true, base: ws.baseBranch },
        providerId: run.providerId,
        environmentId: short.environmentId,
        model: run.model,
        harness: "auto",
        branch: short.branch,
        branchPrefix: short.branchPrefix,
        createdBy: byId,
      })
      .returning({ id: runs.id });
    await tx.update(plans).set({ status: "handed_off" }).where(eq(plans.id, plan.id));
    await tx.insert(runEvents).values({ runId: next!.id, event: { type: "handoff.short_path", by: actor.name, version: v.version } });
    await tx.insert(messages).values({
      sessionId: session.id,
      role: "assistant",
      content: `Handed off version ${v.version} to an agent as one pull request on \`${short.branch}\`: a small change, and plans in this workspace need no approval.`,
      runId: next!.id,
      authorId: byId,
    });
    // Over the workspace's cap on open agent pull requests (gustwork#214): saved, and waits its turn.
    await holdForReviewCap(tx, { id: next!.id, organizationId: ws.organizationId, workspaceId: ws.id, sessionId: session.id });
    const event = auditEvent(
      {
        action: "plan.handed_off",
        target: { type: "plan", id: plan.id, name: plan.title },
        data: {
          version: v.version,
          planVersionId: v.id,
          runId: next!.id,
          workspaceId: ws.id,
          sessionId: session.id,
          blueprint,
          environmentId: short.environmentId,
          providerId: run.providerId,
          model: run.model,
          harness: "auto",
          branch: short.branch,
          withoutApproval: false,
          shortPath: true,
          ...(issue ? { via: `${issue.tracker}_issue`, sender: short.issueSender || null, issue: issue.url } : {}),
        },
      },
      { organizationId: ws.organizationId, actor, source: issue ? "system" : "web" },
    );
    await tx.insert(auditEvents).values({ ...event, data: { ...event.data, actorTeamIds }, createdAt: sql`clock_timestamp()` });
    return { runId: next!.id };
  });
  return outcome;
}
