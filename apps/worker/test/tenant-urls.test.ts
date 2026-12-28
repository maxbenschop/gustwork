import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { beginOidc, clearOidcCache } from "@gustwork/auth";
import { EgressProxy, MCP_HOST, McpGateway, mcpServerUrl, tenantFetch } from "@gustwork/egress";
import { type CallRecord, HttpChatModel, ModelGateway } from "@gustwork/gateway";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { postBudgetAlert, postSlackWebhook } from "../src/slack-webhook";

/**
 * docs/hosted.md section 3, HALL-51: on hosted Gustwork every kind of URL a tenant supplies is
 * refused at request time when it points at the metadata address, at loopback, or at a name that
 * resolves to a private address ("localhost", through the system resolver). Each test wires the
 * component the way the worker and the web app do, with the real `tenantFetch`.
 *
 * A local server listens on loopback the whole time: a request that got through would reach
 * something, and `reached` would say so. "not allowed" in the error is the guard's own refusal,
 * not a connection that happened to fail.
 */
const TARGETS = ["https://169.254.169.254", "https://127.0.0.1", "https://localhost", "https://[::1]", "https://10.0.0.1", "http://127.0.0.1"];
const REFUSED = /is not allowed/;

let decoy: Server;
let decoyPort: number;
let reached = 0;

beforeAll(async () => {
  decoy = createServer((_req, res) => (reached++, void res.end("{}")));
  await new Promise<void>((r) => decoy.listen(0, "127.0.0.1", r));
  decoyPort = (decoy.address() as AddressInfo).port;
});
afterAll(() => void decoy.close());
beforeEach(() => {
  process.env.GUSTWORK_HOSTED = "1";
  reached = 0;
});
afterEach(() => {
  delete process.env.GUSTWORK_HOSTED;
  expect(reached, "a request reached a server on this machine").toBe(0);
});

/** Every target, plus the decoy's own port over http and https. */
const targets = () => [...TARGETS, `http://127.0.0.1:${decoyPort}`, `https://127.0.0.1:${decoyPort}`, `https://localhost:${decoyPort}`];

