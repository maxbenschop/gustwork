/**
 * The budget a run's key gets on the model gateway (gustwork#197): the cap an organization sets in
 * Admin → Usage has to reach the gateway, not only the install's from the environment.
 */
import { organizations, type Db } from "@gustwork/db";
import { NO_USAGE, overBudget } from "@gustwork/gateway";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runBudget } from "../src/run-cap";
import { testDb } from "./db";

describe("a run's budget on the model gateway", { timeout: 60_000 }, () => {
  let db: Db;
  let organizationId: string;
  const setCap = (usd: number | null) => db.update(organizations).set({ runBudgetUsd: usd }).where(eq(organizations.id, organizationId));

  beforeAll(async () => {
    db = await testDb();
    organizationId = (await db.select({ id: organizations.id }).from(organizations).limit(1))[0]!.id;
  }, 60_000);
  beforeEach(() => setCap(null));

  it("is the install's when the organization chose no cap", async () => {
    expect(await runBudget(db, { tokens: 6_000_000 }, organizationId)).toEqual({ tokens: 6_000_000, usd: undefined });
    expect(await runBudget(db, { tokens: 6_000_000, usd: 50 }, organizationId)).toEqual({ tokens: 6_000_000, usd: 50 });
  });

  it("carries the organization's dollar cap, which stops the run at that amount", async () => {
    await setCap(25);
    const budget = await runBudget(db, { tokens: 6_000_000 }, organizationId);
    expect(budget).toEqual({ tokens: 6_000_000, usd: 25 });
    expect(overBudget({ usage: NO_USAGE, costUsd: 24.99, calls: 1 }, budget)).toBeUndefined();
    expect(overBudget({ usage: NO_USAGE, costUsd: 25, calls: 1 }, budget)).toContain("$25");
  });

  it("never goes above the install's dollar cap", async () => {
    await setCap(80);
    expect(await runBudget(db, { tokens: 6_000_000, usd: 50 }, organizationId)).toEqual({ tokens: 6_000_000, usd: 50 });
    await setCap(20);
    expect(await runBudget(db, { tokens: 6_000_000, usd: 50 }, organizationId)).toEqual({ tokens: 6_000_000, usd: 20 });
  });

  it("lets a run's own token budget win over the install's, and keeps the dollar cap", async () => {
    await setCap(25);
    expect(await runBudget(db, { tokens: 6_000_000 }, organizationId, { tokenBudget: 1_000_000 })).toEqual({ tokens: 1_000_000, usd: 25 });
    expect(await runBudget(db, { tokens: 6_000_000 }, organizationId, { tokenBudget: null })).toEqual({ tokens: 6_000_000, usd: 25 });
  });
});
