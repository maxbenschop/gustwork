/**
 * A provider's fallbacks follow the run's team Access and its unit's Sharing, like the provider
 * itself (gustwork#184): a team limited to a self-hosted provider never has its calls sent to a
 * cloud provider it was never given, even when its own provider fails.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { businessUnits, loadTeamAccess, organizations, providers, teams, type Db } from "@gustwork/db";
import { ModelGateway, type Route } from "@gustwork/gateway";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveRoutes } from "../src/routes";
import { testDb } from "./db";

/** A fake model server that counts its calls and answers with `status`. */
async function fakeProvider(status: number) {
  const s = { calls: 0, url: "", server: undefined as unknown as Server };
  s.server = createServer((req, res) => {
    s.calls++;
    req.resume().on("end", () => {
      const body = status === 200 ? { type: "message", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 1, output_tokens: 1 } } : { error: "down" };
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => s.server.listen(0, "127.0.0.1", r));
  s.url = `http://127.0.0.1:${(s.server.address() as AddressInfo).port}`;
  return s;
}

const routeOf = async (p: typeof providers.$inferSelect, model: string): Promise<Route> => ({
  providerId: p.id,
  providerName: p.name,
  model,
  protocol: p.protocol,
  baseUrl: p.baseUrl,
  apiKey: "sk-test",
});

describe("model fallbacks and team access", { timeout: 60_000 }, () => {
  let db: Db;
  let a: Awaited<ReturnType<typeof fakeProvider>>;
  let b: Awaited<ReturnType<typeof fakeProvider>>;
  let gw: Server;
  let gwUrl: string;
  let organizationId: string;
  const gateway = new ModelGateway({ sleep: async () => {}, now: () => 0 });

  beforeAll(async () => {
    db = await testDb();
    organizationId = (await db.select({ id: organizations.id }).from(organizations).limit(1))[0]!.id;
    // Scoped as the worker's connection is, so loadOrgPolicy reads this organization's policy.
    await db.execute(sql`select set_config('gustwork.organization_id', ${organizationId}, false)`);
    a = await fakeProvider(500); // A's server is down
    b = await fakeProvider(200);
    gw = createServer(gateway.handler);
    await new Promise<void>((r) => gw.listen(0, "127.0.0.1", r));
    gwUrl = `http://127.0.0.1:${(gw.address() as AddressInfo).port}`;
  }, 60_000);
  afterAll(() => [a.server, b.server, gw].forEach((s) => s.close()));
  beforeEach(async () => {
    await db.delete(teams);
    await db.delete(providers);
    await db.delete(businessUnits);
    await db.update(organizations).set({ policy: {} });
    a.calls = 0;
    b.calls = 0;
  });

  /** Provider A (self-hosted) falling back to B (cloud), both the organization's. */
  async function setup(unitId: string | null = null) {
    const [bRow] = await db.insert(providers).values({ name: "Cloud", protocol: "anthropic", baseUrl: b.url, models: ["big"], unitId }).returning();
    const [aRow] = await db
      .insert(providers)
      .values({ name: "Self-hosted", protocol: "anthropic", baseUrl: a.url, models: ["local"], unitId, fallbacks: [{ providerId: bRow!.id, model: "big" }] })
      .returning();
    return { aId: aRow!.id, bId: bRow!.id };
  }

  /** One call through the gateway with the run's routes. */
  async function call(routes: Route[]) {
    const g = gateway.grant({ runId: "run-1", userId: "user-1", routes, record: () => {} });
    const access = g.access(gwUrl);
    const res = await fetch(`${access.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": access.apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "local", max_tokens: 10, messages: [] }),
    });
    await res.text();
    g.revoke();
    return res.status;
  }

  it("never calls a fallback provider outside the team's Access, even when the run's own provider fails", async () => {
    const { aId } = await setup();
    const [checkout] = await db.insert(teams).values({ organizationId, name: "Checkout", access: { models: [aId] } }).returning();
    const { routes, skipped } = await resolveRoutes(db, aId, "local", { teams: await loadTeamAccess(db), subject: [checkout!.id] }, routeOf);
    expect(routes.map((r) => r.providerName)).toEqual(["Self-hosted"]);
    expect(skipped).toEqual(["big (Cloud)"]);
    expect(await call(routes)).toBe(500);
    expect(a.calls).toBeGreaterThan(0);
    expect(b.calls).toBe(0);
  });

  it("falls back when the team may use both providers", async () => {
    const { aId } = await setup();
    const [checkout] = await db.insert(teams).values({ organizationId, name: "Checkout", access: { models: null } }).returning();
    const { routes, skipped } = await resolveRoutes(db, aId, "local", { teams: await loadTeamAccess(db), subject: [checkout!.id] }, routeOf);
    expect(skipped).toEqual([]);
    expect(await call(routes)).toBe(200);
    expect(b.calls).toBe(1);
  });

  it("leaves out a fallback the organization doesn't share with the team's business unit", async () => {
    const { aId, bId } = await setup();
    const [unit] = await db.insert(businessUnits).values({ name: "Retail", access: { models: [aId] } }).returning();
    // The team's own list allows everything; the unit's Sharing is the ceiling.
    const [checkout] = await db.insert(teams).values({ organizationId, name: "Checkout", unitId: unit!.id, access: { models: [aId, bId] } }).returning();
    const { routes } = await resolveRoutes(db, aId, "local", { teams: await loadTeamAccess(db), subject: [checkout!.id] }, routeOf);
    expect(routes.map((r) => r.providerId)).toEqual([aId]);
    expect(await call(routes)).toBe(500);
    expect(b.calls).toBe(0);
  });

  it("stops with a reason when the team may no longer use the run's own provider", async () => {
    const { aId, bId } = await setup();
    const [checkout] = await db.insert(teams).values({ organizationId, name: "Checkout", access: { models: [bId] } }).returning();
    await expect(resolveRoutes(db, aId, "local", { teams: await loadTeamAccess(db), subject: [checkout!.id] }, routeOf)).rejects.toThrow(
      "Checkout can't use the Self-hosted model provider.",
    );
  });

  it("keeps every same-owner fallback for work that belongs to no team (reviewer evals)", async () => {
    const { aId } = await setup();
    await db.insert(teams).values({ organizationId, name: "Checkout", access: { models: [aId] } });
    const { routes } = await resolveRoutes(db, aId, "local", "unchecked", routeOf);
    expect(routes.map((r) => r.providerName)).toEqual(["Self-hosted", "Cloud"]);
  });

  it("leaves a fallback agents can't run on out of an agent's run, so the run's error names the provider that failed (gustwork#403)", async () => {
    const [gemini] = await db.insert(providers).values({ name: "Google", kind: "vertex", protocol: "openai", baseUrl: "https://aiplatform.googleapis.com", settings: { region: "global", project: "acme-ai", auth: "environment" }, models: ["gemini-2.5-pro"] }).returning();
    const [openai] = await db.insert(providers).values({ name: "OpenAI", protocol: "openai", baseUrl: "https://api.openai.com/v1", models: ["gpt-5.5"], fallbacks: [{ providerId: gemini!.id, model: "gemini-2.5-pro" }] }).returning();
    const names = async (agent: boolean) => (await resolveRoutes(db, openai!.id, "gpt-5.5", "unchecked", routeOf, agent)).routes.map((r) => r.providerName);
    expect(await names(true)).toEqual(["OpenAI"]);
    expect(await names(false)).toEqual(["OpenAI", "Google"]);
  });

  it("holds a business unit's providers to the approved model endpoints, after the policy tightens too (gustwork#185)", async () => {
    const [unit] = await db.insert(businessUnits).values({ name: "Payments" }).returning();
    const { aId } = await setup(unit!.id);
    const hostOf = (url: string) => new URL(url).host;
    const approve = (urls: string[]) => db.update(organizations).set({ policy: { unitModelEndpoints: urls.map(hostOf) } }).where(eq(organizations.id, organizationId));
    // The default list is the public model APIs: a unit's provider at a private address never runs.
    await expect(resolveRoutes(db, aId, "local", "unchecked", routeOf)).rejects.toThrow(/Organization policy doesn't let a business unit's model provider be at 127\.0\.0\.1/);
    await approve([a.url, b.url]);
    expect((await resolveRoutes(db, aId, "local", "unchecked", routeOf)).routes.map((r) => r.providerName)).toEqual(["Self-hosted", "Cloud"]);
    // Tightened: the fallback outside the list is left out, never called.
    await approve([a.url]);
    const { routes } = await resolveRoutes(db, aId, "local", "unchecked", routeOf);
    expect(routes.map((r) => r.providerName)).toEqual(["Self-hosted"]);
    expect(await call(routes)).toBe(500);
    expect(b.calls).toBe(0);
  });

  it("refuses a business unit's provider on the worker's identity unless the policy allows it for that unit", async () => {
    const [unit] = await db.insert(businessUnits).values({ name: "Payments" }).returning();
    const [p] = await db
      .insert(providers)
      .values({ name: "Bedrock", kind: "bedrock", protocol: "anthropic", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com", settings: { auth: "environment", region: "us-east-1" }, models: ["m"], unitId: unit!.id })
      .returning();
    await expect(resolveRoutes(db, p!.id, "m", "unchecked", routeOf)).rejects.toThrow(/worker's own cloud identity/);
    await db.update(organizations).set({ policy: { unitWorkerIdentity: [unit!.id] } }).where(eq(organizations.id, organizationId));
    expect((await resolveRoutes(db, p!.id, "m", "unchecked", routeOf)).routes).toHaveLength(1);
  });
});
