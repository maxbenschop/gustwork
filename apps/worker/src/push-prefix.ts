import { runs, type Db } from "@gustwork/db";
import { DEFAULT_PUSH_PREFIX } from "@gustwork/egress";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";

/**
 * The prefix the git gateway holds `run` to (#183). A run created since branch patterns stores
 * its own. A run that carries on another run's branch without one (an answer, a round of
 * addressing review feedback, a continued stack) takes the prefix of the run that made the
 * branch; only the web app and the worker write `runs`, so a stored prefix is never the
 * agent's choice. Otherwise `gustwork/`, as for every run from before.
 */
export async function pushPrefixOf(db: Db, run: Pick<typeof runs.$inferSelect, "workspaceId" | "branch" | "branchPrefix">): Promise<string> {
  if (run.branchPrefix) return run.branchPrefix;
  if (!run.branch) return DEFAULT_PUSH_PREFIX;
  const [owner] = await db
    .select({ prefix: runs.branchPrefix })
    .from(runs)
    .where(and(eq(runs.workspaceId, run.workspaceId), isNotNull(runs.branchPrefix), sql`(${runs.branch} = ${run.branch} or starts_with(${run.branch}, ${runs.branch} || '/'))`))
    .orderBy(asc(runs.createdAt))
    .limit(1);
  return owner?.prefix ?? DEFAULT_PUSH_PREFIX;
}
