import { AsyncResource } from "node:async_hooks";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { isAllowed, parseAllowlist, type AllowRule } from "./allowlist";
import { feed } from "./relay";

export interface BlockedRequest {
  host: string;
  port: number;
}

/** One run's access through the proxy. Its token is the proxy password; release it when the run ends. */
export interface Lease {
  readonly token: string;
  /** Proxy URL for `HTTP(S)_PROXY`, as seen from the sandbox (`host` is the proxy's address there). */
  url(host: string, port: number): string;
  release(): void;
}

/**
 * Serves a host that exists only inside the proxy (the git gateway's
 * `git.gustwork.internal`). It gets plain-HTTP requests that carried valid
 * lease credentials, plus that lease's token so it can look up what the run
 * may do. Allowlists don't apply to it: one that stands in front of an outside
 * host asks `allows` whether this lease may reach that host, and a refusal is
 * reported as if the sandbox had asked for it.
 */
export type LocalHandler = (req: IncomingMessage, res: ServerResponse, ctx: { token: string; url: URL; allows: (host: string, port: number) => boolean }) => void;

interface Entry {
  token: string;
  rules: AllowRule[];
  /** Every host is allowed (GUSTWORK_SANDBOX_EGRESS=open); local hosts still need the lease. */
  open: boolean;
  onBlocked: (b: BlockedRequest) => void;
  reported: Set<string>;
}

