import { builtOnClosed, closedPrQuestion, codeHostTerms, type CodeHostKind } from "@gustwork/core";
import { messages, notifySession, runs, stackItems, type Db } from "@gustwork/db";
import { and, eq, isNull } from "drizzle-orm";

/**
 * After a sync pass, asks about the PRs of a run that were closed on the code host without merging
 * (in `host`'s words: "MR 2 was closed on GitLab"),
 * now that every PR of the run has its new state: closing a whole stack at once asks nothing,
 * since no open PR is left above the closed ones. `closed` are the positions this pass closed.
 *
 * It also withdraws questions that went stale: a closed PR still waiting for an answer whose
 * PRs above have all closed (or merged) since has nothing left to decide, so it stops blocking
 * the stack. The session shows its question as no longer needed.
 */
export async function askAfterCloses(db: Db, runId: string, closed: number[], host: CodeHostKind = "github"): Promise<number[]> {
  const [run] = await db.select({ sessionId: runs.sessionId }).from(runs).where(eq(runs.id, runId));
  const items = await db.select().from(stackItems).where(eq(stackItems.runId, runId));
  const asked: number[] = [];
  for (const item of items.sort((a, b) => a.position - b.position)) {
    if (item.state !== "skipped" || !item.prNumber) continue;
    const above = builtOnClosed(items, item.position);
    const at = and(eq(stackItems.runId, runId), eq(stackItems.position, item.position));
    if (item.afterClose === "ask" && !above.length) {
      await db.update(stackItems).set({ afterClose: "done" }).where(and(at, eq(stackItems.afterClose, "ask")));
      continue;
    }
    if (!closed.includes(item.position) || item.afterClose || !above.length) continue;
    // Only from no choice yet: another worker's pass over the same close asks once.
    const updated = await db
      .update(stackItems)
      .set({ afterClose: "ask" })
      .where(and(at, isNull(stackItems.afterClose)))
      .returning({ position: stackItems.position });
    if (!updated.length) continue;
    asked.push(item.position);
    if (run?.sessionId) {
      await db.insert(messages).values({
        sessionId: run.sessionId,
        role: "assistant",
        kind: "question",
        content: closedPrQuestion(item, above, codeHostTerms(host)),
        runId,
        meta: { closedStep: item.position },
      });
    }
  }
  // The question, or its withdrawal, shows up for everyone with the session open.
  if (run?.sessionId) await notifySession(db, run.sessionId);
  return asked;
}
