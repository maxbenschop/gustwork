/**
 * The pickers' options against a real Postgres (PGlite with Gustwork's migrations): a team's
 * defaults (gustwork#220) put its model first and mark its environment as the default.
 */
import type { PGlite } from "@electric-sql/pglite";
import { resolveRole } from "@gustwork/core";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

const state = vi.hoisted(() => ({ org: "", pg: null as unknown }));

vi.mock("server-only", () => ({}));
// Outside a React server render `cache` would remember across tests; each call loads afresh here.
vi.mock("react", async (orig) => ({ ...(await orig<typeof import("react")>()), cache: <T,>(fn: T) => fn }));
vi.mock("@/lib/db", async () => {
  const { contextDb } = await import("@gustwork/db");
  const { pglitePool } = await import("@gustwork/db/testing");
  const pool = { connect: () => pglitePool(state.pg as PGlite).connect() };
  return { db: contextDb(() => state.org, pool), currentOrganizationId: async () => state.org, requestOrganizationId: async () => state.org };
});

const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
const { schema: s } = await import("@gustwork/db");
const { eq } = await import("drizzle-orm");
const { environmentOptions, modelOptions } = await import("./policy");

let system: ReturnType<typeof pgliteSystemDb>;
const ids = { team: "", plain: "", provider: "", envDefault: "", envLocked: "" };
const actor = () => ({ id: "u", name: "Ana", email: "ana@example.com", organizationId: state.org, role: resolveRole("owner"), teams: [], leads: [] });