describe("hosted: tenant-supplied URLs are refused at request time", () => {
  it("model base URLs, in the model gateway", async () => {
    const gateway = new ModelGateway({ fetch: tenantFetch, sleep: async () => {}, retries: 0 });
    const server = createServer(gateway.handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const baseUrl of targets()) {
        const calls: CallRecord[] = [];
        const grant = gateway.grant({
          runId: "run-1",
          userId: null,
          routes: [{ providerId: "p1", providerName: "Tenant model", model: "m", protocol: "anthropic", baseUrl, apiKey: "sk-real" }],
          record: (c) => void calls.push(c),
        });
        const access = grant.access(url);
        // The agent's own call to the gateway is not a tenant URL: plain fetch.
        const res = await fetch(`${access.baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": access.apiKey, "anthropic-version": "2023-06-01" },
          body: JSON.stringify({ model: "m", max_tokens: 1, messages: [] }),
        });
        expect(res.status, baseUrl).toBeGreaterThanOrEqual(500);
        expect(calls.at(-1), baseUrl).toMatchObject({ status: 0 });
        expect(calls.at(-1)!.error, baseUrl).toMatch(REFUSED);
        grant.revoke();
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("model base URLs, in a direct chat call (the setup page's \"test this provider\")", async () => {
    const chat = new HttpChatModel(tenantFetch);
    for (const baseUrl of targets()) {
      for (const protocol of ["anthropic", "openai"] as const) {
        await expect(chat.complete({ model: { model: "m", protocol, baseUrl, apiKey: "k" }, system: "s", user: "u" }), `${protocol} ${baseUrl}`).rejects.toThrow(REFUSED);
      }
    }
  });

  it("MCP server URLs, in the tool gateway", async () => {
    const gateway = new McpGateway({ fetch: tenantFetch });
    const proxy = new EgressProxy({ local: { [MCP_HOST]: gateway.handler } });
    const port = (await proxy.listen(0, "127.0.0.1")).port;
    const lease = proxy.lease({ allow: [] });
    const call = (method: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: method === "tools/call" ? { name: "search", arguments: {} } : {} });
        const req = request(
          { host: "127.0.0.1", port, method: "POST", path: mcpServerUrl("tenant"), headers: { "proxy-authorization": `Basic ${Buffer.from(`gustwork:${lease.token}`).toString("base64")}`, "content-type": "application/json" } },
          (res) => {
            let out = "";
            res.setEncoding("utf8").on("data", (d: string) => (out += d));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: out }));
          },
        );
        req.on("error", reject);
        req.end(body);
      });
    try {
      for (const base of targets()) {
        gateway.grant(lease.token, {
          servers: { tenant: { url: `${base}/mcp`, headers: { authorization: "Bearer tenant-secret" } } },
          decide: () => ({ decision: "allow" }),
          approved: () => false,
          onCall: () => {},
        });
        for (const method of ["initialize", "tools/list", "tools/call"]) {
          const r = await call(method);
          // tools/call first looks the tool up upstream; a failed lookup counts as destructive, but "allow" still sends it.
          expect(r.status, `${method} ${base}`).toBe(502);
          expect(r.body, `${method} ${base}`).toMatch(REFUSED);
        }
      }
    } finally {
      await proxy.close();
    }
  });

  it("OIDC issuers, at discovery", async () => {
    for (const issuer of targets()) {
      clearOidcCache();
      const err = await beginOidc({ issuer: `${issuer}/realms/acme`, clientId: "gustwork" }, "https://acme.gustwork.test/auth/oidc/callback", { providerId: "p", returnTo: "/", test: false }).catch((e: unknown) => e as Error & { kind?: string });
      expect(err, issuer).toMatchObject({ kind: "config" });
      // An http issuer is refused before any request; the others by the guarded fetch.
      expect((err as Error).message, issuer).toMatch(issuer.startsWith("http:") ? /must use https/ : REFUSED);
    }
  });

  it("a budget's Slack webhook", async () => {
    for (const base of targets()) {
      const logged: string[] = [];
      expect(await postSlackWebhook(`${base}/services/T0/B0/x`, "Budget reached", (m) => logged.push(m)), base).toBe(false);
      expect(logged.join("\n"), base).toMatch(REFUSED);
    }
  });
});

describe("self-hosted: the same URLs are requested as before", () => {
  it("reaches a model, a tool server and a webhook on this machine", async () => {
    delete process.env.GUSTWORK_HOSTED;
    const base = `http://127.0.0.1:${decoyPort}`;
    expect(await postSlackWebhook(`${base}/hook`, "hello", () => {})).toBe(true);
    // It arrives, and this server's "{}" is an answer without text.
    await expect(new HttpChatModel(tenantFetch).complete({ model: { model: "m", protocol: "anthropic", baseUrl: base, apiKey: "k" }, system: "s", user: "u" })).rejects.toThrow("answer was empty");
    expect(reached).toBe(2);
    reached = 0;
  });

  it("posts a budget alert only to a Slack webhook, and keeps what it was given out of the log", async () => {
    delete process.env.GUSTWORK_HOSTED;
    // What a reference to the wrong secret resolves to: a key, or a URL on another host.
    for (const wrong of ["sk-not-a-webhook-0123456789", `http://127.0.0.1:${decoyPort}/hook`, "https://hooks.slack.com.evil.test/services/x"]) {
      const logged: string[] = [];
      expect(await postBudgetAlert(wrong, "Budget reached", (m) => logged.push(m)), wrong).toBe(false);
      expect(logged.join("\n"), wrong).toMatch(/not a https:\/\/hooks\.slack\.com\/ URL/);
      expect(logged.join("\n")).not.toContain(wrong);
    }
    expect(reached).toBe(0);
    // A failed request names no URL either.
    const logged: string[] = [];
    expect(await postSlackWebhook("sk-not-a-webhook-0123456789", "hello", (m) => logged.push(m))).toBe(false);
    expect(logged.join("\n")).toMatch(/Slack webhook failed/);
    expect(logged.join("\n")).not.toContain("sk-not-a-webhook");
  });
});
