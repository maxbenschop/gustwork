import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import type { Readable } from "node:stream";
import { resolvePublic } from "./guard";
import { endWhenIdle, feed } from "./relay";

/**
 * Git LFS through the git gateway (gustwork#208).
 *
 * A sandbox's LFS endpoint is its git remote plus `/info/lfs`, so it lands here. The gateway asks
 * the code host's batch API with Gustwork's credential and answers with actions that point back
 * at itself: `GET` (download) and `PUT` (upload) on `…/info/lfs/objects/<oid>`, `POST` on
 * `…/objects/<oid>/verify`. What the host answered (a storage URL on another host name, often
 * pre-signed, and its `Authorization` header) stays in this process, keyed by the run's lease.
 * The sandbox never sees it, and needs no allowed host for the storage.
 */
export const LFS_MEDIA = "application/vnd.git-lfs+json";

const MAX_BATCH_BYTES = 8 << 20;
const MAX_VERIFY_BYTES = 64 << 10;
/**
 * Actions kept per lease: beyond it the oldest go, and the client asks the batch API again. git-lfs
 * asks for 100 objects at a time and transfers them before the next batch, so a few thousand loses
 * nothing, while each may hold a long pre-signed address a run could otherwise pile up in this process.
 */
const MAX_ACTIONS = 4_000;
const MAX_REDIRECTS = 5;
const OID = /^[0-9a-f]{64}$/;

export type LfsRoute = { repo: string } & ({ kind: "batch" } | { kind: "object"; oid: string } | { kind: "verify"; oid: string } | { kind: "locks" });

/** `/owner/name(.git)/info/lfs/objects/batch`, `…/objects/<oid>`, `…/objects/<oid>/verify`, `…/locks…`. */
export function parseLfsPath(url: URL): LfsRoute | undefined {
  const m = /^\/((?:~?[A-Za-z0-9_.@-]+\/)(?:[A-Za-z0-9_.-]+\/){0,19}[A-Za-z0-9_.-]+?)(?:\.git)?\/info\/lfs\/(objects\/batch|objects\/[0-9a-f]{64}(?:\/verify)?|locks(?:\/[A-Za-z0-9_.-]+){0,2})$/.exec(url.pathname);
  if (!m) return undefined;
  const repo = m[1]!;
  if (repo.split("/").some((part) => /^\.+$/.test(part))) return undefined;
  const rest = m[2]!;
  if (rest === "objects/batch") return { repo, kind: "batch" };
  if (rest.startsWith("locks")) return { repo, kind: "locks" };
  const oid = rest.slice("objects/".length, "objects/".length + 64);
  return { repo, kind: rest.endsWith("/verify") ? "verify" : "object", oid };
}

type Op = "download" | "upload" | "verify";

interface StoredAction {
  href: string;
  header: Record<string, string>;
  /** Epoch ms after which the host no longer honours it. Undefined: for as long as the grant lives. */
  expires?: number;
}

/** The storage actions the code host handed out, per lease. They never leave this process. */
export class LfsActions {
  private byToken = new Map<string, Map<string, StoredAction>>();

  constructor(private now: () => number = Date.now) {}

  private key = (repo: string, op: Op, oid: string) => `${repo.toLowerCase()}\0${op}\0${oid}`;

  put(token: string, repo: string, op: Op, oid: string, action: StoredAction) {
    let actions = this.byToken.get(token);
    if (!actions) this.byToken.set(token, (actions = new Map()));
    const key = this.key(repo, op, oid);
    actions.delete(key);
    actions.set(key, action);
    if (actions.size > MAX_ACTIONS) actions.delete(actions.keys().next().value!);
  }

  get(token: string, repo: string, op: Op, oid: string): StoredAction | undefined {
    const actions = this.byToken.get(token);
    const key = this.key(repo, op, oid);
    const found = actions?.get(key);
    if (found?.expires !== undefined && found.expires <= this.now()) {
      actions!.delete(key);
      return undefined;
    }
    return found;
  }

  /** When the lease's grant ends. */
  drop(token: string) {
    this.byToken.delete(token);
  }
}

export interface LfsContext {
  token: string;
  /** The repository as the grant names it. */
  repo: string;
  /** Whether this run may upload to it: a push grant, on the run's own repository. */
  push: boolean;
  remote: () => Promise<{ url: string; headers: Record<string, string> }>;
  actions: LfsActions;
  /** The sandbox-facing address of `repo`, without a trailing slash: `http://git.gustwork.internal/owner/name.git`. */
  origin: string;
  /** How long the other side may send nothing before a transfer is given up. */
  idleMs: number;
  request?: typeof httpRequest;
  /** Hosted: storage addresses come from a code host a tenant chose, so only https to public addresses. */
  publicOnly?: boolean;
  now?: () => number;
}

