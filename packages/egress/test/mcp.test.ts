import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MCP_HOST, McpGateway, mcpServerUrl, rewriteMessages, type McpCall, type McpGrant } from "../src/mcp";
import { EgressProxy, type Lease } from "../src/proxy";

/**
 * A fake MCP server behind the real egress proxy and gateway. The sandbox side
 * sends plain-HTTP proxy requests to http://mcp.gustwork.internal/<server>, as
 * Claude Code and Codex do with HTTP_PROXY set.
 */
const TOOLS = [
  { name: "search", annotations: { readOnlyHint: true } },
  { name: "create_comment" },
  { name: "delete_repo", annotations: { destructiveHint: true } },
];

let upstream: Server;
let upstreamUrl: string;
let received: { method?: string; body: string; auth?: string; session?: string }[];
let sse: boolean;
let proxy: EgressProxy;
let proxyPort: number;
let gateway: McpGateway;
let lease: Lease;
let calls: McpCall[];

beforeEach(async () => {
  received = [];
  sse = false;
  upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ method: req.method, body, auth: req.headers.authorization, session: req.headers["mcp-session-id"] as string | undefined });
      const msg = body ? (JSON.parse(body) as { id?: number; method?: string; params?: { name?: string } }) : {};
      const result = msg.method === "tools/list" ? { tools: TOOLS } : msg.method === "tools/call" ? { content: [{ type: "text", text: `ran ${msg.params?.name}` }] } : {};
      const out = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
      if (sse) {
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s1" });
        res.end(`event: message\nid: 1\ndata: ${out}\n\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
        res.end(out);
      }
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/mcp`;
  gateway = new McpGateway();
  proxy = new EgressProxy({ local: { [MCP_HOST]: gateway.handler } });
  proxyPort = (await proxy.listen(0, "127.0.0.1")).port;
  lease = proxy.lease({ allow: [] });
  calls = [];
});

afterEach(async () => {
  await proxy.close();
  upstream.close();
});

/** A grant like the worker's: sourcegraph with every non-destructive tool, create_comment needing approval. */
function grant(over: Partial<McpGrant> = {}): McpGrant {
  return {
    servers: { sourcegraph: { url: upstreamUrl, headers: { authorization: "Bearer upstream-secret" } } },
    decide: (server, tool, a) => {
      if (server !== "sourcegraph") return { decision: "block", reason: "not selected" };
      if (tool === "create_comment") return { decision: "approve" };
      if (a.destructiveHint) return { decision: "block", reason: "destructive" };
      return { decision: "allow" };
    },
    approved: () => false,
    onCall: (c) => void calls.push(c),
    ...over,
  };
}

function rpc(server: string, msg: object, token = lease.token): Promise<{ status: number; body: string; type?: string }> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, ...msg });
    const req = request(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "POST",
        path: mcpServerUrl(server),
        headers: {
          host: MCP_HOST,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": "s1",
          "proxy-authorization": `Basic ${Buffer.from(`gustwork:${token}`).toString("base64")}`,
        },
      },
      (res) => {
        let out = "";
        res.on("data", (c) => (out += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: out, type: res.headers["content-type"] }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const toolNames = (body: string) => (JSON.parse(body) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);

describe("McpGateway", () => {
  it("lists only the tools the step may use and adds the upstream credential itself", async () => {
    gateway.grant(lease.token, grant());
    const r = await rpc("sourcegraph", { method: "tools/list" });
    expect(r.status).toBe(200);
    expect(toolNames(r.body)).toEqual(["search", "create_comment"]);
    expect(received[0]!.auth).toBe("Bearer upstream-secret");
    expect(received[0]!.session).toBe("s1");
  });

  it("filters tool lists sent as server-sent events too", async () => {
    sse = true;
    gateway.grant(lease.token, grant());
    const r = await rpc("sourcegraph", { method: "tools/list" });
    expect(r.type).toContain("text/event-stream");
    const data = /data: (.*)/.exec(r.body)![1]!;
    expect(toolNames(data)).toEqual(["search", "create_comment"]);
    expect(r.body).toContain("id: 1");
  });

  it("forwards an allowed call and logs it", async () => {
    gateway.grant(lease.token, grant());
    const r = await rpc("sourcegraph", { method: "tools/call", params: { name: "search", arguments: { query: "payouts" } } });
    expect(r.body).toContain("ran search");
    expect(calls).toEqual([{ server: "sourcegraph", tool: "search", args: { query: "payouts" }, decision: "allowed" }]);
  });

  it("refuses and logs a blocked call without forwarding it, even if the agent never listed tools", async () => {
    gateway.grant(lease.token, grant());
    const r = await rpc("sourcegraph", { method: "tools/call", params: { name: "delete_repo", arguments: {} } });
    expect(JSON.parse(r.body)).toMatchObject({ id: 1, result: { isError: true } });
    expect(r.body).toContain("Gustwork blocked this call");
    expect(calls).toEqual([{ server: "sourcegraph", tool: "delete_repo", args: {}, decision: "blocked", reason: "destructive" }]);
    // The gateway looked up the annotations; the call itself never went upstream.
    expect(received.map((x) => JSON.parse(x.body).method)).toEqual(["tools/list"]);
  });

  it("treats a tool the server does not list as destructive", async () => {
    gateway.grant(lease.token, grant());
    await rpc("sourcegraph", { method: "tools/call", params: { name: "secret_admin_tool" } });
    expect(calls[0]).toMatchObject({ tool: "secret_admin_tool", decision: "blocked" });
  });

  it("holds a call that needs approval, and lets an approved one through", async () => {
    let ok = false;
    gateway.grant(lease.token, grant({ approved: () => ok }));
    const held = await rpc("sourcegraph", { method: "tools/call", params: { name: "create_comment", arguments: { body: "hi" } } });
    expect(held.body).toContain("needs a person's approval");
    expect(calls.at(-1)).toMatchObject({ tool: "create_comment", decision: "approval_required", args: { body: "hi" } });
    ok = true;
    const r = await rpc("sourcegraph", { method: "tools/call", params: { name: "create_comment", arguments: { body: "hi" } } });
    expect(r.body).toContain("ran create_comment");
    expect(calls.at(-1)).toMatchObject({ tool: "create_comment", decision: "allowed", approved: true });
  });

  it("refuses servers the step did not select, and everything once access is revoked", async () => {
    const revoke = gateway.grant(lease.token, grant());
    const other = await rpc("linear", { method: "tools/list" });
    expect(other.status).toBe(404);
    expect(calls).toEqual([expect.objectContaining({ server: "linear", decision: "blocked" })]);
    revoke();
    expect((await rpc("sourcegraph", { method: "tools/list" })).status).toBe(403);
    expect(received).toEqual([]);
  });

  it("needs the run's proxy credentials", async () => {
    gateway.grant(lease.token, grant());
    expect((await rpc("sourcegraph", { method: "tools/list" }, "f".repeat(48))).status).toBe(407);
  });

  it("refuses tool requests in batches", async () => {
    gateway.grant(lease.token, grant());
    const r = await new Promise<number>((resolve) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: proxyPort,
          method: "POST",
          path: mcpServerUrl("sourcegraph"),
          headers: { "content-type": "application/json", "proxy-authorization": `Basic ${Buffer.from(`gustwork:${lease.token}`).toString("base64")}` },
        },
        (res) => (res.resume(), resolve(res.statusCode ?? 0)),
      );
      req.end(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delete_repo" } }]));
    });
    expect(r).toBe(400);
    expect(received).toEqual([]);
  });
});

