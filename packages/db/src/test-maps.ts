import type { TestMap, TestMapStore } from "@gustwork/core";
import { and, desc, eq, inArray, lt } from "drizzle-orm";
import type { Exec } from "./threads";
import { testMaps } from "./schema";

/** Maps kept per repository. Older ones are deleted when a new one is saved: selection only looks back a few hundred commits. */
export const KEEP_TEST_MAPS = 30;

/** Stores or replaces the map for `repo` at `commit`, and prunes the oldest beyond KEEP_TEST_MAPS. */
export async function saveTestMap(db: Exec, input: { repo: string; commit: string; map: TestMap; source: "job" | "upload"; runId?: string; uploadedBy?: string }) {
  const row = {
    repo: input.repo.toLowerCase(),
    commit: input.commit,
    source: input.source,
    map: input.map,
    tests: Object.keys(input.map.tests).length,
    files: input.map.files.length,
    runId: input.runId ?? null,
    uploadedBy: input.uploadedBy ?? null,
  };
  await db
    .insert(testMaps)
    .values(row)
    .onConflictDoUpdate({ target: [testMaps.organizationId, testMaps.repo, testMaps.commit], set: { ...row, createdAt: new Date() } });
  const [cutoff] = await db
    .select({ createdAt: testMaps.createdAt })
    .from(testMaps)
    .where(eq(testMaps.repo, row.repo))
    .orderBy(desc(testMaps.createdAt))
    .offset(KEEP_TEST_MAPS - 1)
    .limit(1);
  if (cutoff) await db.delete(testMaps).where(and(eq(testMaps.repo, row.repo), lt(testMaps.createdAt, cutoff.createdAt)));
  return row;
}

/** The worker's TestMapStore. */
export function pgTestMaps(db: Exec, o: { runId?: string } = {}): TestMapStore {
  return {
    async find(repo, commits) {
      if (!commits.length) return undefined;
      const rows = await db
        .select({ commit: testMaps.commit })
        .from(testMaps)
        .where(and(eq(testMaps.repo, repo.toLowerCase()), inArray(testMaps.commit, commits)));
      const have = new Set(rows.map((r) => r.commit));
      const behind = commits.findIndex((c) => have.has(c));
      if (behind < 0) return undefined;
      const commit = commits[behind]!;
      const [row] = await db
        .select({ map: testMaps.map })
        .from(testMaps)
        .where(and(eq(testMaps.repo, repo.toLowerCase()), eq(testMaps.commit, commit)));
      return row ? { commit, behind, map: row.map } : undefined;
    },
    async save(input) {
      await saveTestMap(db, { ...input, runId: input.runId ?? o.runId });
    },
  };
}
