import { createServer as createHttp, request, type Server } from "node:http";
import { connect, createServer as createTcp, type AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePublic } from "../src/guard";
import { EgressProxy, parseAuthority, type BlockedRequest, type Lease } from "../src/proxy";

/**
 * The proxy is exercised for real over loopback. Its upstream connector maps
 * every host name to a local server, so "allowed.test" and "blocked.test"
 * need no DNS.
 */
let proxy: EgressProxy;
let proxyPort: number;
let upstream: Server;
let upstreamPort: number;
let echo: ReturnType<typeof createTcp>;
let echoPort: number;
let blocked: BlockedRequest[];
let lease: Lease;

const listen = (s: { listen: (p: number, h: string, cb: () => void) => unknown; address: () => unknown }) =>
  new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));

beforeEach(async () => {
  upstream = createHttp((req, res) => res.end(`hello from ${req.headers.host}${req.url} auth=${req.headers["proxy-authorization"] ?? "none"}`));
  upstreamPort = await listen(upstream);
  echo = createTcp((s) => s.pipe(s));
  echoPort = await listen(echo);
  proxy = new EgressProxy({ connect: (port) => connect(port === 443 ? echoPort : upstreamPort, "127.0.0.1") });
  proxyPort = (await proxy.listen(0, "127.0.0.1")).port;
  blocked = [];
  lease = proxy.lease({ allow: ["allowed.test", "*.wild.test"], onBlocked: (b) => blocked.push(b) });
});

afterEach(async () => {
  await proxy.close();
  upstream.close();
  echo.close();
});

const auth = (token: string) => `Basic ${Buffer.from(`gustwork:${token}`).toString("base64")}`;

/** Sends a CONNECT and resolves with the status line and, when tunnelled, what the echo server sent back. */
function tunnel(target: string, token?: string): Promise<{ status: string; echoed?: string }> {
  return new Promise((resolve, reject) => {
    const s = connect(proxyPort, "127.0.0.1", () => {
      s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${token ? `Proxy-Authorization: ${auth(token)}\r\n` : ""}\r\n`);
    });
    let buf = "";
    s.setEncoding("utf8").on("data", (d: string) => {
      buf += d;
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      const status = buf.slice(0, buf.indexOf("\r\n"));
      if (!status.includes(" 200 ")) return (s.destroy(), resolve({ status }));
      const rest = buf.slice(end + 4);
      if (!rest) return void s.write("ping");
      s.destroy();
      resolve({ status, echoed: rest });
    });
    s.on("error", reject);
  });
}

function get(url: string, token?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: proxyPort, path: url, headers: token ? { "proxy-authorization": auth(token) } : {} }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (d: string) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("EgressProxy", () => {
  it("tunnels HTTPS to allowed hosts", async () => {
    expect(await tunnel("allowed.test:443", lease.token)).toEqual({ status: "HTTP/1.1 200 Connection Established", echoed: "ping" });
    expect(await tunnel("sub.wild.test:443", lease.token)).toMatchObject({ echoed: "ping" });
    expect(blocked).toEqual([]);
  });

  it("refuses other hosts and ports, and reports each once", async () => {
    expect((await tunnel("example.com:443", lease.token)).status).toContain("403");
    expect((await tunnel("example.com:443", lease.token)).status).toContain("403");
    expect((await tunnel("allowed.test:22", lease.token)).status).toContain("403");
    expect(blocked).toEqual([
      { host: "example.com", port: 443 },
      { host: "allowed.test", port: 22 },
    ]);
  });

  it("requires a valid lease token", async () => {
    expect((await tunnel("allowed.test:443")).status).toContain("407");
    expect((await tunnel("allowed.test:443", "nope")).status).toContain("407");
    lease.release();
    expect((await tunnel("allowed.test:443", lease.token)).status).toContain("407");
  });

  it("keeps each lease to its own allowlist", async () => {
    const other = proxy.lease({ allow: ["other.test"] });
    expect((await tunnel("allowed.test:443", other.token)).status).toContain("403");
    expect((await tunnel("other.test:443", lease.token)).status).toContain("403");
    expect(await tunnel("other.test:443", other.token)).toMatchObject({ echoed: "ping" });
  });

  it("forwards plain HTTP to allowed hosts without leaking the proxy credentials", async () => {
    expect(await get("http://allowed.test/simple/?q=1", lease.token)).toEqual({ status: 200, body: "hello from allowed.test/simple/?q=1 auth=none" });
    expect((await get("http://blocked.test/", lease.token)).status).toBe(403);
    expect((await get("http://allowed.test/")).status).toBe(407);
    expect(blocked).toEqual([{ host: "blocked.test", port: 80 }]);
  });

  it("hands plain requests to the direct handler without proxy credentials, or refuses them", async () => {
    const plain = async (port: number) => {
      const res = await fetch(`http://127.0.0.1:${port}/model/v1/messages`, { method: "POST", body: "{}" });
      return { status: res.status, body: await res.text() };
    };
    expect((await plain(proxyPort)).status).toBe(400);
    const direct = new EgressProxy({ direct: (req, res) => res.end(`direct ${req.method} ${req.url}`) });
    const port = (await direct.listen(0, "127.0.0.1")).port;
    try {
      expect(await plain(port)).toEqual({ status: 200, body: "direct POST /model/v1/messages" });
    } finally {
      await direct.close();
    }
  });

  it("answers a WebSocket upgrade with 426, so the client goes on over plain HTTP", async () => {
    const served: string[] = [];
    const direct = new EgressProxy({ direct: (req, res) => (served.push(`${req.method} ${req.url}`), res.end("direct")), connect: () => connect(upstreamPort, "127.0.0.1") });
    const port = (await direct.listen(0, "127.0.0.1")).port;
    const token = direct.lease({ allow: ["allowed.test"], onBlocked: (b) => blocked.push(b) }).token;
    const upgrade = (path: string, to: string, credentials = token) =>
      new Promise<{ status?: number; upgrade?: string; connection?: string }>((resolve, reject) => {
        const headers = { connection: "Upgrade", upgrade: to, "proxy-authorization": auth(credentials) };
        const req = request({ host: "127.0.0.1", port, path, headers }, (res) => (res.resume(), resolve({ status: res.statusCode, upgrade: res.headers.upgrade, connection: res.headers.connection })));
        req.on("error", reject).end();
      });
    try {
      const refused = { status: 426, upgrade: "HTTP/1.1", connection: "upgrade, close" };
      expect(await upgrade("/model/responses", "websocket")).toEqual(refused);
      expect(await upgrade("http://allowed.test/socket", "WebSocket")).toEqual(refused);
      expect(served).toEqual([]);
      // Who may ask, and where to, comes first: a refused host is still reported.
      expect((await upgrade("http://allowed.test/socket", "websocket", "nope")).status).toBe(407);
      expect((await upgrade("http://blocked.test/socket", "websocket")).status).toBe(403);
      expect(blocked).toEqual([{ host: "blocked.test", port: 80 }]);
      // Java's HTTP client and `curl --http2` offer HTTP/2 this way and take an HTTP/1.1 answer.
      expect((await upgrade("/model/v1/models", "h2c")).status).toBe(200);
      expect(served).toEqual(["GET /model/v1/models"]);
    } finally {
      await direct.close();
    }
  });

  it("builds proxy URLs with the token as the password", () => {
    expect(lease.url("172.20.0.2", 3128)).toBe(`http://gustwork:${lease.token}@172.20.0.2:3128`);
  });
});

