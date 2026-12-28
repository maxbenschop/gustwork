import { KEEP_UNPUSHED_DAYS, keptCopyNote, usableWip, type Blueprint, type Wip } from "@gustwork/core";
import { runs, runWip, type Db } from "@gustwork/db";
import { and, desc, eq, gte, inArray, isNotNull, ne } from "drizzle-orm";

/*
 * Agent work kept outside the sandbox (`run_wip`): a run's own, so it can go on after a restart
 * (gustwork#236), and what a run that ended couldn't push, for the next run on its branch (gustwork#372).
 */

type Run = typeof runs.$inferSelect;
type Row = typeof runWip.$inferSelect;

/** Runs that end like this may leave work behind. Whoever cancels a run doesn't want it. */
const LEAVES_WORK = ["failed", "needs_human"] as const;

const wipOf = (r: Row): Wip => ({ step: r.step, ...(r.item === null ? {} : { item: r.item }), final: r.final, anchor: r.anchor, patch: r.patch });

/** The rows of ended runs that are still kept at `now`, for a query that has both tables. Without a branch no later run could start from them. */
export const keptWork = (now: number) =>
  and(inArray(runs.status, LEAVES_WORK), isNotNull(runs.branch), ne(runWip.patch, ""), gte(runWip.savedAt, new Date(now - KEEP_UNPUSHED_DAYS * 86_400_000)));

/**
 * The agent work `run` starts with: its own from before a restart, or else what the last run on its
 * branch ended without pushing. That copy becomes this run's own, so its next push clears it and no
 * second run starts from it.
 *
 * `sameRules`: whether this run may push what that one may. Work refused for a guest team's paths must not
 * go out through a run without that limit, nor work with a secret in it reach the sandbox of a guest's.
 */
export async function savedWork(db: Db, run: Run, bp: Blueprint, sameRules: (other: Run) => Promise<boolean>, now = Date.now()): Promise<Wip | undefined> {
  const [own] = await db.select().from(runWip).where(eq(runWip.runId, run.id));
  if (own && own.savedAt >= run.createdAt) return wipOf(own);
  if (!run.branch) return own && wipOf(own);
  const earlier = and(eq(runs.workspaceId, run.workspaceId), eq(runs.branch, run.branch), ne(runs.id, run.id), inArray(runs.status, LEAVES_WORK));
  if (own) {
    // Older than the run: taken over from an earlier one by an attempt whose worker stopped before it was used.
    const [last] = await db.select({ error: runs.error }).from(runs).where(earlier).orderBy(desc(runs.finishedAt)).limit(1);
    return { ...wipOf(own), why: last?.error ?? "" };
  }
  const [left] = await db
    .select({ row: runWip, by: runs })
    .from(runWip)
    .innerJoin(runs, eq(runs.id, runWip.runId))
    .where(and(earlier, keptWork(now)))
    .orderBy(desc(runWip.savedAt))
    .limit(1);
  if (!left || !usableWip(bp, null, wipOf(left.row)) || !(await sameRules(left.by))) return undefined;
  await db.update(runWip).set({ runId: run.id }).where(eq(runWip.runId, left.by.id));
  return { ...wipOf(left.row), why: left.by.error ?? "" };
}

/** What the reason a run failed for says about agent work that only its saved copy has. Empty when there is none. */
export async function savedWorkNote(db: Db, run: Pick<Run, "id" | "branch" | "planVersionId">): Promise<string> {
  if (!run.branch) return "";
  const [row] = await db.select({ item: runWip.item }).from(runWip).where(and(eq(runWip.runId, run.id), ne(runWip.patch, "")));
  return row ? `\n\n${keptCopyNote({ item: row.item, plan: Boolean(run.planVersionId) })}` : "";
}
