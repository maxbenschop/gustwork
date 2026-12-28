import "server-only";
import { afterClosePending, awaitingAfterClose, planRestack, stackItemFromRow, stackItemRow, type StackItem } from "@gustwork/core";
import { pullRequests, runs, runWip, stackItems, users } from "@gustwork/db";
import { and, asc, desc, eq, inArray, like, ne } from "drizzle-orm";
import { db } from "./db";
import { isLive } from "./labels";

/*
 * What the runs that implemented a plan version before mean for the next hand-off of it (gustwork#372), from the
 * web app, Slack and the CLI (lib/work.ts) and from an issue (lib/issues.ts).
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The run ended with agent work it couldn't push, and Gustwork still has a copy of it. */
const unpushedWork = and(eq(runWip.runId, runs.id), ne(runWip.patch, ""));

/** Whether an implementation is over without a result, so its plan version may be handed off again. */
const gaveUp = (r: { status: string; unpushed: string | null }) => r.status === "failed" || r.status === "cancelled" || (r.status === "needs_human" && !!r.unpushed);

/**
 * The hand-off that keeps a plan version from being handed off again, if there is one. A run that went on from
 * another on its branch (an answered question, a retried step) speaks for both.
 */
export async function activeHandOff(tx: Pick<Tx, "select">, planVersionId: string) {
  const earlier = await tx
    .select({ status: runs.status, branch: runs.branch, by: users.name, unpushed: runWip.runId })
    .from(runs)
    .leftJoin(users, eq(runs.createdBy, users.id))
    .leftJoin(runWip, unpushedWork)
    .where(and(eq(runs.planVersionId, planVersionId), like(runs.blueprint, "implement%")))
    .orderBy(desc(runs.createdAt));
  return earlier.find((r, i) => !gaveUp(r) && !(r.branch && earlier.slice(0, i).some((later) => later.branch === r.branch)));
}

export interface LastAttempt {
  /** The newest run on the branch: what `holdBranch` takes. */
  id: string;
  workspaceId: string;
  branch: string;
  branchPrefix: string;
  /** The stack as it stands; empty for one pull request. */
  stack: StackItem[];
}

/**
 * Where the next hand-off of a plan version goes on: the branch the last one stopped on, so what its agent did is
 * built on instead of done again. Null for a fresh branch: after a cancelled run, on another base or in another
 * shape, while a run works on that branch, and once its pull request was merged or closed. Also for a stack whose
 * pull requests must move first, which "Retry step" does.
 */
export async function lastAttempt(o: { planVersionId: string; workspaceId: string; blueprint: string; base: string }): Promise<LastAttempt | null> {
  const [last] = await db
    .select({ blueprint: runs.blueprint, status: runs.status, branch: runs.branch, branchPrefix: runs.branchPrefix, inputs: runs.inputs, unpushed: runWip.runId })
    .from(runs)
    .leftJoin(runWip, unpushedWork)
    .where(and(eq(runs.planVersionId, o.planVersionId), eq(runs.workspaceId, o.workspaceId), like(runs.blueprint, "implement%")))
    .orderBy(desc(runs.createdAt))
    .limit(1);
  if (!last?.branch || !last.branchPrefix || !gaveUp(last) || last.status === "cancelled") return null;
  if (last.blueprint !== o.blueprint || last.inputs.base !== o.base) return null;
  // A restack may have followed it on the branch.
  const [newest] = await db
    .select({ id: runs.id, status: runs.status, inputs: runs.inputs })
    .from(runs)
    .where(and(eq(runs.workspaceId, o.workspaceId), eq(runs.branch, last.branch)))
    .orderBy(desc(runs.createdAt))
    .limit(1);
  if (!newest || isLive(newest.status)) return null;
  const found = { id: newest.id, workspaceId: o.workspaceId, branch: last.branch, branchPrefix: last.branchPrefix };
  if (o.blueprint !== "implement-stack") {
    const [done] = await db
      .select({ id: pullRequests.id })
      .from(pullRequests)
      .where(and(eq(pullRequests.workspaceId, o.workspaceId), eq(pullRequests.head, last.branch), inArray(pullRequests.state, ["merged", "closed"])))
      .limit(1);
    return done ? null : { ...found, stack: [] };
  }
  const rows = await db.select().from(stackItems).where(eq(stackItems.runId, newest.id)).orderBy(asc(stackItems.position));
  // A run that stopped before its first step has no rows yet, only the stack it was given.
  const stack = rows.length ? rows.map((r) => stackItemFromRow(r, rows.length)) : ((newest.inputs.stack as StackItem[] | undefined) ?? []);
  if (awaitingAfterClose(stack) || afterClosePending(stack) || planRestack(stack, o.base).length) return null;
  return { ...found, stack };
}

/**
 * Gives a run that goes on with a stack the stack as it stands. The run writes it again once its stack step
 * starts; one that fails before that would otherwise show none, though its pull requests are open.
 */
export async function carryStack(tx: Pick<Tx, "insert">, runId: string, stack: StackItem[]): Promise<void> {
  if (stack.length) await tx.insert(stackItems).values(stack.map((item) => ({ runId, position: item.position, ...stackItemRow(item) })));
}

/**
 * Holds the branch of `prev` for the run about to continue it. The row lock, which the worker's restack takes
 * too, makes two continuations at once start one run. False when a newer run on the branch already did.
 */
export async function holdBranch(tx: Tx, prev: { id: string; workspaceId: string; branch: string | null }): Promise<boolean> {
  await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, prev.id)).for("update");
  const [newest] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.workspaceId, prev.workspaceId), eq(runs.branch, prev.branch!)))
    .orderBy(desc(runs.createdAt))
    .limit(1);
  return !newest || newest.id === prev.id;
}