/** docs/hosted.md section 3: on hosted, an allowed name must not lead to an address on our own network. */
describe("EgressProxy with an address check", () => {
  const answers: Record<string, string[]> = {
    "public.test": ["93.184.216.34"],
    "rebind.test": ["10.0.0.7"],
    "metadata.test": ["169.254.169.254"],
    "mixed.test": ["93.184.216.34", "192.168.1.1"],
  };
  const lookup = async (host: string) => (answers[host] ?? []).map((address) => ({ address, family: 4 }));
  let guarded: EgressProxy;
  let port: number;
  let dialled: string[];
  let token: string;
  let refused: BlockedRequest[];

  beforeEach(async () => {
    dialled = [];
    refused = [];
    guarded = new EgressProxy({
      resolve: async (host) => (await resolvePublic(host, { lookup }))[0]!.address,
      connect: (p, host) => (dialled.push(`${host}:${p}`), connect(p === 443 ? echoPort : upstreamPort, "127.0.0.1")),
    });
    port = (await guarded.listen(0, "127.0.0.1")).port;
    token = guarded.lease({ allow: Object.keys(answers).concat("169.254.169.254", "127.0.0.1", "[::1]"), onBlocked: (b) => refused.push(b) }).token;
    proxyPort = port;
  });
  afterEach(() => guarded.close());

  const headerOf = (name: string, url: string) =>
    new Promise<string | undefined>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: url, headers: { "proxy-authorization": auth(token) } }, (res) => (res.resume(), resolve(res.headers[name] as string | undefined)));
      req.on("error", reject);
      req.end();
    });

  it("connects an allowed public name to the address that was checked", async () => {
    expect(await tunnel("public.test:443", token)).toMatchObject({ echoed: "ping" });
    expect(await get("http://public.test/x", token)).toEqual({ status: 200, body: "hello from public.test/x auth=none" });
    expect(dialled).toEqual(["93.184.216.34:443", "93.184.216.34:80"]);
    expect(refused).toEqual([]);
  });

  it("refuses an allowed name that resolves to a private or metadata address, without connecting", async () => {
    for (const host of ["rebind.test", "metadata.test", "mixed.test"]) {
      expect((await tunnel(`${host}:443`, token)).status, `CONNECT ${host}`).toContain("403");
      expect((await tunnel(`${host}:443`, token)).status, `CONNECT ${host} again`).toContain("403");
      expect((await get(`http://${host}/latest/meta-data/`, token)).status, `GET ${host}`).toBe(403);
    }
    expect(await headerOf("x-gustwork-egress", "http://metadata.test/")).toBe("blocked-address");
    expect(dialled).toEqual([]);
    // Once per host and port, like any other refusal.
    expect(refused).toEqual(["rebind.test", "metadata.test", "mixed.test"].flatMap((host) => [{ host, port: 443 }, { host, port: 80 }]));
  });

  it("refuses allowed literal addresses on our own network", async () => {
    expect((await tunnel("169.254.169.254:443", token)).status).toContain("403");
    expect((await get("http://169.254.169.254/latest/meta-data/", token)).status).toBe(403);
    expect((await get("http://127.0.0.1/", token)).status).toBe(403);
    expect((await tunnel("[::1]:443", token)).status).toContain("403");
    expect(dialled).toEqual([]);
  });
});

describe("parseAuthority", () => {
  it("parses CONNECT targets", () => {
    expect(parseAuthority("Example.com:443")).toEqual({ host: "example.com", port: 443 });
    expect(parseAuthority("[::1]:8443")).toEqual({ host: "::1", port: 8443 });
    expect(parseAuthority("example.com")).toBeUndefined();
    expect(parseAuthority("example.com:0")).toBeUndefined();
    expect(parseAuthority("http://example.com:80")).toBeUndefined();
  });
});