const USER = "gustwork";
// Hop-by-hop headers (RFC 9110 §7.6.1) plus our own credentials: never forwarded upstream.
const HOP = new Set(["connection", "keep-alive", "proxy-authorization", "proxy-authenticate", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);

/**
 * A small forward proxy (HTTP CONNECT for HTTPS, absolute-URI requests for
 * plain HTTP) that is the sandboxes' only way out. Every request must carry a
 * lease token as Basic proxy credentials, and may only reach hosts on that
 * lease's allowlist. Anything else is refused and reported once per host.
 */
export class EgressProxy {
  private leases = new Map<string, Entry>();
  private server: Server;
  private sockets = new Set<Socket | Duplex>();

  constructor(
    private opts: {
      connect?: (port: number, host: string) => Socket;
      local?: Record<string, LocalHandler>;
      /**
       * Serves plain requests made to the proxy itself (`GET /path`, not
       * `GET http://host/path`) without proxy credentials: the model gateway,
       * which checks its own per-run keys. Without it they get 400.
       */
      direct?: (req: IncomingMessage, res: ServerResponse) => void;
      /**
       * Decides where a connection to an allowed host really goes: resolves the name, checks the
       * address, and returns the address to connect to. A throw refuses the request (403,
       * `X-Gustwork-Egress: blocked-address`) and no connection is made. Hosted Gustwork uses it to
       * keep an allowed name from leading to a private or metadata address (docs/hosted.md
       * section 3). Without it the proxy connects to the name, as before.
       */
      resolve?: (host: string, port: number) => Promise<string>;
    } = {},
  ) {
    this.server = createServer((req, res) => this.forward(req, res));
    this.server.on("connect", (req: IncomingMessage, socket: Duplex, head: Buffer) => this.tunnel(req, socket, head));
    this.server.on("connection", (s: Socket) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
  }

  listen(port: number, host = "0.0.0.0"): Promise<AddressInfo> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => resolve(this.server.address() as AddressInfo));
    });
  }

  close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /**
   * `allow` takes allowlist entries (see allowlist.ts); `open` allows every host.
   * `onBlocked` fires once per refused host and port, in the context the lease was made in: it is
   * called for a request of the sandbox, which belongs to no organization by itself (gustwork#455).
   */
  lease(input: { allow: string[]; open?: boolean; onBlocked?: (b: BlockedRequest) => void }): Lease {
    const token = randomBytes(24).toString("hex");
    this.leases.set(token, { token, rules: parseAllowlist(input.allow), open: input.open ?? false, onBlocked: AsyncResource.bind(input.onBlocked ?? (() => {})), reported: new Set() });
    return {
      token,
      url: (host, port) => `http://${USER}:${token}@${host.includes(":") ? `[${host}]` : host}:${port}`,
      release: () => void this.leases.delete(token),
    };
  }

  private authenticate(req: IncomingMessage): Entry | undefined {
    const m = /^Basic\s+(\S+)$/i.exec(req.headers["proxy-authorization"] ?? "");
    if (!m) return undefined;
    const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep < 0 || decoded.slice(0, sep) !== USER) return undefined;
    const given = Buffer.from(decoded.slice(sep + 1));
    for (const [token, entry] of this.leases) {
      const want = Buffer.from(token);
      if (given.length === want.length && timingSafeEqual(given, want)) return entry;
    }
    return undefined;
  }

  private check(entry: Entry, host: string, port: number): boolean {
    if (entry.open || isAllowed(entry.rules, host, port)) return true;
    this.report(entry, host, port);
    return false;
  }

  /** Tells the lease's owner about a refused host and port, once. */
  private report(entry: Entry, host: string, port: number) {
    const key = `${host}:${port}`;
    if (!entry.reported.has(key)) {
      entry.reported.add(key);
      try {
        entry.onBlocked({ host, port });
      } catch {
        // Reporting must never break the proxy.
      }
    }
  }

  /** The address to connect to for an allowed host, or undefined (after reporting it) when `resolve` refuses it. */
  private async addressOf(entry: Entry, host: string, port: number): Promise<string | undefined> {
    if (!this.opts.resolve) return host;
    try {
      return await this.opts.resolve(host, port);
    } catch {
      this.report(entry, host, port);
      return undefined;
    }
  }

  private tunnel(req: IncomingMessage, client: Duplex, head: Buffer) {
    this.sockets.add(client);
    client.on("close", () => this.sockets.delete(client));
    client.on("error", () => client.destroy());
    const refuse = (status: string, extra = "") => client.end(`HTTP/1.1 ${status}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);

    const entry = this.authenticate(req);
    if (!entry) return refuse("407 Proxy Authentication Required", 'Proxy-Authenticate: Basic realm="gustwork"\r\n');
    const target = parseAuthority(req.url ?? "");
    if (!target) return refuse("400 Bad Request");
    // Local hosts speak plain HTTP only.
    if (this.opts.local?.[target.host]) return refuse("400 Bad Request");
    if (!this.check(entry, target.host, target.port)) return refuse("403 Forbidden", "X-Gustwork-Egress: blocked\r\n");

    void this.addressOf(entry, target.host, target.port).then((address) => {
      if (address === undefined) return refuse("403 Forbidden", "X-Gustwork-Egress: blocked-address\r\n");
      if (client.destroyed) return;
      this.pipe(client, head, target.port, address, refuse);
    });
  }

  private pipe(client: Duplex, head: Buffer, port: number, address: string, refuse: (status: string, extra?: string) => void) {
    const upstream = (this.opts.connect ?? ((p, h) => connect(p, h)))(port, address);
    this.sockets.add(upstream);
    upstream.on("close", () => this.sockets.delete(upstream));
    let open = false;
    upstream.once("connect", () => {
      open = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => {
      if (open) client.destroy();
      else refuse("502 Bad Gateway");
    });
    client.on("close", () => upstream.destroy());
  }

  private forward(req: IncomingMessage, res: ServerResponse) {
    const deny = (code: number, headers: Record<string, string> = {}) => {
      res.writeHead(code, { "content-length": "0", connection: "close", ...headers }).end();
    };
    // Only a tunnel carries a WebSocket. Codex goes on over plain HTTP at once after a 426, and tries again after a 404 (gustwork#409).
    const webSocket = /\bwebsocket\b/i.test(req.headers.upgrade ?? "");
    const noWebSockets = () => deny(426, { upgrade: "HTTP/1.1", connection: "upgrade, close" });
    if (req.url?.startsWith("/")) return webSocket ? noWebSockets() : this.opts.direct ? this.opts.direct(req, res) : deny(400);
    const entry = this.authenticate(req);
    if (!entry) return deny(407, { "proxy-authenticate": 'Basic realm="gustwork"' });
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      return deny(400);
    }
    if (url.protocol !== "http:") return deny(400);
    const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
    const local = this.opts.local?.[host];
    const port = Number(url.port || 80);
    if (!local && !this.check(entry, host, port)) return deny(403, { "x-gustwork-egress": "blocked" });
    if (webSocket) return noWebSockets();
    if (local) return local(req, res, { token: entry.token, url, allows: (h, p) => this.check(entry, h, p) });

    // The request body waits (paused) while the address is looked up.
    void this.addressOf(entry, host, port).then((address) => {
      if (res.destroyed) return;
      if (address === undefined) return deny(403, { "x-gustwork-egress": "blocked-address" });
      this.send(req, res, url, port, address, deny);
    });
  }

  private send(req: IncomingMessage, res: ServerResponse, url: URL, port: number, host: string, deny: (code: number, headers?: Record<string, string>) => void) {
    // Host must name the allowed target, whatever the client sent.
    const headers = { ...Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k))), host: url.host };
    const up = httpRequest(
      {
        host,
        port,
        method: req.method,
        path: `${url.pathname}${url.search}`,
        headers,
        ...(this.opts.connect ? { createConnection: () => this.opts.connect!(port, host) } : {}),
      },
      (upRes) => {
        const out = Object.fromEntries(Object.entries(upRes.headers).filter(([k]) => !HOP.has(k)));
        res.writeHead(upRes.statusCode ?? 502, out);
        feed(upRes, res);
      },
    );
    up.on("error", () => (res.headersSent ? res.destroy() : deny(502)));
    res.on("close", () => up.destroy());
    feed(req, up);
  }
}

/** Parses a CONNECT target: "host:port" or "[v6]:port". */
export function parseAuthority(s: string): { host: string; port: number } | undefined {
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(s) ?? /^([^:\s/]+):(\d+)$/.exec(s);
  if (!m) return undefined;
  const port = Number(m[2]);
  if (!(port >= 1 && port <= 65535)) return undefined;
  return { host: m[1]!.toLowerCase(), port };
}
