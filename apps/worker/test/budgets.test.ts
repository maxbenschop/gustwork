import { budgetAlerts, budgets as budgetRows, businessUnitAdmins, businessUnits, encryptSecret, modelCalls, notifications as inbox, organizations, providers, runs, teamMembers, teams, users, workspaces } from "@gustwork/db";
import type { Route } from "@gustwork/gateway";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { budgets, NO_TEAM } from "../src/budgets";
import { testDb } from "./db";

/* Budgets as the gateway and the stack runner see them, and their alerts, against a real Postgres (PGlite by default, see ./db.ts). */

process.env.GUSTWORK_SECRET_KEY ??= Buffer.alloc(32, 7).toString("base64");

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let organizationId: string;
let ana: string; // admin
let ben: string; // team lead
let cy: string; // member
let teamId: string;
let unitId: string;
let providerId: string;
let workspaceId: string;
beforeAll(async () => {
  organizationId = (await db.select({ id: organizations.id }).from(organizations).limit(1))[0]!.id;
  await db.execute(sql`select set_config('gustwork.organization_id', ${organizationId}, false)`);
});
beforeEach(async () => {
  await db.reset();
  await db.delete(budgetRows);
  await db.delete(providers);
  await db.delete(teams);
  await db.delete(businessUnits);
  await db.delete(users);
  const people = await db
    .insert(users)
    .values([
      { organizationId, name: "Ana", email: "ana@acme.com", role: "admin" },
      { organizationId, name: "Ben", email: "ben@acme.com" },
      { organizationId, name: "Cy", email: "cy@acme.com" },
    ])
    .returning();
  [ana, ben, cy] = people.map((p) => p.id) as [string, string, string];
  unitId = (await db.insert(businessUnits).values({ name: "Retail" }).returning())[0]!.id;
  teamId = (await db.insert(teams).values({ organizationId, name: "Checkout", unitId }).returning())[0]!.id;
  await db.insert(teamMembers).values([
    { organizationId, teamId, userId: ben, lead: true },
    { organizationId, teamId, userId: cy },
  ]);
  await db.insert(businessUnitAdmins).values({ unitId, userId: cy });
  providerId = (await db.insert(providers).values({ name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com" }).returning())[0]!.id;
  workspaceId = (await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork", teamId }).returning())[0]!.id;
});

/** `usd` of model spend this month, billed to the workspace's team and started by `cy`. */
async function spend(usd: number) {
  const [r] = await db.insert(runs).values({ workspaceId, blueprint: "plan", inputs: {}, model: "m", harness: "auto", createdBy: cy, status: "succeeded" }).returning();
  await db.insert(modelCalls).values({ runId: r!.id, providerId, model: "m", requestedModel: "m", path: "/v1/messages", status: 200, costUsd: usd, latencyMs: 1 });
}

const fakeNotifications = { configured: async () => ({ email: false, slack: false }), channels: async () => ({}), baseUrl: async () => "https://gustwork.acme.com" };
function make() {
  const posted: { webhook: string; text: string }[] = [];
  const lines: string[] = [];
  const b = budgets({
    db,
    notifications: fakeNotifications,
    postToSlack: async (webhook, text) => void posted.push({ webhook, text }),
    log: { log: (l: string) => void lines.push(l), error: () => {} },
  });
  return { b, posted, lines };
}
const route = (): Route => ({ providerId, providerName: "Anthropic", model: "m", protocol: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "" });
const billed = () => ({ teamId, unitId, userId: cy });

describe("preflight", () => {
  it("skips a provider whose blocking budget is used up, so the gateway falls back", async () => {
    await db.insert(budgetRows).values({ organizationId, scope: "provider", providerId, amountUsd: 5, blocks: true });
    await spend(6);
    expect(await make().b.preflight(route(), billed())).toBe("Anthropic has used its monthly budget of $5");
  });

  it("lets the call through within budget, and with a provider budget that doesn't block", async () => {
    await db.insert(budgetRows).values({ organizationId, scope: "provider", providerId, amountUsd: 5, blocks: false });
    await spend(6);
    expect(await make().b.preflight(route(), billed())).toBeUndefined();
  });

  it("stops the run once a blocking team budget is well past 100%", async () => {
    await db.insert(budgetRows).values({ organizationId, scope: "team", teamId, amountUsd: 10, blocks: true });
    await spend(11);
    expect(await make().b.preflight(route(), billed())).toMatch(/The run was stopped so it can't spend more\.$/);
    // An eval belongs to no team: the team's budget doesn't stop it.
    expect(await make().b.preflight(route(), NO_TEAM)).toBeUndefined();
  });
});

describe("a model without a price (gustwork#398)", () => {
  const priced = (): Route => ({ ...route(), prices: { m: { input: 1, output: 5 } } });

  it("isn't called under a budget that stops work, whose limit it could pass unseen", async () => {
    await db.insert(budgetRows).values({ organizationId, scope: "team", teamId, amountUsd: 10, blocks: true });
    const { b } = make();
    expect(await b.preflight(route(), billed())).toMatch(/^m has no price, so the \$10 budget of Checkout can't count it or stop it\./);
    expect(await b.preflight(priced(), billed())).toBeUndefined();
    // Another team's work isn't under that budget.
    expect(await b.preflight(route(), NO_TEAM)).toBeUndefined();
  });

  it("is skipped for the provider's fallbacks when the provider's budget blocks", async () => {
    await db.insert(budgetRows).values({ organizationId, scope: "provider", providerId, amountUsd: 5, blocks: true });
    const { b } = make();
    expect(await b.preflight(route(), billed())).toMatch(/^m has no price, so the \$5\.00 budget of Anthropic/);
    expect(await b.preflight({ ...route(), providerId: "another" }, billed())).toBeUndefined();
  });

  it("is named in the alerts of a budget that only alerts", async () => {
    await db.insert(budgetRows).values({ organizationId, scope: "team", teamId, amountUsd: 10, alertAt: [50] });
    await spend(6);
    const [r] = await db.insert(runs).values({ workspaceId, blueprint: "plan", inputs: {}, model: "qwen3-coder", harness: "auto", createdBy: cy, status: "succeeded" }).returning();
    await db.insert(modelCalls).values({ runId: r!.id, providerId, model: "qwen3-coder", requestedModel: "qwen3-coder", path: "/v1/messages", status: 200, latencyMs: 1 });
    const { b, lines } = make();
    await b.sendAlerts(workspaceId, billed(), providerId);
    expect(lines[0]).toMatch(/^\[budget\] Checkout has used 60% of its \$10 \w+ budget, not counting 1 call without a price \(qwen3-coder\)\.$/);
  });
});

describe("gate", () => {
  it("is null within budget and the budget's reason once a blocking one is used up", async () => {
    const { b } = make();
    expect(await b.gate(billed(), providerId)).toBeNull();
    await db.insert(budgetRows).values({ organizationId, scope: "team", teamId, amountUsd: 10, blocks: true });
    await spend(10);
    // A fresh look, not the cache: the budget added after the first call counts.
    expect(await b.gate(billed(), providerId)).toMatch(/^Checkout .*New sessions and hand-offs are paused until/);
  });
});

describe("sendAlerts", () => {
  it("sends each level once, to the inbox and the budget's Slack webhook", async () => {
    const [row] = await db
      .insert(budgetRows)
      .values({ organizationId, scope: "team", teamId, amountUsd: 10, alertAt: [50, 100], blocks: true, slackWebhookEnc: encryptSecret("https://hooks.slack.com/T/B/x") })
      .returning();
    await spend(6);
    const { b, posted, lines } = make();
    await b.sendAlerts(workspaceId, billed(), providerId);
    await b.sendAlerts(workspaceId, billed(), providerId);
    expect((await db.select().from(budgetAlerts).where(eq(budgetAlerts.budgetId, row!.id))).map((a) => a.percent)).toEqual([50]);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.webhook).toBe("https://hooks.slack.com/T/B/x");
    expect(lines).toHaveLength(1);
    // The team's lead hears of it; the member doesn't.
    const items = await db.select().from(inbox).where(eq(inbox.event, "budget_alert"));
    expect(items.map((i) => i.userId)).toEqual([ben]);
    expect(items[0]).toMatchObject({ title: "Checkout budget", href: "/admin/usage" });
  });

  it("says what blocking means once a budget reaches 100%", async () => {
    await db.insert(budgetRows).values({ organizationId, scope: "team", teamId, amountUsd: 10, alertAt: [100], blocks: true });
    await spend(10);
    const { b, lines } = make();
    await b.sendAlerts(workspaceId, billed(), providerId);
    expect(lines[0]).toMatch(/New sessions and hand-offs are paused until next month; runs in progress finish\.$/);
  });

  it("skips budgets that don't apply to the run", async () => {
    const other = (await db.insert(teams).values({ organizationId, name: "Payments" }).returning())[0]!.id;
    await db.insert(budgetRows).values({ organizationId, scope: "team", teamId: other, amountUsd: 1, alertAt: [50] });
    await spend(5);
    const { b, lines } = make();
    await b.sendAlerts(workspaceId, billed(), providerId);
    expect(lines).toEqual([]);
    expect(await db.select().from(budgetAlerts)).toEqual([]);
  });
});

describe("recipients", () => {
  type B = Parameters<ReturnType<typeof budgets>["recipients"]>[0];
  const budget = (scope: B["scope"], scopeId: string | null, row: Partial<B["row"]> = {}) => ({ scope, scopeId, row: { notifyLeads: true, notifyAdmins: false, ...row } }) as unknown as B;
  const r = (b: B) => make().b.recipients(b).then((ids) => [...ids].sort());

  it("a team's budget: its leads, and admins only when asked", async () => {
    expect(await r(budget("team", teamId))).toEqual([ben]);
    expect(await r(budget("team", teamId, { notifyAdmins: true }))).toEqual([ana, ben].sort());
    expect(await r(budget("team", teamId, { notifyLeads: false }))).toEqual([]);
  });

  it("a person's budget: the person and the leads of their teams", async () => {
    expect(await r(budget("person", cy))).toEqual([ben, cy].sort());
  });

  it("a business unit's budget: its admins", async () => {
    expect(await r(budget("unit", unitId))).toEqual([cy]);
  });

  it("the organization's and a provider's budgets: always the active admins", async () => {
    expect(await r(budget("org", null, { notifyLeads: false }))).toEqual([ana]);
    expect(await r(budget("provider", providerId, { notifyLeads: false }))).toEqual([ana]);
    await db.update(users).set({ status: "removed" }).where(eq(users.id, ana));
    expect(await r(budget("org", null))).toEqual([]);
  });
});