export async function handleLfs(req: IncomingMessage, res: ServerResponse, route: LfsRoute, ctx: LfsContext): Promise<void> {
  if (route.kind === "locks") return lfsDeny(res, 404, "Git LFS file locking is not available through Gustwork's git gateway");
  if (route.kind === "batch") return req.method === "POST" ? batch(req, res, ctx) : lfsDeny(res, 405, "use POST");
  if (route.kind === "verify") return req.method === "POST" ? verify(req, res, route.oid, ctx) : lfsDeny(res, 405, "use POST");
  if (req.method === "GET") return download(req, res, route.oid, ctx);
  if (req.method === "PUT") return upload(req, res, route.oid, ctx);
  return lfsDeny(res, 405, "use GET or PUT");
}

async function batch(req: IncomingMessage, res: ServerResponse, ctx: LfsContext) {
  const raw = await readBody(req, MAX_BATCH_BYTES);
  if (!raw) return lfsDeny(res, 413, "LFS batch request too large");
  let ask: { operation?: unknown; objects?: unknown; ref?: { name?: unknown } };
  try {
    ask = JSON.parse(raw.toString("utf8")) as typeof ask;
  } catch {
    return lfsDeny(res, 422, "malformed LFS batch request");
  }
  const operation = ask.operation;
  if (operation !== "download" && operation !== "upload") return lfsDeny(res, 422, "LFS batch operation must be download or upload");
  if (operation === "upload" && !ctx.push) return lfsDeny(res, 403, `this run may not push Git LFS objects to ${ctx.repo}`);
  if (!Array.isArray(ask.objects)) return lfsDeny(res, 422, "malformed LFS batch request");
  const objects: { oid: string; size: number }[] = [];
  for (const o of ask.objects as { oid?: unknown; size?: unknown }[]) {
    if (typeof o?.oid !== "string" || !OID.test(o.oid) || typeof o.size !== "number" || !Number.isSafeInteger(o.size) || o.size < 0) return lfsDeny(res, 422, "malformed LFS object in batch request");
    objects.push({ oid: o.oid, size: o.size });
  }
  const asked = new Set(objects.map((o) => o.oid));

  const remote = await ctx.remote();
  // Only the basic transfer: its actions are plain GETs and PUTs the gateway can stand in front of.
  const body = Buffer.from(JSON.stringify({ operation, transfers: ["basic"], objects, hash_algo: "sha256", ...(typeof ask.ref?.name === "string" ? { ref: { name: ask.ref.name } } : {}) }));
  const up = await send(ctx, new URL(`${remote.url.replace(/\/+$/, "")}/info/lfs/objects/batch`), {
    method: "POST",
    headers: { ...remote.headers, accept: LFS_MEDIA, "content-type": LFS_MEDIA, "content-length": String(body.length) },
    body,
  });
  const status = up.statusCode ?? 502;
  if (status === 401 || status === 407) {
    up.resume();
    return lfsDeny(res, 502, `git gateway: ${new URL(remote.url).host} rejected Gustwork's credential for ${ctx.repo} (${status})`);
  }
  const text = await readBody(up, MAX_BATCH_BYTES);
  let reply: { message?: unknown; objects?: unknown } = {};
  try {
    reply = JSON.parse((text ?? Buffer.alloc(0)).toString("utf8")) as typeof reply;
  } catch {
    // Not JSON: an error page. The status below says enough.
  }
  if (status !== 200) {
    const said = typeof reply.message === "string" ? `: ${scrub(reply.message)}` : "";
    return lfsDeny(res, status >= 400 && status < 600 ? status : 502, `${new URL(remote.url).host} answered ${status} to the Git LFS batch request for ${ctx.repo}${said}`);
  }

  const now = (ctx.now ?? Date.now)();
  const out: Record<string, unknown>[] = [];
  for (const o of (Array.isArray(reply.objects) ? reply.objects : []) as Record<string, unknown>[]) {
    if (typeof o?.oid !== "string" || !asked.has(o.oid)) continue;
    const item: Record<string, unknown> = { oid: o.oid, size: typeof o.size === "number" ? o.size : objects.find((x) => x.oid === o.oid)!.size, authenticated: true };
    const error = o.error as { code?: unknown; message?: unknown } | undefined;
    if (error && typeof error === "object") item.error = { code: typeof error.code === "number" ? error.code : 500, message: typeof error.message === "string" ? scrub(error.message) : "the code host reported an error for this object" };
    const actions = o.actions as Record<string, { href?: unknown; header?: unknown; expires_in?: unknown; expires_at?: unknown } | undefined> | undefined;
    if (actions && typeof actions === "object") {
      const mine: Record<string, unknown> = {};
      for (const op of operation === "download" ? (["download"] as const) : (["upload", "verify"] as const)) {
        const a = actions[op];
        if (!a || typeof a.href !== "string") continue;
        const header: Record<string, string> = {};
        if (a.header && typeof a.header === "object") for (const [k, v] of Object.entries(a.header as Record<string, unknown>)) if (typeof v === "string") header[k] = v;
        const expiry = expiresAt(a, now);
        ctx.actions.put(ctx.token, ctx.repo, op, o.oid, { href: a.href, header, expires: expiry });
        mine[op] = {
          href: `${ctx.origin}/info/lfs/objects/${o.oid}${op === "verify" ? "/verify" : ""}`,
          // When to ask again. Nothing else of the host's action is passed on.
          ...(expiry !== undefined ? { expires_at: new Date(expiry).toISOString() } : {}),
        };
      }
      if (Object.keys(mine).length) item.actions = mine;
    }
    out.push(item);
  }
  json(res, 200, { transfer: "basic", objects: out, hash_algo: "sha256" });
}

