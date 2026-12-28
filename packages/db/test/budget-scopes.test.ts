/**
 * gustwork#224: budgets that count sandbox time, and budgets for one person or one business unit.
 * On PGlite with the real migrations, as the scoped application role, so the numbers are the ones
 * the web app and the worker's preflight read (`budgetsWithSpend`).
 */
import type { PGlite } from "@electric-sql/pglite";
import { checkBudgets, hardStop } from "@gustwork/core";
import { beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/index";
import { closeEndedMonth, monthState, reopenMonth } from "../src/chargeback";
import { budgetsWithSpend } from "../src/policy";
import * as schema from "../src/schema";
import { scopedDb } from "../src/tenancy";
import { migratedPglite, pglitePool, pgliteSystemDb } from "../src/testing";

describe("person, unit and sandbox budgets (Postgres)", { timeout: 60_000 }, () => {
  let pg: PGlite;
  let db: Db;
  let org: string;
  const id: Record<string, string> = {};
  const now = new Date();
  const earlier = new Date(now.getTime() - 60_000);
  const HOUR = 3_600_000;

  const budget = async (name: string, b: Partial<typeof schema.budgets.$inferInsert> & Pick<typeof schema.budgets.$inferInsert, "scope" | "amountUsd">) =>
    (id[name] = (await db.insert(schema.budgets).values({ organizationId: org, blocks: true, ...b }).returning())[0]!.id);
  const run = async (workspaceId: string, createdBy: string, costs: number[], sandbox: { ms: number; rate: number | null } = { ms: 0, rate: null }) => {
    const [r] = await db
      .insert(schema.runs)
      .values({ organizationId: org, workspaceId, blueprint: "implement", model: "m", harness: "auto", createdBy, startedAt: earlier, sandboxMs: sandbox.ms, sandboxRateUsd: sandbox.rate })
      .returning();
    for (const costUsd of costs) await db.insert(schema.modelCalls).values({ organizationId: org, runId: r!.id, model: "m", requestedModel: "m", path: "/v1/messages", status: 200, latencyMs: 1, costUsd, createdAt: earlier });
  };

  beforeAll(async () => {
    pg = await migratedPglite();
    org = (await pgliteSystemDb(pg).insert(schema.organizations).values({ name: "Acme", slug: "acme" }).returning())[0]!.id;
    db = scopedDb(pglitePool(pg), () => org);
    id.money = (await db.insert(schema.businessUnits).values({ organizationId: org, name: "Money" }).returning())[0]!.id;
    id.payments = (await db.insert(schema.teams).values({ organizationId: org, name: "Payments", unitId: id.money }).returning())[0]!.id;
    id.platform = (await db.insert(schema.teams).values({ organizationId: org, name: "Platform" }).returning())[0]!.id;
    for (const name of ["Pat", "Mel"]) id[name] = (await db.insert(schema.users).values({ organizationId: org, name, email: `${name}@acme.test` }).returning())[0]!.id;
    id.wsPay = (await db.insert(schema.workspaces).values({ organizationId: org, name: "pay", repo: "acme/pay", teamId: id.payments }).returning())[0]!.id;
    id.wsPlat = (await db.insert(schema.workspaces).values({ organizationId: org, name: "plat", repo: "acme/plat", teamId: id.platform }).returning())[0]!.id;

    await run(id.wsPay!, id.Pat!, [4], { ms: 2 * HOUR, rate: 3 }); // $4 on models, $6 of sandbox time
    await run(id.wsPlat!, id.Pat!, [1]); // Pat in another team, outside the unit
    await run(id.wsPay!, id.Mel!, [2], { ms: HOUR, rate: null }); // sandbox time without a rate counts as $0

    await budget("teamModel", { scope: "team", teamId: id.payments, amountUsd: 10 });
    await budget("teamSandbox", { scope: "team", teamId: id.payments, amountUsd: 10, includesSandbox: true });
    await budget("pat", { scope: "person", userId: id.Pat, amountUsd: 20, includesSandbox: true });
    await budget("money", { scope: "unit", unitId: id.money, amountUsd: 20 });
    await budget("orgSandbox", { scope: "org", amountUsd: 1000, includesSandbox: true });
  });

  const spent = async () => Object.fromEntries((await budgetsWithSpend(db, now)).map((b) => [Object.keys(id).find((k) => id[k] === b.id), [b.spentUsd, b.sandboxUsd]]));

  it("counts model spend, plus sandbox time at each run's rate when the budget says so", async () => {
    expect(await spent()).toEqual({
      teamModel: [6, 0],
      teamSandbox: [12, 6],
      // Every run Pat started, in any team: $4 + $6 + $1.
      pat: [11, 6],
      // Every team in the unit, models only.
      money: [6, 0],
      orgSandbox: [13, 6],
    });
  });

  it("names person and unit budgets", async () => {
    const names = Object.fromEntries((await budgetsWithSpend(db, now)).map((b) => [b.scope, b.name]));
    expect(names).toMatchObject({ person: "Pat", unit: "Money" });
  });

  it("blocks new hand-offs once sandbox hours push a budget that counts them over, where model spend alone would not", async () => {
    const budgets = await budgetsWithSpend(db, now);
    const mel = { teamId: id.payments!, providerId: null, userId: id.Mel!, unitId: id.money! };
    const d = checkBudgets(budgets, mel, now);
    expect(d.allowed).toBe(false);
    expect(d.budget?.id).toBe(id.teamSandbox);
    // The same amount counting models only ($6 of $10) would let the work start.
    expect(checkBudgets(budgets.filter((b) => b.id !== id.teamSandbox), mel, now).allowed).toBe(true);
    // The gateway's backstop reads the same total: 120% is past 105%.
    expect(hardStop(budgets, { ...mel, providerId: "p" }, now)).toMatch(/^Payments has used 120%/);
  });

  it("blocks a person's work in every team once their own budget is used up, and the strictest wins", async () => {
    // Models only: Pat's $4 + $1.
    await db.insert(schema.budgets).values({ organizationId: org, scope: "person", userId: id.Pat, amountUsd: 5, blocks: true });
    const budgets = await budgetsWithSpend(db, now);
    const d = checkBudgets(budgets, { teamId: id.platform!, providerId: null, userId: id.Pat!, unitId: null }, now);
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/^Pat has used 100% of their \$5\.00 /);
    // Mel in Platform is under every budget that applies to her.
    expect(checkBudgets(budgets, { teamId: id.platform!, providerId: null, userId: id.Mel!, unitId: null }, now).allowed).toBe(true);
  });

  it("names the models whose calls it can't count, because they had no price (gustwork#398)", async () => {
    const before = await spent();
    expect((await budgetsWithSpend(db, now)).map((b) => b.uncounted)).toEqual((await budgetsWithSpend(db, now)).map(() => []));
    const [r] = await db.insert(schema.runs).values({ organizationId: org, workspaceId: id.wsPay!, blueprint: "implement", model: "qwen3-coder", harness: "auto", createdBy: id.Mel, startedAt: earlier }).returning();
    const call = { organizationId: org, runId: r!.id, model: "qwen3-coder", requestedModel: "qwen3-coder", path: "/chat/completions", latencyMs: 1, createdAt: earlier };
    await db.insert(schema.modelCalls).values([
      { ...call, status: 200, inputTokens: 5_000 },
      { ...call, status: 200, inputTokens: 7_000 },
      // Free by its own price, so counted; and one that failed, which cost nothing.
      { ...call, model: "free", status: 200, costUsd: 0 },
      { ...call, status: 503 },
    ]);
    const uncounted = Object.fromEntries((await budgetsWithSpend(db, now)).map((b) => [Object.keys(id).find((k) => id[k] === b.id), b.uncounted]));
    const two = [{ model: "qwen3-coder", calls: 2 }];
    expect(uncounted).toMatchObject({ teamModel: two, teamSandbox: two, money: two, orgSandbox: two, pat: [] });
    expect(await spent()).toEqual(before);
  });

  it("closes the month that ended once, and leaves a month someone reopened open", async () => {
    const jan2 = new Date("2027-01-02T00:05:00Z");
    expect(await closeEndedMonth(db, jan2)).toBe("2026-12");
    expect((await monthState(db, "2026-12"))?.closedBy).toBeNull();
    expect(await closeEndedMonth(db, jan2)).toBeNull();
    expect(await reopenMonth(db, "2026-12", id.Pat!, jan2)).toBe(true);
    expect(await closeEndedMonth(db, new Date("2027-01-03T00:05:00Z"))).toBeNull();
    expect((await monthState(db, "2026-12"))?.closedAt).toBeNull();
  });
});
