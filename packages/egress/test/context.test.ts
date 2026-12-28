import { AsyncLocalStorage } from "node:async_hooks";
import { request } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { GIT_HOST, GitGateway, gitOriginUrl } from "../src/git";
import { MCP_HOST, McpGateway, mcpServerUrl } from "../src/mcp";
import { EgressProxy } from "../src/proxy";

/**
 * A request of a sandbox comes in at a server that works for every organization. What a run's grants
 * then ask the worker has to happen as that run: on hosted, the database shows nothing to code that
 * works for no organization, and there is no GitHub token either (gustwork#455).
 */
const run = new AsyncLocalStorage<string>();
const git = new GitGateway();
const mcp = new McpGateway();
const proxy = new EgressProxy({ local: { [GIT_HOST]: git.handler, [MCP_HOST]: mcp.handler } });
let port: number;
beforeAll(async () => void (port = (await proxy.listen(0, "127.0.0.1")).port));
afterAll(() => proxy.close());

function send(token: string, method: string, url: string, body?: object): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers = { host: new URL(url).host, "content-type": "application/json", "proxy-authorization": `Basic ${Buffer.from(`gustwork:${token}`).toString("base64")}` };
    const req = request({ host: "127.0.0.1", port, method, path: url, headers }, (res) => res.resume().on("end", () => resolve(res.statusCode ?? 0)));
    req.on("error", reject);
    req.end(body && JSON.stringify(body));
  });
}

it("asks a run's grants in the context they were made in", async () => {
  const asked: string[] = [];
  const as = (what: string) => void asked.push(`${what} as ${run.getStore() ?? "nobody"}`);
  const remote = (repo: string) => async () => {
    as(`remote of ${repo}`);
    throw new Error("far enough");
  };
  const lease = run.run("run 1", () => {
    const lease = proxy.lease({ allow: [], onBlocked: ({ host }) => as(`blocked ${host}`) });
    git.grant(lease.token, { repo: "acme/api", remote: remote("acme/api"), readOnly: [{ repo: "acme/lib", remote: remote("acme/lib") }], pushTo: { repo: "bot/api", remote: remote("bot/api") } });
    mcp.grant(lease.token, {
      servers: { code_search: { url: "gustwork:code_search", fetch: async () => (as("fetch"), Response.json({ jsonrpc: "2.0", id: 1, result: {} })) } },
      decide: () => (as("decide"), { decision: "approve" }),
      approved: () => (as("approved"), true),
      onCall: () => as("onCall"),
    });
    return lease;
  });

  for (const repo of ["acme/api", "acme/lib", "bot/api"]) expect(await send(lease.token, "GET", `${gitOriginUrl(repo)}/info/refs?service=git-upload-pack`)).toBe(502);
  expect(await send(lease.token, "POST", mcpServerUrl("code_search"), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search" } })).toBe(200);
  expect(await send(lease.token, "GET", "http://elsewhere.example/")).toBe(403);

  expect(asked).toContain("fetch as run 1");
  expect([...new Set(asked)].sort()).toEqual(["approved", "blocked elsewhere.example", "decide", "fetch", "onCall", "remote of acme/api", "remote of acme/lib", "remote of bot/api"].map((what) => `${what} as run 1`));
});
