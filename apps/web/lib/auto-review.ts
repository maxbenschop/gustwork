import "server-only";
import { autoReviewDecision, autoReviewTarget, changeRef, estimateRunCost, formatEstimate, pushForkOf, type AutoReviewSettings, type CodeHostKind, type PullRequestEvent } from "@gustwork/core";
import { defaultEnvironmentId, onCodeHost, providers, runs, workspaces, type HostScope } from "@gustwork/db";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { isAgentBranch } from "./branches";
import { db } from "./db";
import { budgetState, enabledProviders, teamAccess } from "./policy";
import { enqueueRun } from "./queue";

export type AutoReviewResult = { queued: string; since?: string } | { skipped: string };

export const autoReviewSettings = (ws: typeof workspaces.$inferSelect): AutoReviewSettings => ({
  mode: ws.autoReview,
  drafts: ws.autoReviewDrafts,
  bots: ws.autoReviewBots,
});

/**
 * The model for an automatic review: one the workspace's team may use and can
 * still pay for (the same rule as `runTarget` in lib/policy.ts, with nobody signed in).
 */
async function reviewModel(ws: typeof workspaces.$inferSelect) {
  const [rows, teams, budgets] = await Promise.all([enabledProviders("review"), teamAccess(), budgetState()]);
  return autoReviewTarget({ providers: rows, teams, budgets, workspace: ws, chosen: ws.autoReviewModel, now: new Date() });
}

/**
 * The one-line cost hint beside the automatic review choice when a workspace is created:
 * the model a review for a new workspace of `teamId` would run on, and roughly what one costs there.
 * Null when no model could run it.
 */
export async function reviewCostHint(teamId: string | null): Promise<string | null> {
  const [rows, teams, budgets] = await Promise.all([enabledProviders("review"), teamAccess(), budgetState()]);
  const target = autoReviewTarget({ providers: rows, teams, budgets, workspace: { teamId }, chosen: null, now: new Date() });
  if ("skipped" in target) return null;
  const cost = estimateRunCost(target.model);
  return cost ? `About ${formatEstimate(cost.review)} per review on ${target.model}.` : `Each review runs four AI reviewers on ${target.model}.`;
}

/**
 * Queues a review run for a pull request event from the forge, if a workspace
 * connected to that repository wants one. The pull request is reviewed once
 * even when several workspaces share the repository: the oldest that wants it wins.
 *
 * The caller has authenticated the event (the webhook signature); nobody is
 * signed in, so the run has no `createdBy`.
 */
export async function queueAutoReview(e: PullRequestEvent, host: CodeHostKind = "github", scope?: HostScope): Promise<AutoReviewResult> {
  const connected = await db
    .select()
    .from(workspaces)
    // Only workspaces on the host the event came from (gustwork#212): the same path elsewhere is another repository.
    .where(and(sql`lower(${workspaces.repo}) = ${e.repo.toLowerCase()}`, scope ? onCodeHost(scope) : undefined))
    .orderBy(asc(workspaces.createdAt));
  if (connected.length === 0) return { skipped: `no workspace is connected to ${e.repo}` };
  let reason = "";
  // Agent branches follow each workspace's branch pattern (#183); a run's stored branch counts too.
  // From a fork it is the agent's only when the head repository is a workspace's own "Push to a fork"
  // (gustwork#213): a branch of the same name in anyone else's fork is not.
  const head = e.headRepo?.toLowerCase();
  const pushesThere = e.fromFork && head ? connected.filter((w) => pushForkOf(w)?.toLowerCase() === head) : [];
  const agent = await isAgentBranch(e.fromFork ? pushesThere : connected, e.headRef);
  const ws = connected.find((w) => {
    const d = autoReviewDecision(autoReviewSettings(w), e, agent);
    if (!d.review) reason ||= d.reason;
    return d.review;
  });
  if (!ws) return { skipped: reason };
  const model = await reviewModel(ws);
  if ("skipped" in model) return model;

  const prior = await db
    .select({ id: runs.id, status: runs.status, inputs: runs.inputs })
    .from(runs)
    .where(and(eq(runs.workspaceId, ws.id), eq(runs.blueprint, "review-pr"), sql`${runs.inputs}->>'prNumber' = ${String(e.number)}`))
    .orderBy(desc(runs.createdAt))
    .limit(50);
  const live = (status: string) => status === "queued" || status === "running" || status === "taken_over" || status === "succeeded";
  if (prior.some((r) => r.inputs.headSha === e.headSha && live(r.status))) return { skipped: `commit ${e.headSha.slice(0, 7)} is already reviewed or in review` };

  // Automatic reviews still waiting for a worker are out of date now. Cancel them; this run takes over where the oldest began.
  const waiting = prior.filter((r) => r.status === "queued" && r.inputs.trigger === "webhook").map((r) => r.id);
  const cancelled = waiting.length
    ? (await db.update(runs).set({ status: "cancelled", finishedAt: new Date() }).where(and(inArray(runs.id, waiting), eq(runs.status, "queued"))).returning({ id: runs.id })).map((r) => r.id)
    : [];
  let since: string | undefined;
  if (cancelled.length) {
    const oldest = prior.findLast((r) => cancelled.includes(r.id));
    since = typeof oldest?.inputs.since === "string" ? oldest.inputs.since : undefined;
  } else if (e.action === "synchronize" && e.before) {
    // Review only the new commits when the commit before the push has a review (done or under way).
    if (prior.some((r) => r.inputs.headSha === e.before && live(r.status))) since = e.before;
  }

  const [run] = await db
    .insert(runs)
    .values({
      workspaceId: ws.id,
      blueprint: "review-pr",
      inputs: { prNumber: e.number, headSha: e.headSha, base: e.baseRef, trigger: "webhook", ...(since ? { since } : {}) },
      providerId: model.providerId,
      environmentId: await defaultEnvironmentId(db, { workspaceId: ws.id, createdBy: null }),
      model: model.model,
      harness: "auto",
      branch: changeRef(host, e.number),
    })
    .returning();
  await enqueueRun(run!.id);
  return { queued: run!.id, ...(since ? { since } : {}) };
}
