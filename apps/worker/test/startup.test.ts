import { request } from "node:http";
import { createServer } from "node:net";
import type { SandboxBackend } from "@gustwork/core";
import { GIT_HOST, GitGateway, GO_HOST, MCP_HOST, McpGateway } from "@gustwork/egress";
import { ModelGateway } from "@gustwork/gateway";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { checkDatabase, egressMode, globalAllowlist, hostedRefusals, optionalNumber, setting, startEgress, StartupError } from "../src/startup";
import { scopedTestDb } from "./scoped-db";

/* What the worker checks and starts before anything else (HALL-151: split out of index.ts). */

const freePort = () =>
  new Promise<number>((done) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });

describe("settings", () => {
  it("setting: the value, else the default, else a clear error", () => {
    expect(setting({ A: "1" }, "A", "2")).toBe("1");
    expect(setting({}, "A", "2")).toBe("2");
    expect(() => setting({}, "A")).toThrow("A is not set");
  });

  it("optionalNumber: unset or 0 means no limit; a negative or non-number is refused", () => {
    expect(optionalNumber({}, "N")).toBeUndefined();
    expect(optionalNumber({ N: "0" }, "N")).toBeUndefined();
    expect(optionalNumber({ N: " 1.5 " }, "N")).toBe(1.5);
    expect(() => optionalNumber({ N: "-1" }, "N")).toThrow("N must be a non-negative number");
    expect(() => optionalNumber({ N: "lots" }, "N")).toThrow("N must be a non-negative number");
  });

  it("egressMode: proxy by default, open on request, anything else one line", () => {
    expect(egressMode({})).toBe("proxy");
    expect(egressMode({ GUSTWORK_SANDBOX_EGRESS: "open" })).toBe("open");
    expect(() => egressMode({ GUSTWORK_SANDBOX_EGRESS: "wide" })).toThrow(StartupError);
  });

  it("globalAllowlist: GUSTWORK_EGRESS_ALLOW self-hosted; ignored with a warning on hosted", () => {
    expect(globalAllowlist({ GUSTWORK_EGRESS_ALLOW: "a.example.com, b.example.com" }, false)).toEqual(["a.example.com", "b.example.com"]);
    const warned: string[] = [];
    expect(globalAllowlist({ GUSTWORK_EGRESS_ALLOW: "a.example.com" }, true, (l) => void warned.push(l))).toEqual([]);
    expect(warned).toHaveLength(1);
  });
});

describe("hostedRefusals", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("nothing self-hosted", () => {
    delete process.env.GUSTWORK_HOSTED;
    expect(hostedRefusals()).toEqual([]);
  });

  it("on hosted with Docker sandboxes: one line that says why", () => {
    Object.assign(process.env, { GUSTWORK_HOSTED: "1", GUSTWORK_HOSTED_DOMAIN: "gustwork.test", GUSTWORK_KMS_URL: "https://vault.test/v1/transit", GUSTWORK_KMS_TOKEN: "t", GUSTWORK_SANDBOX_PROVIDER: "docker" });
    const lines = hostedRefusals();
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => l.startsWith("GUSTWORK_HOSTED=1 refuses to start: "))).toBe(true);
    expect(lines.join("\n")).toContain("GUSTWORK_SANDBOX_PROVIDER is docker");
  });
});

const scoped = await scopedTestDb();
afterAll(scoped.close);

describe("checkDatabase", () => {
  it("passes on a current schema with a system handle that sees every organization", async () => {
    await expect(checkDatabase(scoped.db, () => scoped.system, {})).resolves.toBeUndefined();
  });

  it("a database it can't use is one line, not a stack trace", async () => {
    const broken = { execute: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:5432"); }, select: () => { throw new Error("connect ECONNREFUSED 127.0.0.1:5432"); }, $client: { query: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:5432"); } } } as never;
    const err = await checkDatabase(broken, () => broken, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect((err as StartupError).lines).toEqual([expect.stringContaining("ECONNREFUSED")]);
  });
});

describe("startEgress", () => {
  const gateways = () => ({ git: new GitGateway(), mcp: new McpGateway(), gateway: new ModelGateway() });
  const backend = (closed: string[]): SandboxBackend & { name: "docker" } => ({
    name: "docker",
    provider: { create: async () => { throw new Error("no"); } },
    proxyHost: "Host.Docker.Internal",
    list: async () => [],
    remove: async () => {},
    close: async () => void closed.push("backend"),
  });

  it("starts the proxy and the sandbox backend, and closes both", async () => {
    const port = await freePort();
    const closed: string[] = [];
    const lines: string[] = [];
    const egress = await startEgress({ env: { GUSTWORK_EGRESS_PORT: String(port) }, ...gateways(), defaultImage: "img", open: false, hosted: false, startBackend: async () => backend(closed), log: (l) => void lines.push(l) });
    expect(egress.port).toBe(port);
    expect(egress.host).toBe("Host.Docker.Internal");
    expect(lines).toEqual([`[egress] docker sandboxes reach the proxy, git and model gateways at Host.Docker.Internal:${port}`]);
    await egress.close();
    expect(closed).toEqual(["backend"]);
    // The port is free again.
    const again = await startEgress({ env: { GUSTWORK_EGRESS_PORT: String(port) }, ...gateways(), defaultImage: "img", open: false, hosted: false, startBackend: async () => backend([]), log: () => {} });
    await again.close();
  });

  it("serves the hosts that exist only inside the proxy, to a run that may use them", async () => {
    const port = await freePort();
    const egress = await startEgress({ env: { GUSTWORK_EGRESS_PORT: String(port) }, ...gateways(), defaultImage: "img", open: false, hosted: false, startBackend: async () => backend([]), log: () => {} });
    const { token } = egress.proxy.lease({ allow: [] });
    const ask = (host: string) =>
      new Promise<string>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path: `http://${host}/x`, headers: { "proxy-authorization": `Basic ${Buffer.from(`gustwork:${token}`).toString("base64")}` } }, (res) => {
          let body = "";
          res.on("data", (d) => (body += d)).on("end", () => resolve(`${res.statusCode} ${body.trim()}`));
        });
        req.on("error", reject).end();
      });
    // Each answers for itself; a host the proxy doesn't know gets its own refusal.
    expect(await ask(GO_HOST)).toBe("403 Go module gateway: proxy.golang.org is not one of the hosts this sandbox may reach");
    for (const host of [GIT_HOST, MCP_HOST]) expect(await ask(host), host).not.toBe(await ask("other.gustwork.internal"));
    await egress.close();
  });

  it("a backend that can't start is one line, and the proxy's port is let go", async () => {
    const port = await freePort();
    const err = await startEgress({
      env: { GUSTWORK_EGRESS_PORT: String(port) },
      ...gateways(),
      defaultImage: "img",
      open: false,
      hosted: false,
      startBackend: async () => {
        throw new Error("Docker isn't running");
      },
      log: () => {},
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect((err as StartupError).lines).toEqual(["can't start sandboxes: Docker isn't running"]);
    const again = await startEgress({ env: { GUSTWORK_EGRESS_PORT: String(port) }, ...gateways(), defaultImage: "img", open: false, hosted: false, startBackend: async () => backend([]), log: () => {} });
    await again.close();
  });
});
