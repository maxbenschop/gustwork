/** HALL-2: coverage maps for test selection, on PGlite with Gustwork's schema. */
import { parseTestMap } from "@gustwork/core";
import { eq, sql } from "drizzle-orm";
import { migratedPglite, pgliteSystemDb } from "../src/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { KEEP_TEST_MAPS, pgTestMaps, saveTestMap } from "../src/test-maps";
import * as schema from "../src/schema";
import { testMaps } from "../src/schema";
import type { Db } from "../src/index";

const map = (test: string) => parseTestMap({ version: 1, tests: { [test]: ["src/a.ts"] } });

describe("test maps (Postgres)", () => {
  let db: Db;
  beforeAll(async () => {
    db = pgliteSystemDb(await migratedPglite());
    // The only organization: rows written without one belong to it.
    await db.insert(schema.organizations).values({ name: "Acme" });
  }, 60_000);

  it("finds the newest map at or before the merge base, by repository in any case", async () => {
    const store = pgTestMaps(db);
    await store.save({ repo: "Acme/API", commit: "c3", map: map("c3.test.ts"), source: "job" });
    await store.save({ repo: "acme/api", commit: "c5", map: map("c5.test.ts"), source: "upload" });
    await store.save({ repo: "acme/other", commit: "c1", map: map("other.test.ts"), source: "job" });
    // Newest first, as `git rev-list` prints them.
    const found = await store.find("acme/API", ["c1", "c2", "c3", "c4", "c5"]);
    expect(found).toEqual({ commit: "c3", behind: 2, map: map("c3.test.ts") });
    expect(await store.find("acme/api", ["c9"])).toBeUndefined();
    expect(await store.find("acme/api", [])).toBeUndefined();
  });

  it("replaces the map for a commit it already has", async () => {
    await saveTestMap(db, { repo: "acme/api", commit: "c3", map: map("again.test.ts"), source: "upload" });
    const rows = await db.select().from(testMaps).where(eq(testMaps.commit, "c3"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "upload", tests: 1, files: 1 });
    expect(Object.keys(rows[0]!.map.tests)).toEqual(["again.test.ts"]);
  });

  it("keeps only the newest maps per repository", async () => {
    for (let i = 0; i < KEEP_TEST_MAPS + 5; i++) {
      await saveTestMap(db, { repo: "acme/busy", commit: `b${i}`, map: map("t.test.ts"), source: "job" });
      // Distinct timestamps, so "newest" is well defined.
      await new Promise((r) => setTimeout(r, 2));
    }
    const rows = await db.select({ commit: testMaps.commit }).from(testMaps).where(eq(testMaps.repo, "acme/busy"));
    expect(rows).toHaveLength(KEEP_TEST_MAPS);
    expect(rows.map((r) => r.commit)).not.toContain("b0");
    expect(rows.map((r) => r.commit)).toContain(`b${KEEP_TEST_MAPS + 4}`);
  });
});
