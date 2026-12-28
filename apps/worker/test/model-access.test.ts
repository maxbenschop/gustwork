import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Blueprint, RunEvent } from "@gustwork/core";
import { encryptSecret, evalCases, evalRuns, evalSets, modelCalls, organizations, providers, runs, sealSecret, users, withOrganization, workspaces } from "@gustwork/db";
import { type CallRecord, type GrantOptions, HttpChatModel, ModelGateway, type Route } from "@gustwork/gateway";
import { createLogger, gustworkMetrics } from "@gustwork/telemetry";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Billing } from "../src/run-checks";
import { runChecks } from "../src/run-checks";
import { modelAccessor, noModel, usesModel } from "../src/model-access";
import { testDb } from "./db";

/* Per-run model keys on the gateway, and what each call leaves in model_calls, against a real Postgres (PGlite by default, see ./db.ts). */

process.env.GUSTWORK_SECRET_KEY ??= Buffer.alloc(32, 7).toString("base64");

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let organizationId: string;
let ana: string;
let providerId: string;
let ws: typeof workspaces.$inferSelect;
beforeAll(async () => {
  organizationId = (await db.select({ id: organizations.id }).from(organizations).limit(1))[0]!.id;
  await db.execute(sql`select set_config('gustwork.organization_id', ${organizationId}, false)`);
  // Before the first dataSettings call, which caches the organization's settings.
  await db.update(organizations).set({ redaction: { patterns: ["CUST-\\d+"] }, runBudgetUsd: 7 }).where(eq(organizations.id, organizationId));
});
beforeEach(async () => {
  await db.reset();
  await db.delete(providers);
  await db.delete(users);
  ana = (await db.insert(users).values({ organizationId, name: "Ana", email: "ana@acme.com" }).returning())[0]!.id;
  providerId = (await db.insert(providers).values({ name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", models: ["claude"] }).returning())[0]!.id;
  ws = (await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork" }).returning())[0]!;
});

/** A gateway that only records what it was asked to grant. */
function fakeGateway() {
  const grants: GrantOptions[] = [];
  const state = { revoked: false, phase: "" };
  const gateway = {
    grant(options: GrantOptions) {
      grants.push(options);
      return {
        key: "gw-virtual-key-0123456789",
        access: (origin: string) => ({ model: "claude", protocol: "anthropic" as const, baseUrl: `${origin}/model`, apiKey: "gw-virtual-key-0123456789" }),
        totals: () => ({ usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, calls: 0 }),
        exceeded: () => undefined,
        setPhase: (p: string) => void (state.phase = p),
        revoke: () => void (state.revoked = true),
      };
    },
  } as unknown as ModelGateway;
  return { gateway, grants, state };
}

function make({ openNetwork = false } = {}) {
  const { gateway, grants, state } = fakeGateway();
  const preflights: [Route, Billing][] = [];
  const alerts: [string, Billing, string | null][] = [];
  const chats: Parameters<HttpChatModel["complete"]>[0][] = [];
  const http = { complete: async (i: Parameters<HttpChatModel["complete"]>[0]) => (chats.push(i), "ok") } as unknown as HttpChatModel;
  const access = modelAccessor({
    db,
    gateway,
    http,
    egress: { host: "10.0.0.2", port: 3128 },
    installCaps: { tokens: 1_000_000, usd: 50 },
    openNetwork,
    budgets: {
      preflight: async (route, billed) => (preflights.push([route, billed]), "over"),
      sendAlerts: async (wsId, billed, p) => void alerts.push([wsId, billed, p]),
    },
    checks: runChecks(db),
    metrics: gustworkMetrics(),
    log: createLogger({ service: "worker", write: () => {} }),
  });
  return { access, grants, state, preflights, alerts, chats, http };
}

const call = (over: Partial<CallRecord> = {}): CallRecord => ({
  runId: "x",
  userId: null,
  providerId,
  model: "claude",
  requestedModel: "claude",
  path: "/v1/messages",
  status: 200,
  usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
  costUsd: 0.25,
  latencyMs: 12.6,
  attempt: 1,
  fallback: false,
  ...over,
});

async function run(values: Partial<typeof runs.$inferInsert> = {}) {
  const [r] = await db.insert(runs).values({ workspaceId: ws.id, blueprint: "plan", inputs: {}, model: "claude", harness: "auto", providerId, createdBy: ana, ...values }).returning();
  return r!;
}

describe("blueprints without a model", () => {
  it("usesModel: only blueprints with a step that calls one", () => {
    const bp = (...kinds: string[]) => ({ name: "b", steps: kinds.map((kind, i) => ({ id: `s${i}`, kind })) }) as unknown as Blueprint;
    const restack = bp("provision", "clone", "push");
    const implement = bp("provision", "clone", "agent", "push");
    expect(usesModel(bp("provision", "review"))).toBe(true);
    expect(usesModel(restack)).toBe(false);
    expect(usesModel(implement)).toBe(true);
  });

  it("noModel: a stray chat call fails loudly", async () => {
    const none = noModel("restack");
    expect(none.model).toMatchObject({ model: "restack", baseUrl: "", apiKey: "" });
    expect(none.provider).toBe("none");
    await expect(none.chat.complete()).rejects.toThrow("this blueprint has no model access");
    expect(() => none.revoke()).not.toThrow();
  });
});

describe("recordCall", () => {
  it("writes the call to model_calls with the organization's redaction applied to its error", async () => {
    const r = await run();
    const { access } = make();
    await access.recordCall(call({ runId: r.id, status: 500, error: "upstream said: CUST-12345 sk-ant-abcdefghijklmnopqrstuvwxyz", phase: "p".repeat(300) }), organizationId);
    const [row] = await db.select().from(modelCalls).where(eq(modelCalls.runId, r.id));
    expect(row).toMatchObject({ providerId, status: 500, inputTokens: 10, outputTokens: 5, costUsd: 0.25, latencyMs: 13, evalRunId: null });
    expect(row!.phase).toHaveLength(200);
    expect(row!.error).toContain("upstream said:");
    expect(row!.error).not.toContain("CUST-12345");
    expect(row!.error).not.toContain("sk-ant-abcdefghijklmnopqrstuvwxyz");
  });

  // The name is whatever the sandbox sent: a call that can't be stored would be missing from the log.
  it("keeps a refused call whatever model it asked for", async () => {
    const r = await run();
    const { access } = make();
    const requestedModel = `gpt\0${"x".repeat(5000)}`;
    await access.recordCall(call({ runId: r.id, status: 403, attempt: 0, requestedModel, error: `this run may only use claude, not ${requestedModel}` }), organizationId);
    const [row] = await db.select().from(modelCalls).where(eq(modelCalls.runId, r.id));
    expect(row).toMatchObject({ status: 403, requestedModel: `gpt${"x".repeat(197)}` });
  });
});

describe("forRun", () => {
  it("grants the run's routes and budget, and hands out the gateway at the egress address and on loopback", async () => {
    const r = await run({ tokenBudget: 5000 });
    const { access, grants, chats, state } = make();
    const events: RunEvent[] = [];
    const got = await withOrganization(organizationId, () => access.forRun(r, ws, async (e) => void events.push(e)));
    const g = grants[0]!;
    expect(g).toMatchObject({ runId: r.id, userId: ana, budget: { tokens: 5000, usd: 7 } });
    expect(g.routes.map((x) => x.providerId)).toEqual([providerId]);
    expect(got.provider).toBe("Anthropic");
    // Sandboxes reach the gateway through the egress proxy's address; the worker's own calls use loopback.
    expect(got.model.baseUrl).toBe("http://10.0.0.2:3128/model");
    await got.chat.complete({ model: { model: "claude", protocol: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "k" }, system: "s", user: "u" });
    expect(chats[0]!.model.baseUrl).toBe("http://127.0.0.1:3128/model");
    got.setPhase("review: security");
    got.revoke();
    expect(state).toEqual({ phase: "review: security", revoked: true });
    expect(events).toEqual([]);
  });

  it("says which key was saved with another GUSTWORK_SECRET_KEY, a fallback's too (gustwork#410)", async () => {
    const mine = encryptSecret("sk-mine");
    vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 9).toString("base64"));
    const old = encryptSecret("sk-old");
    vi.unstubAllEnvs();
    const [backup] = await db.insert(providers).values({ name: "Backup", protocol: "anthropic", baseUrl: "https://backup.test", models: ["claude"], apiKeyEnc: old }).returning();
    await db.update(providers).set({ apiKeyEnc: mine, fallbacks: [{ providerId: backup!.id, model: "claude" }] }).where(eq(providers.id, providerId));
    const why = async () => make().access.forRun(await run(), ws, async () => {}).then(() => "", (e: Error) => e.message);
    expect(await why()).toMatch(/^The saved key of Backup can't be decrypted with this install's GUSTWORK_SECRET_KEY\. Set the old GUSTWORK_SECRET_KEY as GUSTWORK_SECRET_KEY_PREVIOUS, .*docs\/security\.md, "Rotating keys"/);
    await db.update(providers).set({ apiKeyEnc: old }).where(eq(providers.id, providerId));
    expect(await why()).toMatch(/^The saved key of Anthropic can't be decrypted with this install's GUSTWORK_SECRET_KEY\. /);
  });

  it("wires preflight, record and the budget events to the run", async () => {
    const r = await run();
    const { access, grants, preflights, alerts } = make();
    const events: RunEvent[] = [];
    await access.forRun(r, ws, async (e) => void events.push(e));
    const g = grants[0]!;
    // Preflight asks the budgets about the run's billing.
    expect(await g.preflight!(g.routes[0]!)).toBe("over");
    expect(preflights[0]![1]).toEqual({ teamId: null, unitId: null, userId: ana });
    // A priced call is recorded and sweeps the budget alerts.
    await g.record(call({ runId: r.id }));
    expect(await db.select().from(modelCalls).where(eq(modelCalls.runId, r.id))).toHaveLength(1);
    expect(alerts).toEqual([[ws.id, { teamId: null, unitId: null, userId: ana }, providerId]]);
    // An unpriced one doesn't.
    await g.record(call({ runId: r.id, costUsd: null }));
    expect(alerts).toHaveLength(1);
    g.onFallback!({ from: "a", to: "b", reason: "down" });
    g.onBudgetExceeded!("spent");
    await new Promise((res) => setTimeout(res, 0));
    expect(events).toEqual([
      { type: "model.fallback", from: "a", to: "b", reason: "down" },
      { type: "budget.exceeded", reason: "spent" },
    ]);
  });
});

describe("what the provider may open for a run (gustwork#407)", () => {
  it("follows the sandbox's network, and the run says which tool was left out", async () => {
    const r = await run();
    const events: RunEvent[] = [];
    for (const openNetwork of [false, true]) {
      const { access, grants } = make({ openNetwork });
      await access.forRun(r, ws, async (e) => void events.push(e));
      expect(grants[0]!.openNetwork).toBe(openNetwork);
      grants[0]!.onLeftOut!('the provider\'s tool "openapi"', "Gustwork doesn't know what it can reach");
    }
    expect(events[0]).toEqual({ type: "log", step: "model", message: 'Left the provider\'s tool "openapi" out of the agent\'s calls: Gustwork doesn\'t know what it can reach' });
  });
});

describe("why an agent gave up (gustwork#406)", () => {
  it("names the provider and what to do, for as long as the latest call stands as a failure", async () => {
    const r = await run();
    const { access, grants } = make();
    const got = await access.forRun(r, ws, async () => {});
    expect(got.modelFailure!("")).toBeUndefined();
    await grants[0]!.record(call({ runId: r.id, status: 401, error: "Anthropic answered 401" }));
    expect(got.modelFailure!("")).toMatch(/^Anthropic refused the key or credentials .* Check them under Admin → Models/);
    await grants[0]!.record(call({ runId: r.id }));
    expect(got.modelFailure!("")).toBeUndefined();
  });

});

/* Through the real gateway, as in the worker: what a provider, or Node, says about the key it got. */
describe("the provider's key (gustwork#408)", () => {
  const listen = async (handler: Parameters<typeof createServer>[1]) => {
    const server = createServer(handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { server, port: (server.address() as AddressInfo).port };
  };

  it("reaches neither the run, nor model_calls, nor the log", async () => {
    vi.stubEnv("GUSTWORK_LOG_CONTENT", "1");
    const printed: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...args) => void printed.push(args.map(String).join(" "))));
    // This provider repeats the key it was sent, first in an error Gustwork tries again after, then in one it passes on.
    const statuses = [500, 400];
    const provider = await listen((req, res) => res.writeHead(statuses.shift() ?? 400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `bad key ${req.headers["x-api-key"]}` } })));
    const gateway = new ModelGateway({ sleep: async () => {} });
    const door = await listen(gateway.handler);
    const access = modelAccessor({
      db,
      gateway,
      http: new HttpChatModel(),
      egress: { host: "127.0.0.1", port: door.port },
      installCaps: { tokens: 1_000_000, usd: 50 },
      openNetwork: false,
      budgets: { preflight: async () => undefined, sendAlerts: async () => {} },
      checks: runChecks(db),
      metrics: gustworkMetrics(),
      log: createLogger({ service: "worker", write: (line) => void printed.push(line) }),
    });
    const KEY = "the-key-as-an-admin-typed-it";
    const said: Record<string, string[]> = {};
    for (const [name, key] of Object.entries({ echoed: KEY, "with a line break": `${KEY}\nand a second line` })) {
      await db.update(providers).set({ baseUrl: `http://127.0.0.1:${provider.port}`, apiKeyEnc: await sealSecret(db, organizationId, key) }).where(eq(providers.id, providerId));
      const r = await run({ model: "claude-sonnet-5-5" });
      const got = await access.forRun(r, ws, async () => {});
      expect(got.providerKeys).toEqual([key]);
      const error = await got.chat.complete({ model: got.model, system: "s", user: "u" }).catch((e: Error) => e.message);
      const rows = await db.select({ error: modelCalls.error }).from(modelCalls).where(eq(modelCalls.runId, r.id));
      said[name] = [String(error), got.modelFailure!("")!, ...rows.map((x) => String(x.error))];
    }
    for (const s of spies) s.mockRestore();
    vi.unstubAllEnvs();
    provider.server.close();
    door.server.close();
    expect(said.echoed).toEqual([
      'model call failed: 400 {"error":{"message":"bad key [REDACTED]"}}',
      "Anthropic refused the agent's request to claude-sonnet-5-5 (HTTP 400).",
      'Anthropic answered 500: {"error":{"message":"bad key [REDACTED]"}}',
      "Anthropic answered 400",
    ]);
    expect(said["with a line break"]!.slice(0, 2)).toEqual([
      expect.stringContaining("every configured model failed; last error: no credentials for Anthropic"),
      "Gustwork has no credentials for Anthropic: its API key has a line break or another character in it that a request can't carry. Check how it signs in under Admin → Models.",
    ]);
    expect(printed.join("\n")).toContain("model call failed");
    expect(JSON.stringify([said, printed])).not.toContain(KEY);
  });
});

