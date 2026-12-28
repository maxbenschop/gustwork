import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, request, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_HOST, GitGateway, gitOriginUrl, type GitGrant } from "../src/git";
import { EgressProxy, type Lease } from "../src/proxy";

/**
 * Connections that break off or go silent halfway, on the sandbox's side and on the code host's
 * (gustwork#371, gustwork#373). It may cost one run one transfer, and must be over for both sides.
 * It must never end the process: vitest fails this file on an error nobody handled.
 */
const IDLE_MS = 1000;
const pkt = (s: string) => `${(s.length + 4).toString(16).padStart(4, "0")}${s}`;
/** The start of a push to the run's branch: the commands, then a pack that isn't one. */
const PUSH = Buffer.concat([Buffer.from(`${pkt(`${"0".repeat(40)} ${"b".repeat(40)} refs/heads/gustwork/x\0report-status side-band-64k`)}0000PACK`), Buffer.alloc(200_000, 1)]);
const PUSHED = "application/x-git-receive-pack-request";

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

let answer: (req: IncomingMessage, res: ServerResponse) => void;
let host: Server;
let hostPort: number;
let gateway: GitGateway;
let proxy: EgressProxy;
let proxyPort: number;
let lease: Lease;

const allow = (grant: Partial<GitGrant> = {}) =>
  gateway.grant(lease.token, { repo: "acme/api", pushBranch: "gustwork/x", remote: async () => ({ url: `http://127.0.0.1:${hostPort}/acme/api.git`, headers: { authorization: "Basic x" } }), ...grant });

beforeEach(async () => {
  host = createServer((req, res) => answer(req, res));
  hostPort = await new Promise<number>((r) => host.listen(0, "127.0.0.1", () => r((host.address() as AddressInfo).port)));
  gateway = new GitGateway();
  proxy = new EgressProxy({ local: { [GIT_HOST]: (...args) => gateway.handler(...args) }, connect: () => connect(hostPort, "127.0.0.1") });
  proxyPort = (await proxy.listen(0, "127.0.0.1")).port;
  lease = proxy.lease({ allow: ["mirror.test"] });
  allow();
});

afterEach(async () => {
  await proxy.close();
  host.closeAllConnections();
  await new Promise((r) => host.close(r));
});

/** A request as the sandbox makes it, through the proxy with its lease. */
const sandbox = (method: string, url: string, headers: OutgoingHttpHeaders = {}) => {
  const req = request({ host: "127.0.0.1", port: proxyPort, method, path: url, headers: { "proxy-authorization": `Basic ${Buffer.from(`gustwork:${lease.token}`).toString("base64")}`, ...headers } });
  req.on("error", () => {});
  return req;
};
/** What the sandbox got, once the connection has nothing more to give: `whole` when the answer was not cut off. */
const got = (req: ClientRequest) =>
  new Promise<{ status: number; body: Buffer; whole: boolean }>((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d: Buffer) => chunks.push(d));
      res.on("error", () => {});
      res.on("close", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), whole: res.complete }));
    });
  });
/** Resolves once the code host has seen its side of a request end, with whether all of it arrived. */
const hostSees = (then: (req: IncomingMessage, res: ServerResponse) => void = (req) => void req.resume()) => {
  const started = deferred<void>();
  const ended = deferred<{ whole: boolean }>();
  answer = (req, res) => {
    started.resolve();
    req.on("error", () => {});
    res.on("close", () => ended.resolve({ whole: req.complete && res.writableFinished }));
    then(req, res);
  };
  return { started: started.promise, ended: ended.promise };
};
const cutAfter = (bytes: number) => (req: IncomingMessage, res: ServerResponse) => {
  req.resume().on("end", () => res.writeHead(200).write(Buffer.alloc(bytes, 1), () => res.socket!.destroy()));
};

describe("a sandbox that goes away halfway", () => {
  const push = (body: Buffer, headers: OutgoingHttpHeaders = {}) => {
    const req = sandbox("POST", `${gitOriginUrl("acme/api")}/git-receive-pack`, { "content-type": PUSHED, "content-length": 5_000_000, ...headers });
    req.write(body);
    return req;
  };

  // The start of a compressed body: the rest never comes.
  const bodies: [Buffer, OutgoingHttpHeaders][] = [
    [PUSH, {}],
    [gzipSync(Buffer.concat([PUSH, randomBytes(100_000)])).subarray(0, -20), { "content-encoding": "gzip" }],
  ];

  it("ends its push at the code host, plain or compressed", async () => {
    for (const [body, headers] of bodies) {
      const upstream = hostSees();
      const req = push(body, headers);
      await upstream.started;
      req.destroy();
      expect(await upstream.ended).toEqual({ whole: false });
    }
  });

  it("sends nothing on of a push that was held for the path check, and leaves no file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gustwork-relay-"));
    vi.stubEnv("TMPDIR", dir);
    try {
      let asked = 0;
      answer = (_req, res) => void (asked++, res.end());
      allow({ pathScopes: ["src/**"], pathBase: "main" });
      for (const [body, headers] of bodies) {
        const req = push(body, headers);
        await vi.waitFor(() => expect(readdirSync(dir)).toHaveLength(1));
        req.destroy();
        await vi.waitFor(() => expect(readdirSync(dir)).toEqual([]));
      }
      expect(asked).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ends the download it asked for, from git, LFS storage and a mirror", async () => {
    const endless = (_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200);
      const more = () => {
        while (!res.destroyed && res.write(Buffer.alloc(64_000, 1)));
      };
      res.on("drain", more);
      more();
    };
    const oid = await lfsObject("download");
    for (const [method, url] of [
      ["POST", `${gitOriginUrl("acme/api")}/git-upload-pack`],
      ["GET", `${gitOriginUrl("acme/api")}/info/lfs/objects/${oid}`],
      ["GET", "http://mirror.test/big.tar"],
    ] as const) {
      const upstream = hostSees(endless);
      const req = sandbox(method, url);
      req.on("response", (res) => res.on("error", () => {}).once("data", () => req.destroy()));
      req.end();
      expect(await upstream.ended, url).toEqual({ whole: false });
    }
  });
});