beforeAll(async () => {
  const pg = await migratedPglite();
  state.pg = pg;
  system = pgliteSystemDb(pg);
  const [org] = await system.insert(s.organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning();
  state.org = org!.id;
  const [p] = await system.insert(s.providers).values({ organizationId: org!.id, name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", models: ["claude-sonnet-5-5", "claude-opus-5-5"] }).returning();
  const [e1] = await system.insert(s.environments).values({ organizationId: org!.id, name: "default", image: "img", isDefault: true }).returning();
  const [e2] = await system.insert(s.environments).values({ organizationId: org!.id, name: "locked-down", image: "img" }).returning();
  const [t] = await system.insert(s.teams).values({ organizationId: org!.id, name: "Payments", defaults: { model: `${p!.id}::claude-opus-5-5`, environmentId: e2!.id } }).returning();
  const [plain] = await system.insert(s.teams).values({ organizationId: org!.id, name: "Front end" }).returning();
  Object.assign(ids, { team: t!.id, plain: plain!.id, provider: p!.id, envDefault: e1!.id, envLocked: e2!.id });
}, 120_000);

describe("pickers and team defaults (gustwork#220)", () => {
  it("lists the team's default model first, so pickers preselect it", async () => {
    const { options } = await modelOptions(actor(), { teamId: ids.team });
    expect(options.map((o) => o.value)).toEqual([`${ids.provider}::claude-opus-5-5`, `${ids.provider}::claude-sonnet-5-5`]);
    // Another team keeps the organization's order.
    expect((await modelOptions(actor(), { teamId: ids.plain })).options[0]!.value).toBe(`${ids.provider}::claude-sonnet-5-5`);
  });

  it("marks the team's default environment instead of the organization's", async () => {
    const options = await environmentOptions(actor(), { teamId: ids.team });
    expect(options.filter((o) => o.isDefault).map((o) => o.id)).toEqual([ids.envLocked]);
    expect((await environmentOptions(actor(), { teamId: ids.plain })).filter((o) => o.isDefault).map((o) => o.id)).toEqual([ids.envDefault]);
  });

  it("skips a default the team's Access no longer allows", async () => {
    await system.update(s.teams).set({ access: { environments: [ids.envDefault] } }).where(eq(s.teams.id, ids.team));
    const options = await environmentOptions(actor(), { teamId: ids.team });
    expect(options.map((o) => ({ id: o.id, isDefault: o.isDefault }))).toEqual([{ id: ids.envDefault, isDefault: true }]);
  });
});

describe("models agents can't run on (gustwork#403)", () => {
  const g = { gemini: "" };
  beforeAll(async () => {
    const [p] = await system
      .insert(s.providers)
      .values({ organizationId: state.org, name: "Google", kind: "vertex", protocol: "openai", baseUrl: "https://aiplatform.googleapis.com", settings: { region: "global", project: "acme-ai", auth: "environment" }, models: ["gemini-2.5-pro"] })
      .returning();
    g.gemini = `${p!.id}::gemini-2.5-pro`;
    return async () => void (await system.delete(s.providers).where(eq(s.providers.id, p!.id)));
  });
  const values = async (work?: "agent" | "review") => (await modelOptions(actor(), { teamId: ids.plain }, work)).options.map((o) => o.value);

  it("are offered for reviews, and nowhere an agent starts", async () => {
    expect(await values()).not.toContain(g.gemini);
    expect(await values("review")).toContain(g.gemini);
    expect((await values("review")).length).toBe((await values()).length + 1);
  });

  it("start a review, and tell someone who picks one for an agent anyway why it can't", async () => {
    const { runTarget } = await import("./policy");
    await expect(runTarget(actor(), { teamId: ids.plain }, g.gemini, null, "review")).resolves.toMatchObject({ model: "gemini-2.5-pro" });
    await expect(runTarget(actor(), { teamId: ids.plain }, g.gemini)).rejects.toThrow(/^Agents can't run on Gemini, .* It works for reviews\. Pick another model\.$/);
  });

  it("don't count as a model for a start without a picker", async () => {
    const { resolveModelChoice } = await import("./policy");
    expect(await resolveModelChoice(actor(), { teamId: ids.plain })).toBe(`${ids.provider}::claude-sonnet-5-5`);
    const enable = (enabled: boolean) => system.update(s.providers).set({ enabled }).where(eq(s.providers.id, ids.provider));
    onTestFinished(async () => void (await enable(true)));
    await enable(false);
    await expect(resolveModelChoice(actor(), { teamId: ids.plain })).rejects.toThrow("No models are set up that agents can run on. Add one under Admin → Models.");
  });
});

describe("models without a price (gustwork#398)", () => {
  const g = { local: "", provider: "" };
  beforeAll(async () => {
    const [p] = await system.insert(s.providers).values({ organizationId: state.org, name: "Llama box", protocol: "openai", baseUrl: "http://llm.internal/v1", models: ["qwen3-coder"] }).returning();
    Object.assign(g, { provider: p!.id, local: `${p!.id}::qwen3-coder` });
    return async () => void (await system.delete(s.providers).where(eq(s.providers.id, p!.id)));
  });
  const start = async (model = g.local) => (await import("./policy")).runTarget(actor(), { teamId: ids.plain }, model);
  const budget = async (blocks: boolean) => {
    const [b] = await system.insert(s.budgets).values({ organizationId: state.org, scope: "org", amountUsd: 500, blocks }).returning();
    onTestFinished(async () => void (await system.delete(s.budgets).where(eq(s.budgets.id, b!.id))));
  };

  it("don't start under a budget that stops work, and say where the price goes", async () => {
    await expect(start()).resolves.toMatchObject({ model: "qwen3-coder" });
    await budget(true);
    await expect(start()).rejects.toThrow("qwen3-coder has no price, so the $500 budget of Acme can't count it or stop it. Pick another model, or ask an admin to set its price under Admin → Models → Routing.");
    await expect(start(`${ids.provider}::claude-sonnet-5-5`)).resolves.toMatchObject({ model: "claude-sonnet-5-5" });
    // A price of 0 is a price: a model on the organization's own hardware.
    await system.update(s.providers).set({ prices: { "qwen3-coder": { input: 0, output: 0 } } }).where(eq(s.providers.id, g.provider));
    onTestFinished(async () => void (await system.update(s.providers).set({ prices: {} }).where(eq(s.providers.id, g.provider))));
    await expect(start()).resolves.toMatchObject({ model: "qwen3-coder" });
  });

  it("start under a budget that only alerts", async () => {
    await budget(false);
    await expect(start()).resolves.toMatchObject({ model: "qwen3-coder" });
  });

  it("don't start under a dollar cap on each run either", async () => {
    await system.update(s.organizations).set({ runBudgetUsd: 5 }).where(eq(s.organizations.id, state.org));
    onTestFinished(async () => void (await system.update(s.organizations).set({ runBudgetUsd: null }).where(eq(s.organizations.id, state.org))));
    await expect(start()).rejects.toThrow(/^qwen3-coder has no price, so the \$5\.00 cap on each run can't count it or stop it\./);
  });
});

/*
 * Guest teams (gustwork#221): a workspace of Front end's where Payments plans and hands off and
 * Fraud only reads. Payments' members work as Payments: its Access, its defaults, its budget.
 */
describe("guest teams (gustwork#221)", () => {
  const g = { ws: "", fraud: "", local: "" };
  const member = (teams: string[]) => ({ ...actor(), role: resolveRole("member"), teams });
  const scope = () => ({ id: g.ws, teamId: ids.plain, teamName: "Front end" });

  beforeAll(async () => {
    const [ws] = await system.insert(s.workspaces).values({ organizationId: state.org, name: "mono", repo: "acme/mono", teamId: ids.plain }).returning();
    const [fraud] = await system.insert(s.teams).values({ organizationId: state.org, name: "Fraud" }).returning();
    const [local] = await system.insert(s.providers).values({ organizationId: state.org, name: "Local", protocol: "openai", baseUrl: "http://llm.internal", models: ["llama"] }).returning();
    Object.assign(g, { ws: ws!.id, fraud: fraud!.id, local: local!.id });
    await system.insert(s.workspaceGuests).values([
      { organizationId: state.org, workspaceId: ws!.id, teamId: ids.team, level: "hand_off", paths: ["services/payments/**"] },
      { organizationId: state.org, workspaceId: ws!.id, teamId: fraud!.id, level: "view" },
    ]);
    // Payments may use its self-hosted provider only; Front end anything.
    await system.update(s.teams).set({ access: { models: [local!.id] } }).where(eq(s.teams.id, ids.team));
  });

  it("works as the guest team: its Access and its defaults", async () => {
    const { actingScope } = await import("./policy");
    expect(await actingScope(member([ids.team]), scope())).toMatchObject({ teamId: ids.team, teamName: "Payments", guest: { teamId: ids.team, paths: ["services/payments/**"] } });
    expect((await actingScope(member([ids.plain, ids.team]), scope())).teamId).toBe(ids.plain);
    expect((await modelOptions(member([ids.team]), scope())).options.map((o) => o.value)).toEqual([`${g.local}::llama`]);
    expect((await modelOptions(member([ids.plain]), scope())).options).toHaveLength(3);
  });

  it("checks a guest's run against the guest team's Access, and lets the owning team's run through", async () => {
    const { runTarget } = await import("./policy");
    await expect(runTarget(member([ids.team]), scope(), `${ids.provider}::claude-sonnet-5-5`)).rejects.toThrow(/^Payments can't use the Anthropic/);
    await expect(runTarget(member([ids.team]), scope(), `${g.local}::llama`)).resolves.toMatchObject({ model: "llama" });
    await expect(runTarget(member([ids.plain]), scope(), `${ids.provider}::claude-sonnet-5-5`)).resolves.toMatchObject({ model: "claude-sonnet-5-5" });
  });

  it("refuses work from a guest team at the View level", async () => {
    const { runTarget } = await import("./policy");
    await expect(runTarget(member([g.fraud]), scope(), `${ids.provider}::claude-sonnet-5-5`)).rejects.toThrow("Fraud is a guest here with View access, so you can read and comment but not start work. Ask an admin to give Fraud Plan and hand off.");
  });

  it("stops a guest's work when the guest team's budget is used up, and nobody else's", async () => {
    const { runTarget } = await import("./policy");
    await system.insert(s.budgets).values({ organizationId: state.org, scope: "team", teamId: ids.team, amountUsd: 1, blocks: true });
    const [r] = await system.insert(s.runs).values({ organizationId: state.org, workspaceId: g.ws, blueprint: "research", model: "claude-opus-5-5", harness: "auto", teamId: ids.team }).returning();
    await system.insert(s.modelCalls).values({ organizationId: state.org, runId: r!.id, model: "claude-opus-5-5", requestedModel: "claude-opus-5-5", path: "/v1/messages", status: 200, latencyMs: 5, costUsd: 5 });
    await expect(runTarget(member([ids.team]), scope(), `${g.local}::llama`)).rejects.toThrow(/Payments/);
    await expect(runTarget(member([ids.plain]), scope(), `${ids.provider}::claude-sonnet-5-5`)).resolves.toMatchObject({ model: "claude-sonnet-5-5" });
  });
});