function expiresAt(a: { expires_in?: unknown; expires_at?: unknown }, now: number): number | undefined {
  if (typeof a.expires_in === "number" && Number.isFinite(a.expires_in) && a.expires_in > 0) return now + a.expires_in * 1000;
  if (typeof a.expires_at === "string") {
    const at = Date.parse(a.expires_at);
    if (!Number.isNaN(at)) return at;
  }
  return undefined;
}

async function download(req: IncomingMessage, res: ServerResponse, oid: string, ctx: LfsContext) {
  const action = ctx.actions.get(ctx.token, ctx.repo, "download", oid);
  if (!action) return lfsDeny(res, 404, `no download was granted for ${oid}: ask the LFS batch API first`);
  const headers = await storageHeaders(action, ctx);
  if (typeof req.headers.range === "string") headers.range = req.headers.range;
  let target = new URL(action.href);
  let up: IncomingMessage;
  for (let hop = 0; ; hop++) {
    up = await send(ctx, target, { method: "GET", headers });
    const status = up.statusCode ?? 502;
    if (status < 300 || status >= 400 || typeof up.headers.location !== "string") break;
    up.resume();
    if (hop >= MAX_REDIRECTS) return lfsDeny(res, 502, `LFS storage redirected too often for ${oid}`);
    const next = new URL(up.headers.location, target);
    // A credential is for the host that was given it.
    if (next.origin !== target.origin) for (const k of Object.keys(headers)) if (k.toLowerCase() !== "range") delete headers[k];
    target = next;
  }
  const status = up.statusCode ?? 502;
  if (status !== 200 && status !== 206) {
    up.resume();
    // Never the storage's own words: its error pages can quote the signed request.
    return lfsDeny(res, status === 404 || status === 410 ? 404 : 502, `LFS storage answered ${status} for ${oid}`);
  }
  // The sandbox went away in the meantime.
  if (res.destroyed) return void up.destroy();
  const out: Record<string, string> = { "content-type": "application/octet-stream" };
  if (typeof up.headers["content-length"] === "string") out["content-length"] = up.headers["content-length"];
  if (typeof up.headers["content-range"] === "string") out["content-range"] = up.headers["content-range"];
  res.writeHead(status, out);
  res.on("close", () => up.destroy());
  feed(up, res);
}

async function upload(req: IncomingMessage, res: ServerResponse, oid: string, ctx: LfsContext) {
  if (!ctx.push) return lfsDeny(res, 403, `this run may not push Git LFS objects to ${ctx.repo}`);
  const action = ctx.actions.get(ctx.token, ctx.repo, "upload", oid);
  if (!action) return lfsDeny(res, 404, `no upload was granted for ${oid}: ask the LFS batch API first`);
  const headers = await storageHeaders(action, ctx);
  if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) headers["content-type"] = "application/octet-stream";
  // Object stores sign for a known length and refuse a chunked body, so the sandbox's length is passed on.
  // Unless the host asked for a chunked body in the action itself, as GitLab does: then it goes chunked, as
  // git-lfs would send it. Never both: a front proxy (nginx) answers 400 to a request that carries the two.
  const chunked = Object.entries(headers).some(([k, v]) => k.toLowerCase() === "transfer-encoding" && /\bchunked\b/i.test(v));
  for (const k of Object.keys(headers)) if (k.toLowerCase() === "content-length" || (!chunked && k.toLowerCase() === "transfer-encoding")) delete headers[k];
  if (!chunked && typeof req.headers["content-length"] === "string") headers["content-length"] = req.headers["content-length"];
  const up = await send(ctx, new URL(action.href), { method: "PUT", headers, body: req });
  const status = up.statusCode ?? 502;
  up.resume();
  if (status < 200 || status >= 300) return lfsDeny(res, status === 403 || status === 422 ? status : 502, `LFS storage answered ${status} to the upload of ${oid}`);
  res.writeHead(200, { "content-length": "0" });
  res.end();
}

