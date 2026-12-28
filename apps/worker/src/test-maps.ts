import { CONFIG_FILE, parseChecksConfig, type Forge } from "@gustwork/core";
import { runs, testMaps, workspaces, type Db } from "@gustwork/db";
import { and, asc, desc, eq, inArray, isNotNull, notInArray } from "drizzle-orm";

/** The blueprint that builds a coverage map (blueprints/map-tests.yaml). */
export const MAP_TESTS_BLUEPRINT = "map-tests";

export interface QueuedMap {
  repo: string;
  /** Set when a run was started. */
  runId?: string;
  /** Why no run was started. */
  skipped?: string;
}

/**
 * The nightly coverage maps (docs/test-selection.md): for each repository whose
 * `.gustwork/config.yml` on the base branch sets `tests.map`, starts a `map-tests`
 * run, unless the base's tip already has a map or a map run is still going.
 * One run per repository, in its oldest workspace. Nobody started it, so it has no creator.
 */
export async function queueTestMaps(db: Db, forge: (ws: typeof workspaces.$inferSelect) => Pick<Forge, "readFiles" | "branchHead">, enqueue: (runId: string) => Promise<void>): Promise<QueuedMap[]> {
  const all = await db.select().from(workspaces).orderBy(asc(workspaces.createdAt));
  const byRepo = new Map<string, (typeof all)[number]>();
  for (const ws of all) if (!byRepo.has(ws.repo.toLowerCase())) byRepo.set(ws.repo.toLowerCase(), ws);
  const out: QueuedMap[] = [];
  for (const [repo, ws] of byRepo) {
    try {
      const f = forge(ws);
      const dir = CONFIG_FILE.slice(0, CONFIG_FILE.lastIndexOf("/"));
      const [file] = await f.readFiles({ repo: ws.repo, ref: ws.baseBranch, dir, match: (n) => n === "config.yml" });
      if (!file) {
        out.push({ repo, skipped: `no ${CONFIG_FILE}` });
        continue;
      }
      let map: string | undefined;
      try {
        map = parseChecksConfig(file.content).tests?.map;
      } catch {
        out.push({ repo, skipped: `${CONFIG_FILE} is not valid` });
        continue;
      }
      if (!map) {
        out.push({ repo, skipped: "no tests.map" });
        continue;
      }
      const head = f.branchHead ? await f.branchHead({ repo: ws.repo, branch: ws.baseBranch }) : undefined;
      if (head) {
        const [have] = await db.select({ id: testMaps.id }).from(testMaps).where(and(eq(testMaps.repo, repo), eq(testMaps.commit, head))).limit(1);
        if (have) {
          out.push({ repo, skipped: `already mapped at ${head.slice(0, 7)}` });
          continue;
        }
      }
      const ids = all.filter((w) => w.repo.toLowerCase() === repo).map((w) => w.id);
      const [busy] = await db
        .select({ id: runs.id })
        .from(runs)
        .where(and(inArray(runs.workspaceId, ids), eq(runs.blueprint, MAP_TESTS_BLUEPRINT), inArray(runs.status, ["queued", "running"])))
        .limit(1);
      if (busy) {
        out.push({ repo, skipped: "a map run is still going" });
        continue;
      }
      // The environment the workspace's agents last changed code in: the map needs the same dependencies as its
      // tests. Questions, plans and reviews always run in the default one, so they say nothing about that.
      const [last] = await db
        .select({ environmentId: runs.environmentId })
        .from(runs)
        .where(and(eq(runs.workspaceId, ws.id), isNotNull(runs.environmentId), notInArray(runs.blueprint, ["research", "plan", "review-pr"])))
        .orderBy(desc(runs.createdAt))
        .limit(1);
      const [run] = await db
        .insert(runs)
        .values({ workspaceId: ws.id, blueprint: MAP_TESTS_BLUEPRINT, model: "none", harness: "auto", environmentId: last?.environmentId ?? null, createdBy: null })
        .returning({ id: runs.id });
      await enqueue(run!.id);
      out.push({ repo, runId: run!.id });
    } catch (err) {
      out.push({ repo, skipped: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}