describe("McpGateway: renamed and in-process servers", () => {
  it("offers a renamed server's tools under our names only, and calls them by theirs", async () => {
    gateway.grant(lease.token, grant({ servers: { sourcegraph: { url: upstreamUrl, rename: { code_search: "search" } } } }));
    expect(toolNames((await rpc("sourcegraph", { method: "tools/list" })).body)).toEqual(["code_search"]);
    const r = await rpc("sourcegraph", { method: "tools/call", params: { name: "code_search", arguments: { query: "x" } } });
    expect(r.body).toContain("ran search");
    expect(JSON.parse(received.at(-1)!.body)).toMatchObject({ method: "tools/call", params: { name: "search", arguments: { query: "x" } } });
    expect(calls.at(-1)).toMatchObject({ tool: "code_search", decision: "allowed" });
  });

  it("refuses a renamed server's tools by their own names, without forwarding", async () => {
    gateway.grant(lease.token, grant({ servers: { sourcegraph: { url: upstreamUrl, rename: { code_search: "search" } } } }));
    const r = await rpc("sourcegraph", { method: "tools/call", params: { name: "create_comment", arguments: {} } });
    expect(r.body).toContain("Gustwork blocked this call");
    expect(calls).toEqual([expect.objectContaining({ tool: "create_comment", decision: "blocked" })]);
    expect(received).toEqual([]);
  });

  it("serves an in-process server through the same policy", async () => {
    const seen: string[] = [];
    const local = (async (_url: unknown, init?: RequestInit) => {
      const m = JSON.parse(String(init?.body)) as { id: number; method: string; params?: { name?: string } };
      seen.push(m.method);
      const result = m.method === "tools/list" ? { tools: TOOLS } : { content: [{ type: "text", text: `local ${m.params?.name}` }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    gateway.grant(lease.token, grant({ servers: { sourcegraph: { url: "gustwork:code_search", fetch: local } } }));
    expect((await rpc("sourcegraph", { method: "tools/call", params: { name: "search", arguments: {} } })).body).toContain("local search");
    expect((await rpc("sourcegraph", { method: "tools/call", params: { name: "delete_repo", arguments: {} } })).body).toContain("Gustwork blocked this call");
    expect(received).toEqual([]);
    // Annotations first (to decide), then the allowed call; the blocked one never reached it.
    expect(seen).toEqual(["tools/list", "tools/call"]);
  });
});

describe("rewriteMessages", () => {
  it("leaves non-JSON alone", () => {
    expect(rewriteMessages("nope", "application/json", () => ({}))).toBe("nope");
  });
});

describe("open leases", () => {
  it("allow every host but still authenticate", async () => {
    const open = proxy.lease({ allow: [], open: true });
    const status = (token: string) =>
      new Promise<number>((resolve) => {
        const req = request(
          { host: "127.0.0.1", port: proxyPort, path: `${upstreamUrl}`, headers: { "proxy-authorization": `Basic ${Buffer.from(`gustwork:${token}`).toString("base64")}` } },
          (res) => (res.resume(), resolve(res.statusCode ?? 0)),
        );
        req.end();
      });
    expect(await status(open.token)).toBe(200);
    expect(await status(lease.token)).toBe(403);
  });
});