async function verify(req: IncomingMessage, res: ServerResponse, oid: string, ctx: LfsContext) {
  if (!ctx.push) return lfsDeny(res, 403, `this run may not push Git LFS objects to ${ctx.repo}`);
  const action = ctx.actions.get(ctx.token, ctx.repo, "verify", oid);
  if (!action) return lfsDeny(res, 404, `no upload was granted for ${oid}: ask the LFS batch API first`);
  const raw = await readBody(req, MAX_VERIFY_BYTES);
  if (!raw) return lfsDeny(res, 413, "LFS verify request too large");
  const headers = await storageHeaders(action, ctx);
  const up = await send(ctx, new URL(action.href), { method: "POST", headers: { accept: LFS_MEDIA, "content-type": LFS_MEDIA, ...headers, "content-length": String(raw.length) }, body: raw });
  const status = up.statusCode ?? 502;
  up.resume();
  if (status < 200 || status >= 300) return lfsDeny(res, status === 404 || status === 422 ? status : 502, `the code host answered ${status} when verifying ${oid}`);
  json(res, 200, {});
}

/** The action's own headers; Gustwork's credential only for the code host itself, and only when the action brought none. */
async function storageHeaders(action: StoredAction, ctx: LfsContext): Promise<Record<string, string>> {
  const headers = { ...action.header };
  if (Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) return headers;
  const remote = await ctx.remote();
  return new URL(action.href).origin === new URL(remote.url).origin ? { ...remote.headers, ...headers } : headers;
}

async function send(ctx: LfsContext, target: URL, o: { method: string; headers: Record<string, string>; body?: Buffer | Readable }): Promise<IncomingMessage> {
  let lookup: LookupFunction | undefined;
  if (ctx.publicOnly) {
    if (target.protocol !== "https:") throw new Error(`LFS storage must be reached over https, not ${target.protocol}//${target.host}`);
    // Connect to the address that was checked, so a second DNS answer cannot differ.
    const [first] = await resolvePublic(target.hostname);
    lookup = ((_host: string, opts: { all?: boolean }, cb: (err: null, address: unknown, family?: number) => void) =>
      opts?.all ? cb(null, [{ address: first!.address, family: first!.family }]) : cb(null, first!.address, first!.family)) as unknown as LookupFunction;
  }
  const request = ctx.request ?? (target.protocol === "https:" ? (httpsRequest as unknown as typeof httpRequest) : httpRequest);
  return new Promise<IncomingMessage>((resolve, reject) => {
    const up = request(target, { method: o.method, headers: o.headers, timeout: ctx.idleMs, ...(lookup ? { lookup } : {}) }, resolve);
    endWhenIdle(up, target.host, ctx.idleMs);
    // The address may be pre-signed: say which host, never the whole URL.
    up.on("error", (err) => reject(new Error(`${target.host}: ${(err as NodeJS.ErrnoException).code ?? "request failed"}`)));
    if (o.body === undefined) up.end();
    else if (Buffer.isBuffer(o.body)) up.end(o.body);
    else feed(o.body, up);
  });
}

/** The whole body, or undefined when it is over `max`. */
async function readBody(stream: Readable, max: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += (chunk as Buffer).length;
    if (size > max) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** A host's message for the sandbox: short, and no URL keeps its query string (where a signature would be). */
const scrub = (message: string) => message.replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, "$1").slice(0, 500);

function json(res: ServerResponse, code: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(code, { "content-type": LFS_MEDIA, "content-length": Buffer.byteLength(text) });
  res.end(text);
}

/** git-lfs prints the `message` of an error response, so the agent sees why. */
export function lfsDeny(res: ServerResponse, code: number, message: string) {
  if (res.headersSent) return void res.destroy();
  json(res, code, { message });
}
