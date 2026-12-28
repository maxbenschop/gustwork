import { budgets, businessUnits, modelCalls, organizations, providers, runs, teams, users, workspaceGuests, workspaces } from "@gustwork/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { billedTeamOf, runChecks } from "../src/run-checks";
import { testDb } from "./db";

/* Who a run is billed to and whether it may still start, against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let organizationId: string;
let ana: string;
let unitId: string;
let ownTeam: string;
let guestTeam: string;
let ws: typeof workspaces.$inferSelect;
beforeAll(async () => {
  organizationId = (await db.select({ id: organizations.id }).from(organizations).limit(1))[0]!.id;
  await db.execute(sql`select set_config('gustwork.organization_id', ${organizationId}, false)`);
});
beforeEach(async () => {
  await db.reset();
  await db.delete(budgets);
  await db.delete(providers);
  await db.delete(teams);
  await db.delete(businessUnits);
  await db.delete(users);
  ana = (await db.insert(users).values({ organizationId, name: "Ana", email: "ana@acme.com" }).returning())[0]!.id;
  unitId = (await db.insert(businessUnits).values({ name: "Retail" }).returning())[0]!.id;
  ownTeam = (await db.insert(teams).values({ organizationId, name: "Checkout", unitId }).returning())[0]!.id;
  guestTeam = (await db.insert(teams).values({ organizationId, name: "Payments" }).returning())[0]!.id;
  ws = (await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork", teamId: ownTeam }).returning())[0]!;
});

async function run(values: Partial<typeof runs.$inferInsert> = {}) {
  const [r] = await db.insert(runs).values({ workspaceId: ws.id, blueprint: "plan", inputs: {}, model: "claude-sonnet", harness: "auto", createdBy: ana, ...values }).returning();
  return r!;
}

describe("billedTeamOf", () => {
  it("is the run's own team when it has one, else the workspace's", () => {
    expect(billedTeamOf({ teamId: "guest" }, { teamId: "own" })).toBe("guest");
    expect(billedTeamOf({ teamId: null }, { teamId: "own" })).toBe("own");
    expect(billedTeamOf({ teamId: null }, { teamId: null })).toBeNull();
  });
});

describe("runChecks", () => {
  const checks = runChecks(db);

  it("billingOf: the billed team, that team's business unit and who started the run", async () => {
    expect(await checks.billingOf(await run(), ws)).toEqual({ teamId: ownTeam, unitId, userId: ana });
    // A guest team without a unit: no unit budget applies.
    expect(await checks.billingOf(await run({ teamId: guestTeam }), ws)).toEqual({ teamId: guestTeam, unitId: null, userId: ana });
  });

  it("runGuest: null for the workspace's own team, the guest entry while it may hand off, gone otherwise", async () => {
    expect(await checks.runGuest(await run(), ws)).toBeNull();
    expect(await checks.runGuest(await run({ teamId: ownTeam }), ws)).toBeNull();
    const guestRun = await run({ teamId: guestTeam });
    // No guest entry at all: the team was removed as a guest.
    expect(await checks.runGuest(guestRun, ws)).toEqual({ gone: true, name: "Payments", paths: [] });
    await db.insert(workspaceGuests).values({ workspaceId: ws.id, teamId: guestTeam, level: "hand_off", paths: ["web/"] });
    expect(await checks.runGuest(guestRun, ws)).toEqual({ gone: false, name: "Payments", paths: ["web/"] });
    await db.update(workspaceGuests).set({ level: "view" });
    expect((await checks.runGuest(guestRun, ws))?.gone).toBe(true);
  });

  it("refusal: a model the organization's policy no longer allows", async () => {
    const reason = await checks.refusal(await run({ model: "gpt-9" }), ws, { allowedModels: ["claude-*"] });
    expect(reason).toBe("Organization policy doesn't allow the model gpt-9. Pick another one, or ask an admin to change the policy.");
  });

  it("refusal: a provider agents can't run on, saved before the form said so, except for a run that only reviews (gustwork#403)", async () => {
    const [gemini] = await db.insert(providers).values({ name: "Google", kind: "vertex", protocol: "openai", baseUrl: "https://aiplatform.googleapis.com", settings: { region: "global", project: "acme-ai", auth: "environment" }, models: ["gemini-2.5-pro"] }).returning();
    const r = await run({ providerId: gemini!.id, model: "gemini-2.5-pro" });
    expect(await checks.refusal(r, ws, {})).toBe("Agents can't run on Gemini, because Google Vertex AI doesn't serve it through the Responses API they need. It works for reviews. Pick another model.");
    expect(await checks.refusal(r, ws, {}, false)).toBeNull();
  });

  it("refusal: a guest team that can no longer hand off here", async () => {
    const reason = await checks.refusal(await run({ teamId: guestTeam }), ws, {});
    expect(reason).toBe("Payments can no longer start work in this workspace. Ask an admin to add it as a guest team with Plan and hand off.");
  });

  it("refusal: a blocking team budget that is used up", async () => {
    const earlier = await run({ status: "succeeded" });
    await db.insert(modelCalls).values({ runId: earlier.id, model: "m", requestedModel: "m", path: "/v1/messages", status: 200, costUsd: 12, latencyMs: 1 });
    await db.insert(budgets).values({ organizationId, scope: "team", teamId: ownTeam, amountUsd: 10, blocks: true });
    expect(await checks.refusal(await run(), ws, {})).toMatch(/^Checkout .*New sessions and hand-offs are paused until/);
  });

  it("refusal: a model without a price under a budget that stops work, before a sandbox starts (gustwork#398)", async () => {
    const [local] = await db.insert(providers).values({ name: "Local", protocol: "openai", baseUrl: "http://llm.internal/v1", models: ["qwen3-coder"] }).returning();
    const r = await run({ providerId: local!.id, model: "qwen3-coder" });
    expect(await checks.refusal(r, ws, {})).toBeNull();
    await db.insert(budgets).values({ organizationId, scope: "org", amountUsd: 500, blocks: true });
    expect(await checks.refusal(r, ws, {})).toMatch(/^qwen3-coder has no price, so the \$500 budget of .* can't count it or stop it\. Pick another model, or ask an admin/);
    await db.update(providers).set({ prices: { "qwen3-coder": { input: 0, output: 0 } } });
    expect(await checks.refusal(r, ws, {})).toBeNull();
  });

  it("refusal: a provider's own budget only when it has no fallback to go to (gustwork#398)", async () => {
    const [claude] = await db.insert(providers).values({ name: "Anthropic", protocol: "openai", baseUrl: "https://api.openai.com/v1", models: ["gpt-6.3"] }).returning();
    const [local] = await db.insert(providers).values({ name: "Local", protocol: "openai", baseUrl: "http://llm.internal/v1", models: ["qwen3-coder"] }).returning();
    await db.insert(budgets).values({ organizationId, scope: "provider", providerId: local!.id, amountUsd: 500, blocks: true });
    const r = await run({ providerId: local!.id, model: "qwen3-coder" });
    expect(await checks.refusal(r, ws, {})).toMatch(/^qwen3-coder has no price, so the \$500 budget of Local/);
    await db.update(providers).set({ fallbacks: [{ providerId: claude!.id, model: "gpt-6.3" }] }).where(eq(providers.id, local!.id));
    expect(await checks.refusal(r, ws, {})).toBeNull();
  });

  it("refusal: null for a run that may start", async () => {
    await db.insert(workspaceGuests).values({ workspaceId: ws.id, teamId: guestTeam, level: "hand_off" });
    expect(await checks.refusal(await run(), ws, { allowedModels: ["claude-*"] })).toBeNull();
    expect(await checks.refusal(await run({ teamId: guestTeam }), ws, {})).toBeNull();
  });
});
