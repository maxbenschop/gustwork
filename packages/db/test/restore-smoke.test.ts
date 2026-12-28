/**
 * Checks a database restored by `pnpm gustwork restore` (CI's backup-restore job,
 * docs/backup-and-restore.md). Skipped unless GUSTWORK_RESTORE_SMOKE=1, because it
 * needs a restored copy of the seeded demo database at DATABASE_URL.
 */
import { eq, isNotNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { INTERRUPTED_ERROR } from "../src/backup";
import { type Db, createDb, decryptSecret, organizations, providers, runs, workspaces } from "../src/index";

describe.skipIf(process.env.GUSTWORK_RESTORE_SMOKE !== "1")("a restored install", () => {
  let db: Db;
  beforeAll(() => {
    db = createDb();
  });
  afterAll(() => db?.$client.end());

  it("has the seeded data", async () => {
    expect(await db.select().from(organizations)).toHaveLength(1);
    expect((await db.select().from(workspaces)).length).toBeGreaterThan(0);
  });

  it("marked runs that were in progress as interrupted", async () => {
    expect(await db.select().from(runs).where(eq(runs.status, "running"))).toEqual([]);
    const interrupted = await db.select().from(runs).where(eq(runs.error, INTERRUPTED_ERROR));
    expect(interrupted.length).toBeGreaterThan(0);
    expect(interrupted.every((r) => r.status === "failed" && r.finishedAt)).toBe(true);
  });

  it("can decrypt provider keys with GUSTWORK_SECRET_KEY", async () => {
    const rows = await db.select().from(providers).where(isNotNull(providers.apiKeyEnc));
    expect(rows.length).toBeGreaterThan(0);
    for (const p of rows) expect(decryptSecret(p.apiKeyEnc!)).toMatch(/^sk-/);
  });
});
