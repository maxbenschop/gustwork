import { encryptSecret, mcpServers, organizations, teams, type Db } from "@gustwork/db";
import type { McpGateway } from "@gustwork/egress";
import { toolCallKey, type ToolCallRecord, type ToolSelection } from "@gustwork/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { toolGateways } from "../src/tool-gateway";
import { testDb } from "./db";

/* An agent step's tools through the MCP gateway, against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let organizationId: string;
beforeAll(async () => {
  organizationId = (await db.select({ id: organizations.id }).from(organizations).limit(1))[0]!.id;
  await db.execute(sql`select set_config('gustwork.organization_id', ${organizationId}, false)`);
});
beforeEach(async () => {
  await db.delete(mcpServers);
  await db.delete(teams);
  await db.update(organizations).set({ codeSearch: null }).where(eq(organizations.id, organizationId));
});

type Grant = Parameters<McpGateway["grant"]>[1];
function make(open = false) {
  const grants: { token: string; grant: Grant }[] = [];
  let revoked = 0;
  const warnings: string[] = [];
  const gateways = toolGateways({
    db: db as Db,
    mcp: { grant: (token, grant) => (grants.push({ token, grant }), () => void revoked++) },
    hosts: { kind: () => "github", kinds: () => ["github"], hostWeb: () => "https://github.com" },
    open,
    egressHost: "10.0.0.2",
    log: { warn: (m: string) => void warnings.push(m) },
  });
  return { gateways, grants, warnings, revoked: () => revoked };
}
const sel = (server: string, over: Partial<ToolSelection> = {}): ToolSelection => ({ server, approve: [], block: [], ...over });
const who = (teamId: string | null = null) => ({ ws: { teamId }, createdBy: null });
const openWith = (gw: ReturnType<typeof make>["gateways"], tools: ToolSelection[], opts: { teamId?: string | null; approved?: string[]; onCall?: (c: ToolCallRecord) => void } = {}) =>
  gw("lease-token", "http://10.0.0.2:3128", opts.approved ?? [], who(opts.teamId ?? null)).open({ step: "build", tools, approved: [], onCall: opts.onCall ?? (() => {}) });

describe("toolGateway", () => {
  it("refuses a server that isn't registered, or is disabled", async () => {
    const { gateways } = make();
    await expect(openWith(gateways, [sel("linear")])).rejects.toThrow('tool server "linear" is not registered (Admin → Tools)');
    await db.insert(mcpServers).values({ name: "linear", url: "https://mcp.linear.app/mcp", enabled: false });
    await expect(openWith(gateways, [sel("linear")])).rejects.toThrow('tool server "linear" is disabled');
  });

  it("says which server's authorization was saved with another GUSTWORK_SECRET_KEY (gustwork#410)", async () => {
    vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 9).toString("base64"));
    await db.insert(mcpServers).values({ name: "linear", url: "https://mcp.linear.app/mcp", authorizationEnc: encryptSecret("Bearer old") });
    vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64"));
    await expect(openWith(make().gateways, [sel("linear")])).rejects.toThrow(/^The saved authorization of tool server "linear" can't be decrypted with this install's GUSTWORK_SECRET_KEY\. Set the old /);
    vi.unstubAllEnvs();
  });

  it("refuses a server the run's team may not use", async () => {
    const [other] = await db.insert(mcpServers).values({ name: "sentry", url: "https://mcp.sentry.dev/mcp" }).returning();
    await db.insert(mcpServers).values({ name: "linear", url: "https://mcp.linear.app/mcp" });
    const [team] = await db.insert(teams).values({ organizationId, name: "Checkout", access: { tools: [other!.id] } }).returning();
    const { gateways, grants } = make();
    await expect(openWith(gateways, [sel("linear")], { teamId: team!.id })).rejects.toThrow(/Ask an admin to change the team's access, or take it out of the blueprint's tools\.$/);
    expect(grants).toEqual([]);
    // The one it may use opens.
    await expect(openWith(gateways, [sel("sentry")], { teamId: team!.id })).resolves.toBeDefined();
  });

  it("grants the registered servers and serves code_search from the built-in index when the chosen server is gone", async () => {
    await db.insert(mcpServers).values({ name: "linear", url: "https://mcp.linear.app/mcp" });
    await db.update(organizations).set({ codeSearch: { backend: "mcp", server: "sourcegraph", tools: { code_search: "search" } } }).where(eq(organizations.id, organizationId));
    const { gateways, grants, warnings } = make();
    const session = await openWith(gateways, [sel("linear"), sel("code_search")]);
    expect(grants[0]!.token).toBe("lease-token");
    expect(grants[0]!.grant.servers.linear).toEqual({ url: "https://mcp.linear.app/mcp", headers: {} });
    expect(grants[0]!.grant.servers.code_search).toMatchObject({ url: "gustwork:code_search" });
    expect(typeof grants[0]!.grant.servers.code_search!.fetch).toBe("function");
    expect(warnings).toEqual(['[code-search] "sourcegraph" is missing, disabled or not allowed for this team: using the built-in index']);
    expect(session.servers.map((s) => s.name).sort()).toEqual(["code_search", "linear"]);
    // Not open mode: the sandbox has its own proxy settings.
    expect(session.env).toBeUndefined();
  });

  it("uses the registered code search server, under Gustwork's tool names, when it is usable", async () => {
    await db.insert(mcpServers).values({ name: "sourcegraph", url: "https://sg.acme.com/mcp" });
    await db.update(organizations).set({ codeSearch: { backend: "mcp", server: "sourcegraph", tools: { code_search: "search", read_file: "read" } } }).where(eq(organizations.id, organizationId));
    const { gateways, grants, warnings } = make();
    await openWith(gateways, [sel("code_search")]);
    expect(grants[0]!.grant.servers.code_search).toEqual({ url: "https://sg.acme.com/mcp", headers: {}, rename: { code_search: "search", read_file: "read" } });
    expect(warnings).toEqual([]);
  });

  it("holds calls that need approval in pending(), uses up an approval once, and revokes on close", async () => {
    await db.insert(mcpServers).values({ name: "linear", url: "https://mcp.linear.app/mcp" });
    const approvedKey = toolCallKey({ server: "linear", tool: "delete_issue", args: { id: "ENG-2" } });
    const { gateways, grants, revoked } = make(true);
    const calls: ToolCallRecord[] = [];
    const session = await openWith(gateways, [sel("linear", { approve: ["delete_issue"] })], { approved: [approvedKey], onCall: (c) => calls.push(c) });
    const g = grants[0]!.grant;
    expect(g.decide("linear", "delete_issue", {}).decision).toBe("approve");
    expect(g.decide("github", "anything", {}).decision).toBe("block");
    g.onCall({ server: "linear", tool: "delete_issue", args: { id: "ENG-1" }, decision: "approval_required" });
    expect(session.pending()).toEqual([{ server: "linear", tool: "delete_issue", args: '{"id":"ENG-1"}' }]);
    expect(calls[0]).toEqual({ server: "linear", tool: "delete_issue", decision: "approval_required", reason: undefined });
    // The approval matches by key, and is used up by the first call.
    expect(g.approved("linear", "delete_issue", { id: "ENG-2" })).toBe(true);
    expect(g.approved("linear", "delete_issue", { id: "ENG-2" })).toBe(false);
    g.onCall({ server: "linear", tool: "delete_issue", args: { id: "ENG-2" }, decision: "allowed", approved: true });
    expect(calls[1]).toMatchObject({ decision: "allowed", approval: approvedKey });
    // Open mode: the agent gets the proxy settings.
    expect(session.env).toBeDefined();
    session.close();
    expect(revoked()).toBe(1);
  });
});
