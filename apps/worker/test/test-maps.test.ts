import { parseTestMap } from "@gustwork/core";
import { environments, runs, saveTestMap, workspaces } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { queueTestMaps } from "../src/test-maps";
import { testDb } from "./db";

/* HALL-2: the nightly coverage-map runs, against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});
beforeEach(() => db.reset());

const configs: Record<string, string> = {
  "acme/api": "tests:\n  run: pnpm vitest run {files}\n  map: node scripts/map-tests.mjs\n",
  "acme/web": "checks: [pnpm lint]\n",
  "acme/broken": "tests:\n  nope: 1\n",
};
const forge = () => ({
  readFiles: async ({ repo }: { repo: string }) => (configs[repo] ? [{ path: ".gustwork/config.yml", content: configs[repo]! }] : []),
  branchHead: async () => "head1",
});

describe("queueTestMaps", () => {
  it("starts one map run per repository that sets tests.map, and says why it skipped the others", async () => {
    await db.insert(workspaces).values([
      { name: "API", repo: "acme/api" },
      { name: "API again", repo: "Acme/API" },
      { name: "Web", repo: "acme/web" },
      { name: "Broken", repo: "acme/broken" },
      { name: "Bare", repo: "acme/bare" },
    ]);
    const enqueued: string[] = [];
    const out = await queueTestMaps(db, forge, async (id) => void enqueued.push(id));
    const started = out.filter((o) => o.runId);
    expect(started.map((o) => o.repo)).toEqual(["acme/api"]);
    expect(enqueued).toEqual([started[0]!.runId]);
    const [run] = await db.select().from(runs).where(eq(runs.id, started[0]!.runId!));
    expect(run).toMatchObject({ blueprint: "map-tests", status: "queued", createdBy: null });
    expect(Object.fromEntries(out.filter((o) => o.skipped).map((o) => [o.repo, o.skipped]))).toEqual({
      "acme/web": "no tests.map",
      "acme/broken": ".gustwork/config.yml is not valid",
      "acme/bare": "no .gustwork/config.yml",
    });
  });

  it("uses the environment the last code change ran in, not the default one a later plan or review ran in", async () => {
    const [ws] = await db.insert(workspaces).values({ name: "API", repo: "acme/api" }).returning();
    const [picked, byDefault] = await db.insert(environments).values([{ name: "ruby", image: "img" }, { name: "default", image: "img", isDefault: true }]).returning();
    const row = { workspaceId: ws!.id, status: "succeeded" as const, model: "m", harness: "auto" };
    await db.insert(runs).values({ ...row, blueprint: "implement-plan", environmentId: picked!.id, createdAt: new Date(Date.now() - 60_000) });
    await db.insert(runs).values({ ...row, blueprint: "plan", environmentId: byDefault!.id });
    const [out] = await queueTestMaps(db, forge, async () => {});
    expect((await db.select().from(runs).where(eq(runs.id, out!.runId!)))[0]!.environmentId).toBe(picked!.id);
  });

  it("skips a repository whose base tip is already mapped, or whose map run is still going", async () => {
    await db.insert(workspaces).values({ name: "API", repo: "acme/api" });
    await saveTestMap(db, { repo: "acme/api", commit: "head1", map: parseTestMap({ version: 1, tests: { "a.test.ts": ["a.ts"] } }), source: "upload" });
    expect(await queueTestMaps(db, forge, async () => {})).toEqual([{ repo: "acme/api", skipped: "already mapped at head1" }]);

    await db.reset();
    const [ws2] = await db.insert(workspaces).values({ name: "API", repo: "acme/api" }).returning();
    await db.insert(runs).values({ workspaceId: ws2!.id, blueprint: "map-tests", status: "running", model: "none", harness: "auto" });
    expect(await queueTestMaps(db, forge, async () => {})).toEqual([{ repo: "acme/api", skipped: "a map run is still going" }]);
  });
});
