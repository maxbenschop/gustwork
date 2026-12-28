import { eq, sql } from "drizzle-orm";
import { codeFiles, codeRepos, codeSymbols } from "./schema";
import type { Exec } from "./threads";

/**
 * Excludes a repository from code search, deleting its index at once, or
 * includes it again (queue it for indexing afterwards). Takes the same lock
 * as the indexer, so an index in progress can't write the files back.
 * Returns the repository's name, or undefined when there is no such row.
 */
export async function setCodeRepoExcluded(tx: Exec, id: string, excluded: boolean): Promise<string | undefined> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-code:${id}`}))`);
  const [row] = await tx
    .update(codeRepos)
    .set(excluded ? { excluded, status: "queued", commitSha: null, indexedAt: null, fileCount: 0, bytes: 0, symbolCount: 0, notes: "", error: null } : { excluded, status: "queued" })
    .where(eq(codeRepos.id, id))
    .returning({ repo: codeRepos.repo });
  if (excluded) {
    await tx.delete(codeSymbols).where(eq(codeSymbols.repoId, id));
    await tx.delete(codeFiles).where(eq(codeFiles.repoId, id));
  }
  return row?.repo;
}
