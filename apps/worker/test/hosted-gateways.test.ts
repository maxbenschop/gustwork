import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mcpFetch } from "@gustwork/core";
import { budgets as budgetRows, codeFiles, codeRepos, explicitOrganization, modelCalls, organizations, providers, runs, scopedDb, withOrganization, workspaces, type Db } from "@gustwork/db";
import { migratedPglite, pglitePool, pgliteSystemDb } from "@gustwork/db/testing";
import { EgressProxy, MCP_HOST, McpGateway, mcpServerUrl } from "@gustwork/egress";
import { HttpChatModel, ModelGateway } from "@gustwork/gateway";
import { createLogger, gustworkMetrics } from "@gustwork/telemetry";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { budgets } from "../src/budgets";
import { codeSearchServer, pgCodeSearch } from "../src/code-search";
import { modelAccessor } from "../src/model-access";
import { runChecks } from "../src/run-checks";

/**
 * Hosted: one worker, two organizations, and a database that shows nothing to code that works for
 * neither. The gateways serve requests of sandboxes, which say whose they are only by their key, so
 * what they read and record has to be the run's organization's (gustwork#455).
 */
let system: Db;
let db: Db;
let provider: Server;
let web: Server;
const gateway = new ModelGateway();
const closing: (() => unknown)[] = [];

beforeAll(async () => {
  const pg = await migratedPglite();
  system = pgliteSystemDb(pg);
  // As the worker's own on hosted: no organization in scope means none, not the only one.
  db = scopedDb(pglitePool(pg), async () => explicitOrganization() ?? null);
  provider = createServer((req, res) => req.resume().on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 1000 } }))));
  web = createServer(gateway.handler);
  for (const s of [provider, web]) await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  closing.push(() => provider.close(), () => web.close(), () => pg.close());
}, 60_000);
afterAll(async () => {
  for (const close of closing) await close();
});
const port = (s: Server) => (s.address() as AddressInfo).port;

/** An organization with a run in progress, that spent `spent` dollars this month of a blocking budget of `budget`. */
async function organization(name: string, spent: number, budget?: number) {
  const organizationId = (await system.insert(organizations).values({ name }).returning())[0]!.id;
  const own = { organizationId };
  const providerId = (await system.insert(providers).values({ ...own, name: "Claude", protocol: "anthropic", baseUrl: `http://127.0.0.1:${port(provider)}`, models: ["m"], prices: { m: { input: 1, output: 1 } } }).returning())[0]!.id;
  const ws = (await system.insert(workspaces).values({ ...own, name: "API", repo: `${name.toLowerCase()}/api` }).returning())[0]!;
  const run = (await system.insert(runs).values({ ...own, workspaceId: ws.id, blueprint: "implement", status: "running", model: "m", harness: "native", providerId }).returning())[0]!;
  await system.insert(modelCalls).values({ ...own, runId: run.id, providerId, model: "m", requestedModel: "m", path: "/v1/messages", status: 200, costUsd: spent, latencyMs: 1 });
  if (budget) await system.insert(budgetRows).values({ ...own, scope: "org", amountUsd: budget, blocks: true });
  return { organizationId, ws, run };
}
type Organization = Awaited<ReturnType<typeof organization>>;

it("a run in progress is stopped by its own organization's budget, and its calls are recorded there", async () => {
  const over = await organization("Over", 100, 10);
  const fine = await organization("Fine", 1, 10);
  const spending = budgets({ db, notifications: { configured: async () => ({ email: false, slack: false }), channels: async () => ({}), baseUrl: async () => "http://x" } });
  const access = modelAccessor({
    db,
    gateway,
    http: new HttpChatModel(),
    egress: { host: "127.0.0.1", port: port(web) },
    installCaps: { tokens: undefined, usd: undefined },
    openNetwork: false,
    budgets: spending,
    checks: runChecks(db),
    metrics: gustworkMetrics(),
    log: createLogger({ service: "worker", write: () => {} }),
  });
  /** One call of the run's agent. */
  const call = async ({ organizationId, run, ws }: Organization) => {
    const { model } = await withOrganization(organizationId, () => access.forRun(run, ws, async () => {}));
    const res = await fetch(`${model.baseUrl}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": model.apiKey }, body: JSON.stringify({ model: "m", max_tokens: 10, messages: [] }) });
    await res.text();
    return res.status;
  };
  // One after the other within the time budgets are cached for: neither gets the other's.
  expect(await call(over)).toBe(402);
  expect(await call(fine)).toBe(200);
  expect(await call(over)).toBe(402);

  const recorded = async (o: Organization) => (await system.select({ status: modelCalls.status, cost: modelCalls.costUsd }).from(modelCalls).where(eq(modelCalls.runId, o.run.id))).map((c) => [c.status, c.cost]);
  expect(await recorded(fine)).toEqual([[200, 1], [200, 0.002]]);
  expect(await recorded(over)).toEqual([[200, 100]]);
});

describe("code search", () => {
  it("finds the organization's own code", async () => {
    const own = await organization("Own", 0);
    const other = await organization("Other", 0);
    for (const { organizationId, ws } of [own, other]) {
      const [repo] = await system.insert(codeRepos).values({ organizationId, repo: ws.repo, status: "ready", defaultBranch: "main", commitSha: "c1" }).returning();
      await system.insert(codeFiles).values({ organizationId, repoId: repo!.id, path: "src/payout.ts", lang: "ts", size: 24, content: "export const payout = 1;" });
    }
    const mcp = new McpGateway();
    const proxy = new EgressProxy({ local: { [MCP_HOST]: mcp.handler } });
    closing.push(() => proxy.close());
    const { port } = await proxy.listen(0, "127.0.0.1");
    const lease = proxy.lease({ allow: [] });
    const server = codeSearchServer(pgCodeSearch(db, { repos: null }), { kind: "github", web: "https://github.com" }, () => {});
    withOrganization(own.organizationId, () =>
      mcp.grant(lease.token, { servers: { code_search: { url: "gustwork:code_search", fetch: mcpFetch(server) } }, decide: () => ({ decision: "allow" }), approved: () => false, onCall: () => {} }),
    );
    const answer = await new Promise<string>((resolve, reject) => {
      const headers = { host: MCP_HOST, "content-type": "application/json", accept: "application/json, text/event-stream", "proxy-authorization": `Basic ${Buffer.from(`gustwork:${lease.token}`).toString("base64")}` };
      const req = request({ host: "127.0.0.1", port, method: "POST", path: mcpServerUrl("code_search"), headers }, (res) => {
        let out = "";
        res.on("data", (c) => (out += c)).on("end", () => resolve(out));
      });
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "code_search", arguments: { query: "payout" } } }));
    });
    expect(answer).toContain("own/api");
    expect(answer).not.toContain("other/api");
  });
});