describe("forEval", () => {
  it("records calls under the eval run, budgets them to no team, and uses loopback", async () => {
    const [set] = await db.insert(evalSets).values({ organizationId, name: "Incidents" }).returning();
    await db.insert(evalCases).values({ evalSetId: set!.id, workspaceId: ws.id, prNumber: 1, type: "incident" });
    const [er] = await db.insert(evalRuns).values({ evalSetId: set!.id, reviewer: "security", versions: [], providerId, model: "claude", createdBy: ana }).returning();
    const { access, grants, alerts, preflights, state, http } = make();
    const got = await access.forEval({ id: er!.id, evalSetId: set!.id, reviewer: "security", status: "queued", versions: [], providerId, model: "claude", createdBy: ana, startedAt: null });
    expect(state.phase).toBe("eval: security");
    expect(got.model.baseUrl).toBe("http://127.0.0.1:3128/model");
    expect(got.chat).toBe(http);
    const g = grants[0]!;
    expect(g.budget).toEqual({ tokens: 1_000_000, usd: 7 });
    await g.preflight!(g.routes[0]!);
    expect(preflights[0]![1]).toEqual({ teamId: null, unitId: null, userId: null });
    await g.record(call({ runId: er!.id }));
    const [row] = await db.select().from(modelCalls).where(eq(modelCalls.evalRunId, er!.id));
    expect(row).toMatchObject({ runId: null, evalRunId: er!.id });
    expect(alerts).toEqual([[ws.id, { teamId: null, unitId: null, userId: null }, providerId]]);
  });
});