describe("a code host that breaks off halfway", () => {
  it("breaks the transfer off at the sandbox too, from git, LFS storage and a mirror", async () => {
    const oid = await lfsObject("download");
    answer = cutAfter(100_000);
    for (const [method, url] of [
      ["POST", `${gitOriginUrl("acme/api")}/git-upload-pack`],
      ["GET", `${gitOriginUrl("acme/api")}/info/lfs/objects/${oid}`],
      ["GET", "http://mirror.test/big.tar"],
    ] as const) {
      const req = sandbox(method, url);
      req.end();
      const r = await got(req);
      expect({ status: r.status, whole: r.whole, received: r.body.length }, url).toEqual({ status: 200, whole: false, received: 100_000 });
    }
  });

  it("answers a push it no longer takes with the reason", async () => {
    answer = (req) => void req.once("data", () => req.socket.destroy());
    const req = sandbox("POST", `${gitOriginUrl("acme/api")}/git-receive-pack`, { "content-type": PUSHED });
    req.write(PUSH);
    const r = await got(req);
    expect(r.status).toBe(502);
    expect(r.body.toString()).toMatch(/^git gateway: (socket hang up|read ECONNRESET|write EPIPE|write ECONNRESET)\n$/);
  });
});

describe("a code host that goes silent", () => {
  beforeEach(() => {
    gateway = new GitGateway({ idleMs: IDLE_MS });
    allow();
  });

  it("is given up before its answer, and the sandbox hears why", async () => {
    const oid = await lfsObject("download");
    const uploaded = await lfsObject("upload");
    const cases = [
      ["POST", `${gitOriginUrl("acme/api")}/git-upload-pack`, `git gateway: 127.0.0.1:${hostPort} sent nothing for ${IDLE_MS} ms\n`],
      ["GET", `${gitOriginUrl("acme/api")}/info/lfs/objects/${oid}`, `{"message":"git gateway: 127.0.0.1:${hostPort}: ETIMEDOUT"}`],
      ["PUT", `${gitOriginUrl("acme/api")}/info/lfs/objects/${uploaded}`, `{"message":"git gateway: 127.0.0.1:${hostPort}: ETIMEDOUT"}`],
    ] as const;
    answer = (req) => void req.resume();
    await Promise.all(
      cases.map(async ([method, url, why]) => {
        const req = sandbox(method, url);
        req.end();
        const r = await got(req);
        expect({ status: r.status, body: r.body.toString() }, url).toEqual({ status: 502, body: why });
      }),
    );
  });

  it("is given up halfway through a download", async () => {
    answer = (req, res) => void req.resume().on("end", () => res.writeHead(200).write("0008NAK\n"));
    const req = sandbox("POST", `${gitOriginUrl("acme/api")}/git-upload-pack`);
    req.end();
    const r = await got(req);
    expect({ ...r, body: r.body.toString() }).toEqual({ status: 200, whole: false, body: "0008NAK\n" });
  });

  it("is waited for as long as it keeps sending, however slowly", async () => {
    // As git does while it prepares a pack: an empty packet now and then (uploadpack.keepAlive).
    answer = (_req, res) => {
      res.writeHead(200);
      let left = 10;
      const timer = setInterval(() => (left-- ? res.write("0005\x01") : (clearInterval(timer), res.end("0000"))), IDLE_MS / 5);
    };
    const req = sandbox("POST", `${gitOriginUrl("acme/api")}/git-upload-pack`);
    req.end();
    const r = await got(req);
    expect({ whole: r.whole, body: r.body.toString() }).toEqual({ whole: true, body: `${"0005\x01".repeat(10)}0000` });
  });
});

/** Has the gateway take in an action for an object, as the LFS batch request before a transfer does. */
async function lfsObject(operation: "download" | "upload"): Promise<string> {
  const oid = createHash("sha256").update(operation).digest("hex");
  answer = (req, res) => {
    req.resume();
    res.end(JSON.stringify({ objects: [{ oid, size: 5, actions: { [operation]: { href: `http://127.0.0.1:${hostPort}/store/${oid}` } } }] }));
  };
  const req = sandbox("POST", `${gitOriginUrl("acme/api")}/info/lfs/objects/batch`, { "content-type": "application/vnd.git-lfs+json" });
  req.end(JSON.stringify({ operation, objects: [{ oid, size: 5 }] }));
  expect((await got(req)).status).toBe(200);
  return oid;
}
