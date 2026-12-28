import { awaitingAfterClose, codeHostTerms, stackItemFromRow, type CodeHostKind } from "@gustwork/core";
import { messages, notifySession, runs, stackItems, type Db } from "@gustwork/db";
import { and, desc, eq } from "drizzle-orm";

/**
 * Starts a restack run on the stack's branch: it takes the stack over (as the
 * newest run on the branch), moves the open PRs above the merged ones and then
 * keeps syncing. Nobody started it, so it has no creator.
 */
export async function startRestack(db: Db, runId: string, merged: number[], enqueue: (runId: string) => Promise<void>, host: CodeHostKind = "github"): Promise<string | undefined> {
  const words = codeHostTerms(host);
  const [found] = await db.select().from(runs).where(eq(runs.id, runId));
  if (!found?.branch) return undefined;
  const run = await db.transaction(async (tx) => {
    // The same row lock the web app takes to continue a stack (a retry, an answer, a plan change),
    // and another worker's sync takes for its restack: only one of them starts a run.
    const [prev] = await tx.select().from(runs).where(eq(runs.id, runId)).for("update");
    if (!prev) return undefined;
    // Something else may have continued the stack since this sync read it. Compared by id, not by
    // time: a Date loses the microseconds Postgres keeps, so the run would look newer than itself.
    const [newest] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.workspaceId, prev.workspaceId), eq(runs.branch, prev.branch!)))
      .orderBy(desc(runs.createdAt))
      .limit(1);
    if (newest && newest.id !== prev.id) return undefined;
    const items = await tx.select().from(stackItems).where(eq(stackItems.runId, runId)).orderBy(stackItems.position);
    const [run] = await tx
      .insert(runs)
      .values({
        workspaceId: prev.workspaceId,
        sessionId: prev.sessionId,
        planVersionId: prev.planVersionId,
        blueprint: "restack-stack",
        inputs: { ...prev.inputs, stack: items.map((i) => stackItemFromRow(i, items.length)) },
        providerId: prev.providerId,
        environmentId: prev.environmentId,
        model: prev.model,
        harness: prev.harness,
        branch: prev.branch,
        branchPrefix: prev.branchPrefix,
        createdBy: null,
      })
      .returning();
    if (prev.sessionId) {
      const which = merged.map((p) => `${words.abbr} ${p}`).join(" and ");
      const them = merged.length === 1 ? "it" : "them";
      // A PR closed by hand above the merge holds back the PRs above it until someone answers.
      const closed = awaitingAfterClose(items.filter((i) => i.position > Math.min(...merged)));
      await tx.insert(messages).values({
        sessionId: prev.sessionId,
        role: "assistant",
        kind: "event",
        content: closed
          ? `${which} merged on ${words.name}. Restacking the open ${words.abbrs} above ${them} up to ${words.abbr} ${closed.position}, which was closed; the ${words.abbrs} above that move once someone says whether they still apply.`
          : `${which} merged on ${words.name}. Restacking the open ${words.abbrs} above ${them}.`,
        runId: run!.id,
      });
    }
    return run;
  });
  if (!run) return undefined;
  if (run.sessionId) await notifySession(db, run.sessionId);
  await enqueue(run.id);
  return run.id;
}
