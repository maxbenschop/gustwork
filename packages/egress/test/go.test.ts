import { createServer, request, type IncomingHttpHeaders, type RequestListener, type Server } from "node:http";
import type { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GO_HOST, GoGateway } from "../src/go";
import { EgressProxy, type BlockedRequest } from "../src/proxy";

/**
 * The gateway behind the real proxy, with stand-ins for Google's two hosts: a mirror that keeps small
 * files itself and redirects for a large one, and the storage it redirects to.
 */
const SIGNATURE = "c2lnbmVkLWFkZHJlc3M";
const ZIP = "/github.com/aws/aws-sdk-go/@v/v1.55.5.zip";
const STORED = `https://storage.googleapis.com/proxy-golang-org-prod/6f1c.zip?X-Goog-Signature=${SIGNATURE}`;
const zip = Buffer.alloc(3 * 1024 * 1024, "module source ");

let proxy: EgressProxy;
let port: number;
let blocked: BlockedRequest[];
let idleMs: number;
let servers: Server[];
/** What went out, as the other side got it. */
let sent: { url: string; headers: IncomingHttpHeaders; body: string }[];
/** What the mirror and the storage answer. A test replaces them. */
let mirror: RequestListener;
let storage: RequestListener;

const serve = async (origin: string, answer: RequestListener) => {
  const server = createServer((req, res) => {
    const seen = { url: origin + req.url, headers: req.headers, body: "" };
    sent.push(seen);
    req.on("data", (d) => (seen.body += d));
    answer(req, res);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return [origin, (server.address() as AddressInfo).port] as const;
};
const redirectTo = (location?: string): RequestListener => (_req, res) => res.writeHead(302, location === undefined ? {} : { location }).end(`<a href="${location}">Found</a>`);

beforeEach(async () => {
  servers = [];
  sent = [];
  idleMs = 300;
  mirror = (req, res) => {
    if (req.url === ZIP) return redirectTo(STORED)(req, res);
    if (req.url === "/github.com/acme/small/@v/v1.0.0.info") return res.writeHead(200, { "content-type": "application/json", "set-cookie": "a=b" }).end('{"Version":"v1.0.0"}');
    res.writeHead(req.url!.includes("/gone/") ? 410 : 404, { "content-type": "text/plain" }).end("not found: module acme.example/x: no matching versions");
  };
  storage = (_req, res) => res.writeHead(200, { "content-type": "application/zip", "content-length": zip.length }).end(zip);
  const ports = new Map([
    await serve("https://proxy.golang.org", (req, res) => mirror(req, res)),
    await serve("https://storage.googleapis.com", (req, res) => storage(req, res)),
  ]);
  const go = new GoGateway({
    get idleMs() {
      return idleMs;
    },
    // Any other host has no port here, which fails the request and its test.
    request: ((url: URL, options: object, onAnswer: never) => request(`http://127.0.0.1:${ports.get(url.origin)}${url.pathname}${url.search}`, options, onAnswer)) as unknown as typeof httpsRequest,
  });
  proxy = new EgressProxy({ local: { [GO_HOST]: go.handler } });
  port = (await proxy.listen(0, "127.0.0.1")).port;
  blocked = [];
});

afterEach(async () => {
  await proxy.close();
  for (const s of servers) (s.closeAllConnections(), s.close());
});

/** Asks as `go` does with `GOPROXY=http://go.gustwork.internal`. `cut`: the answer broke off. */
function ask(path: string, opts: { allow?: string[]; method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const { token } = proxy.lease({ allow: opts.allow ?? ["proxy.golang.org"], onBlocked: (b) => blocked.push(b) });
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer; cut: boolean }>((resolve, reject) => {
    const headers = { ...opts.headers, ...(opts.body && { "content-length": opts.body.length }), "proxy-authorization": `Basic ${Buffer.from(`gustwork:${token}`).toString("base64")}` };
    const req = request({ host: "127.0.0.1", port, method: opts.method ?? "GET", path: `http://${GO_HOST}${path}`, headers }, (res) => {
      const chunks: Buffer[] = [];
      const done = (cut: boolean) => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks), cut });
      res.on("data", (d: Buffer) => chunks.push(d)).on("end", () => done(false)).on("error", () => done(true));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

describe("GoGateway", () => {
  it("follows the mirror to its storage for a large module, and streams it (gustwork#402)", async () => {
    const r = await ask(ZIP);
    expect({ status: r.status, type: r.headers["content-type"], length: r.headers["content-length"], cut: r.cut }).toEqual({ status: 200, type: "application/zip", length: String(zip.length), cut: false });
    expect(r.body.equals(zip)).toBe(true);
    expect(sent.map((s) => s.url)).toEqual([`https://proxy.golang.org${ZIP}`, STORED]);
    // Where it came from stays with the worker, and it is no request the run has to hear about.
    expect(JSON.stringify(r.headers)).not.toContain("googleapis");
    expect(blocked).toEqual([]);
  });

  it("passes on what the mirror answers itself, with the statuses `go` acts on", async () => {
    const info = await ask("/github.com/acme/small/@v/v1.0.0.info");
    expect({ status: info.status, type: info.headers["content-type"], body: info.body.toString() }).toEqual({ status: 200, type: "application/json", body: '{"Version":"v1.0.0"}' });
    expect(info.headers).not.toHaveProperty("set-cookie");
    // `,direct` in GOPROXY only applies after a 404 or a 410, and `go` prints what came with it.
    expect(await ask("/acme.example/x/@v/list")).toMatchObject({ status: 404, body: Buffer.from("not found: module acme.example/x: no matching versions") });
    expect((await ask("/acme.example/gone/@v/list")).status).toBe(410);
  });

  it("follows a redirect to nowhere else, and never passes on another host's answer", async () => {
    const elsewhere = [
      "https://evil.example/proxy-golang-org-prod/x.zip",
      "https://storage.googleapis.com/another-bucket/x.zip",
      "https://storage.googleapis.com/proxy-golang-org-prod/../another-bucket/x.zip",
      "https://storage.googleapis.com/proxy-golang-org-prod/%2e%2e/another-bucket/x.zip",
      "https://storage.googleapis.com/proxy-golang-org-production/x.zip",
      "https://storage.googleapis.com:8443/proxy-golang-org-prod/x.zip",
      "https://storage.googleapis.com.evil.example/proxy-golang-org-prod/x.zip",
      "https://storage.googleapis.com@evil.example/proxy-golang-org-prod/x.zip",
      "http://storage.googleapis.com/proxy-golang-org-prod/x.zip",
      "/proxy-golang-org-prod/x.zip",
      undefined,
    ];
    for (const location of elsewhere) {
      sent = [];
      mirror = redirectTo(location);
      const r = await ask(ZIP);
      expect(r.status, location).toBe(502);
      expect(r.body.toString(), location).toMatch(/^Go module gateway: proxy\.golang\.org redirected to \S+, which is not where it keeps modules\n$/);
      expect(sent.map((s) => s.url), location).toEqual([`https://proxy.golang.org${ZIP}`]);
    }
  });

  it("follows one redirect, not a chain", async () => {
    storage = redirectTo("https://storage.googleapis.com/proxy-golang-org-prod/again.zip");
    const r = await ask(ZIP);
    expect([r.status, r.body.toString()]).toEqual([502, "Go module gateway: storage.googleapis.com answered 302 for this module\n"]);
    expect(sent).toHaveLength(2);
  });

  it("keeps the signed address to itself when the storage refuses it", async () => {
    storage = (req, res) => res.writeHead(403, { "content-type": "application/xml" }).end(`<Error><Code>ExpiredToken</Code><Url>${req.url}</Url></Error>`);
    const r = await ask(ZIP);
    expect([r.status, r.body.toString()]).toEqual([502, "Go module gateway: storage.googleapis.com answered 403 for this module\n"]);
    expect(JSON.stringify(r.headers) + r.body).not.toContain(SIGNATURE);
  });

  it("is closed for a sandbox that may not reach the mirror, and reports that like any refused host", async () => {
    for (const allow of [[], ["golang.org", "storage.googleapis.com", GO_HOST], ["proxy.golang.org:8443"]]) {
      blocked = [];
      const r = await ask(ZIP, { allow });
      expect([r.status, r.body.toString()]).toEqual([403, "Go module gateway: proxy.golang.org is not one of the hosts this sandbox may reach\n"]);
      expect(blocked).toEqual([expect.objectContaining({ host: "proxy.golang.org", port: 443 })]);
    }
    expect(sent).toEqual([]);
    expect((await ask(ZIP, { allow: ["*.golang.org"] })).status).toBe(200);
  });

  it("sends nothing of the sandbox's own but the path", async () => {
    const r = await ask("/github.com/acme/small/@v/v1.0.0.info?note=a-secret", { headers: { authorization: "Bearer a-secret", cookie: "a-secret", "user-agent": "a-secret", "x-note": "a-secret" }, body: "a-secret" });
    expect(r.status).toBe(200);
    expect(sent).toEqual([{ url: "https://proxy.golang.org/github.com/acme/small/@v/v1.0.0.info", headers: { host: expect.any(String), connection: expect.any(String) }, body: "" }]);
  });

  it("only takes a GET", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) expect((await ask("/github.com/acme/small/@v/v1.0.0.info", { method, body: "x" })).status, method).toBe(405);
    expect(sent).toEqual([]);
  });

  it("never ends a transfer that broke off as if it were complete", async () => {
    storage = (_req, res) => (res.writeHead(200, { "content-type": "application/zip" }), res.write(zip.subarray(0, 100_000), () => res.destroy()));
    expect(await ask(ZIP)).toMatchObject({ status: 200, cut: true });
  });

  it("gives up on a host that goes silent, before and during a transfer", async () => {
    mirror = () => {};
    const r = await ask(ZIP);
    expect([r.status, r.body.toString()]).toEqual([502, "Go module gateway: proxy.golang.org: ETIMEDOUT\n"]);
    mirror = redirectTo(STORED);
    storage = (_req, res) => (res.writeHead(200), res.write("a start"));
    expect(await ask(ZIP)).toMatchObject({ status: 200, cut: true, body: Buffer.from("a start") });
  });

  it("stops its own download when the sandbox has gone", async () => {
    // Not because it went silent.
    idleMs = 60_000;
    let left = false;
    storage = (_req, res) => (res.on("close", () => (left = true)), res.writeHead(200), res.write("a start"));
    const { token, release } = proxy.lease({ allow: ["proxy.golang.org"] });
    const headers = { "proxy-authorization": `Basic ${Buffer.from(`gustwork:${token}`).toString("base64")}` };
    await new Promise<void>((resolve) => {
      const req = request({ host: "127.0.0.1", port, path: `http://${GO_HOST}${ZIP}`, headers }, (res) => res.once("data", () => (req.destroy(), resolve())).on("error", () => {}));
      req.on("error", () => {}).end();
    });
    await vi.waitFor(() => expect(left).toBe(true));
    release();
  });
});
