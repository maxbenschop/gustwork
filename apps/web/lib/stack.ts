import "server-only";
import { addedSteps, changeOf, parsePrStack, stepsOfLeg } from "@gustwork/core";

export { STACK_BLUEPRINTS } from "@gustwork/core";
import { planVersions, runEvents, runs } from "@gustwork/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { approvalState } from "@/lib/approvals";
import type { WorkspaceRow } from "@/lib/access";
import { denial } from "@/lib/auth";
import { db } from "@/lib/db";

/** How many rows a stacked run will show, before it has reported any: for skeleton rows. */
export function expectedSteps(run: { inputs: Record<string, unknown> }): number {
  if (Array.isArray(run.inputs.stack)) return run.inputs.stack.length;
  const change = changeOf(run.inputs);
  if (change) return change.legs[change.leg]!.steps.length;
  return parsePrStack(typeof run.inputs.plan === "string" ? run.inputs.plan : "").length || 1;
}

export type PlanChangeView = {
  versionId: string;
  version: number;
  from: number;
  added: { number: number; title: string }[];
  acceptDenied: string | null;
  ignoreDenied: string | null;
};

/**
 * "Plan changed: N steps added": the stack's plan has a newer version with steps the stack
 * doesn't have, and nobody chose to ignore that version on this run. Only for a finished run
 * that still owns its stack (the caller checks).
 */
export async function planChangeFor(run: typeof runs.$inferSelect, stack: { number: number }[], ws: WorkspaceRow): Promise<PlanChangeView | null> {
  if (!run.planVersionId || !stack.length) return null;
  const [from] = await db.select().from(planVersions).where(eq(planVersions.id, run.planVersionId));
  if (!from) return null;
  const [latest] = await db.select().from(planVersions).where(eq(planVersions.planId, from.planId)).orderBy(desc(planVersions.version)).limit(1);
  if (!latest || latest.version <= from.version) return null;
  // On a leg of a change across repositories, only its own repository's new steps (gustwork#213).
  const added = stepsOfLeg(changeOf(run.inputs), addedSteps(stack, latest.content));
  if (!added.length) return null;
  // Ignoring is recorded on the run that owned the stack then; a later run on the branch (a restack, a retry) keeps it.
  const [ignored] = await db
    .select({ id: runEvents.id })
    .from(runEvents)
    .innerJoin(runs, eq(runEvents.runId, runs.id))
    .where(
      and(
        eq(runs.workspaceId, run.workspaceId),
        run.branch ? eq(runs.branch, run.branch) : eq(runs.id, run.id),
        sql`${runEvents.event}->>'type' = 'stack.plan_ignored'`,
        sql`(${runEvents.event}->>'version')::int >= ${latest.version}`,
      ),
    )
    .limit(1);
  if (ignored) return null;
  const noHandoff = await denial("hand_off");
  const { status } = await approvalState(ws, latest);
  return {
    versionId: latest.id,
    version: latest.version,
    from: from.version,
    added: added.map((a) => ({ number: a.number, title: a.title })),
    acceptDenied: noHandoff ?? (status.met ? null : `${status.title}. Accepting hands this version off, so it needs approval first.`),
    ignoreDenied: noHandoff,
  };
}
