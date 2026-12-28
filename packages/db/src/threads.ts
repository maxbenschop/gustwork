import { reanchor, type AnchorStatus } from "@gustwork/core";
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "./index";
import { comments, type planVersions } from "./schema";

type Version = Pick<typeof planVersions.$inferSelect, "id" | "version" | "content">;
type Thread = Pick<typeof comments.$inferSelect, "id" | "quote" | "originVersion">;
/** The database, or a transaction on it. */
export type Exec = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Moves one thread (its first comment and every reply) from `from` to `to`, re-anchored to
 * the same passage. When the passage is gone it stays on `from`, marked outdated.
 * Run it inside a transaction so a thread never ends up split across versions.
 */
export async function carryThread(tx: Exec, t: Thread, from: Version, to: Version): Promise<AnchorStatus> {
  const r = reanchor(from.content, to.content, t.quote);
  const originVersion = t.originVersion ?? from.version;
  if (r.status === "outdated") {
    await tx.update(comments).set({ anchor: "outdated", originVersion }).where(eq(comments.id, t.id));
  } else {
    await tx.update(comments).set({ planVersionId: to.id, quote: r.quote, anchor: r.status, originVersion }).where(eq(comments.id, t.id));
    await tx.update(comments).set({ planVersionId: to.id }).where(eq(comments.parentId, t.id));
  }
  return r.status;
}

/**
 * After a new plan version is written: moves every open thread on the previous version to
 * it, or leaves it behind marked outdated. Threads that were sent to the agent in a revision
 * get a reply saying which version addressed them; the agent never resolves a person's thread.
 */
export async function carryThreads(db: Db, prev: Version, next: Version, addressed: readonly string[]) {
  await db.transaction(async (tx) => {
    const open = await tx
      .select()
      .from(comments)
      .where(and(eq(comments.planVersionId, prev.id), isNull(comments.parentId), eq(comments.resolved, false)));
    for (const t of open) {
      if (t.anchor === "outdated") continue;
      const status = await carryThread(tx, t, prev, next);
      if (addressed.includes(t.id)) {
        await tx.insert(comments).values({
          planVersionId: status === "outdated" ? prev.id : next.id,
          parentId: t.id,
          kind: "comment",
          quote: t.quote,
          body: `Addressed in Version ${next.version}.`,
          author: "Agent",
        });
      }
    }
  });
}
