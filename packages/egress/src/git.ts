import { AsyncResource } from "node:async_hooks";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { checkPushPaths, MAX_CHECKED_PUSH } from "./git-paths";
import { handleLfs, LfsActions, lfsDeny, parseLfsPath } from "./lfs";
import type { LocalHandler } from "./proxy";
import { endWhenIdle, feed, IDLE_MS } from "./relay";

/**
 * The host sandboxes use as their git remote: `http://git.gustwork.internal/owner/name.git`.
 * It does not exist on any network. The egress proxy hands its requests to the
 * git gateway, so the sandbox needs only its proxy lease, never a git token.
 */
export const GIT_HOST = "git.gustwork.internal";

/**
 * The prefix of runs from before branch patterns, and of any grant that names none
 * (`RUN_BRANCH_PREFIX` in @gustwork/core). A run created since stores its own
 * prefix, from its workspace's branch pattern (branch-pattern.ts in @gustwork/core).
 */
export const DEFAULT_PUSH_PREFIX = "gustwork/";

/** Same shape as `GitRemote` in @gustwork/core: the upstream URL plus the credential headers. */
export interface UpstreamRemote {
  url: string;
  headers: Record<string, string>;
}

export interface GitGrant {
  /** "owner/name" (on GitLab, the project's full path; on Bitbucket Data Center, "PROJECT/repo" or "~user/repo"): the only repository the run may reach. */
  repo: string;
  /**
   * The run's work branch. Pushes may update `refs/heads/<branch>` and
   * `refs/heads/<branch>/*` (stacked PRs), nothing else. It must start with
   * `pushPrefix`. Without it the run may only fetch.
   */
  pushBranch?: string;
  /** The run's branch prefix, as stored on the run. Default `gustwork/`. */
  pushPrefix?: string;
  /** Resolves the upstream remote. Called for every request, so an expired token is re-minted. */
  remote: () => Promise<UpstreamRemote>;
  /**
   * Repositories the run may also fetch, never push: the workspace's list of submodule
   * repositories (gustwork#208). Each resolves its own remote, so a token is scoped to it.
   */
  readOnly?: readonly { repo: string; remote: () => Promise<UpstreamRemote> }[];
  /**
   * A fork of `repo` the run pushes to instead (gustwork#213, "push to fork"). With it, `repo` is
   * fetch-only and this is the one repository the run may push to: a grant never holds two.
   */
  pushTo?: { repo: string; remote: () => Promise<UpstreamRemote> };
  /**
   * Path scopes (gustwork#221): the run may push only commits that change files under these
   * (`services/payments/**`), checked by `checkPushPaths` (./git-paths.ts). Empty: any file.
   */
  pathScopes?: readonly string[];
  /**
   * With `pathScopes`: the run's base branch on the repository (`remote`, also when it pushes to a
   * fork). What a pushed branch changes is its tip against its merge base with this branch, as in
   * its pull request. Without it a push of a run with path scopes is refused.
   */
  pathBase?: string;
}

/**
 * A grant is a set of repositories with at most one the run may push to: `pushTo` when there is
 * one, else `repo`. Every other repository in it (`readOnly`: submodule repositories, and the
 * other repositories of a change that spans several) is fetch-only, and anything not in it is refused.
 */

/** The repository of `grant` that `repo` names, and whether the run may write to it. */
export function grantedRepo(grant: GitGrant, repo: string): { repo: string; remote: () => Promise<UpstreamRemote>; writable: boolean } | undefined {
  const wanted = repo.toLowerCase();
  if (grant.pushTo && wanted === grant.pushTo.repo.toLowerCase()) return { repo: grant.pushTo.repo, remote: grant.pushTo.remote, writable: true };
  if (wanted === grant.repo.toLowerCase()) return { repo: grant.repo, remote: grant.remote, writable: !grant.pushTo };
  const extra = grant.readOnly?.find((r) => r.repo.toLowerCase() === wanted);
  return extra && { repo: extra.repo, remote: extra.remote, writable: false };
}

/** The sandbox's remote for `repo`. */
export function gitOriginUrl(repo: string): string {
  return `http://${GIT_HOST}/${repo}.git`;
}

// Request headers worth passing upstream. Everything else (including any credential the sandbox sends) is dropped.
const FORWARD = ["accept", "accept-language", "content-type", "content-length", "content-encoding", "git-protocol", "user-agent"];
// Response headers we drop: hop-by-hop, and cookies.
const DROP = new Set(["connection", "keep-alive", "transfer-encoding", "set-cookie", "proxy-authenticate", "upgrade"]);
const MAX_COMMANDS = 1 << 20;

type Service = "git-upload-pack" | "git-receive-pack";

/**
 * Git smart-HTTP gateway for sandboxes. Each run gets a grant tied to its
 * egress lease: one repository, fetch always, push only to the run's own
 * branches (in the workspace's fork instead, when it pushes to one), plus, fetch only,
 * the submodule repositories its workspace lists and the other repositories of its change.
 * The gateway adds the git host credential on the way out, so no token ever
 * enters a sandbox. Git LFS goes the same way (./lfs.ts).
 */
export class GitGateway {
  private grants = new Map<string, GitGrant>();
  private lfs = new LfsActions();

  /**
   * `publicOnly` (hosted): LFS storage is reached over https at public addresses only.
   * `idleMs`: how long the other side may be silent before the transfer is broken off.
   */
  constructor(private opts: { request?: typeof httpRequest; publicOnly?: boolean; idleMs?: number } = {}) {}

  /**
   * Grants the holder of lease `token` access to `grant.repo`. Returns a function that revokes it.
   * Its remotes are resolved for requests of the sandbox, but in the context the grant was made in:
   * whose credentials those are depends on the run's organization (gustwork#455).
   */
  grant(token: string, grant: GitGrant): () => void {
    if (grant.pushBranch !== undefined && !isPushableBranch(grant.pushBranch, grant.pushPrefix)) {
      throw new Error(`runs may only push branches under ${grant.pushPrefix || DEFAULT_PUSH_PREFIX}, not "${grant.pushBranch}"`);
    }
    const inContext = <R extends { remote: GitGrant["remote"] }>(r: R): R => ({ ...r, remote: AsyncResource.bind(r.remote) });
    const own: GitGrant = { ...inContext(grant), readOnly: grant.readOnly?.map(inContext), pushTo: grant.pushTo && inContext(grant.pushTo) };
    this.grants.set(token, own);
    return () => {
      if (this.grants.get(token) !== own) return;
      this.grants.delete(token);
      this.lfs.drop(token);
    };
  }

  /** Plug into `new EgressProxy({ local: { [GIT_HOST]: gateway.handler } })`. */
  readonly handler: LocalHandler = (req, res, { token, url }) => {
    this.handle(req, res, token, url).catch((err: unknown) => {
      if (res.headersSent) res.destroy();
      else (parseLfsPath(url) ? lfsDeny : deny)(res, 502, `git gateway: ${err instanceof Error ? err.message : String(err)}`);
    });
  };

  private async handle(req: IncomingMessage, res: ServerResponse, token: string, url: URL) {
    const grant = this.grants.get(token);
    const lfs = parseLfsPath(url);
    const refuse = lfs ? lfsDeny : deny;
    if (!grant) return refuse(res, 403, "this run has no git access");
    const route = lfs ? undefined : parseGitPath(url);
    const asked = lfs?.repo ?? route?.repo;
    if (asked === undefined) return deny(res, 404, "not a git smart-HTTP or Git LFS path");
    const target = grantedRepo(grant, asked);
    const idleMs = this.opts.idleMs ?? IDLE_MS;
    if (!target) {
      // With a list, say what is missing from it: this is what someone reads when a submodule stays empty.
      const fork = grant.pushTo ? `, its fork ${grant.pushTo.repo}` : "";
      const others = grant.readOnly?.length ? ` and, to fetch only, ${grant.readOnly.map((r) => r.repo).join(", ")}` : "";
      return refuse(res, 403, `this run may only reach ${grant.repo}${fork}${others}. To let it fetch ${asked}, add it to the workspace's submodule repositories`);
    }
    if (lfs) {
      return handleLfs(req, res, lfs, {
        token,
        repo: target.repo,
        push: target.writable && grant.pushBranch !== undefined,
        remote: target.remote,
        actions: this.lfs,
        origin: gitOriginUrl(target.repo),
        request: this.opts.request,
        publicOnly: this.opts.publicOnly,
        idleMs,
      });
    }
    if (!route) return;

    const expect = route.suffix === "/info/refs" ? "GET" : "POST";
    if (req.method !== expect) return deny(res, 405, `use ${expect}`);
    if (route.service === "git-receive-pack" && !target.writable) {
      return deny(res, 403, `this run may only fetch ${target.repo}, not push to it${grant.pushTo ? `: its branches go to the fork ${grant.pushTo.repo}` : ""}`);
    }
    if (route.service === "git-receive-pack" && !grant.pushBranch) return deny(res, 403, "this run may not push");

    let body: Readable | undefined;
    let remote: UpstreamRemote | undefined;
    let headers = pick(req.headers);
    if (expect === "POST") {
      body = req;
      if (route.service === "git-receive-pack") {
        if (/gzip/i.test(String(req.headers["content-encoding"] ?? ""))) {
          body = feed(req, createGunzip());
          delete headers["content-encoding"];
          delete headers["content-length"];
        }
        const checked = await checkPush(body, grant.pushBranch!);
        if ("error" in checked) return deny(res, 403, checked.error);
        body = checked.body;
        if (grant.pathScopes?.length) {
          // Held whole, checked, then sent on: a refused push never reaches the code host.
          const held = await holdPush(body);
          if ("error" in held) return deny(res, 413, held.error);
          try {
            if (!grant.pathBase) {
              await held.release();
              return rejectPush(res, checked, `this run may change only some paths: Gustwork doesn't know its base branch, so it can't check this push`);
            }
            const packStart = checked.pushOptions ? await afterPushOptions(held.file, checked.headLength) : checked.headLength;
            const refused = await checkPushPaths(held.file, packStart, checked.commands, { scopes: grant.pathScopes, remote: target.remote, branch: grant.pushBranch!, base: { branch: grant.pathBase, remote: grant.remote } });
            if (refused) {
              await held.release();
              return rejectPush(res, checked, refused);
            }
            remote = await target.remote();
          } catch (err) {
            await held.release();
            throw err;
          }
          body = createReadStream(held.file);
          body.on("close", () => void held.release());
          headers["content-length"] = String(held.size);
          delete headers["content-encoding"];
        }
      }
    }

    remote ??= await target.remote();
    // The sandbox hung up while its push was being checked: the run was stopped, so the push must not go on.
    if (res.destroyed) return void body?.destroy();
    const { host } = new URL(remote.url);
    const upstream = new URL(`${remote.url.replace(/\/+$/, "")}${route.suffix}${url.search}`);
    headers = { ...headers, ...remote.headers };
    const send = this.opts.request ?? (upstream.protocol === "https:" ? (httpsRequest as unknown as typeof httpRequest) : httpRequest);
    const up = send(upstream, { method: expect, headers, timeout: idleMs }, (upRes) => {
      // The credential is ours, not the sandbox's: never make git prompt for one.
      if (upRes.statusCode === 401 || upRes.statusCode === 407) {
        upRes.resume();
        return deny(res, 502, `git gateway: ${host} rejected Gustwork's credential for ${target.repo} (${upRes.statusCode})`);
      }
      const out = Object.fromEntries(Object.entries(upRes.headers).filter(([k]) => !DROP.has(k)));
      res.writeHead(upRes.statusCode ?? 502, out);
      feed(upRes, res);
    });
    endWhenIdle(up, host, idleMs);
    up.on("error", (err) => (res.headersSent ? res.destroy() : deny(res, 502, `git gateway: ${err.message}`)));
    res.on("close", () => up.destroy());
    if (!body) return void up.end();
    // `req` itself stays open: git still has to hear what went wrong.
    if (body !== req) up.on("close", () => body.destroy());
    feed(body, up);
  }
}

/**
 * Whether a run whose branch prefix is `prefix` may be granted pushes to `branch`.
 * The prefix must be fixed text a pattern can give (no wildcards, no `..`, not
 * `refs/`), and the branch must be longer than it: a prefix alone never names a branch.
 */
export function isPushableBranch(branch: string, prefix: string = DEFAULT_PUSH_PREFIX): boolean {
  if (!isPushPrefix(prefix)) return false;
  return branch.startsWith(prefix) && branch.length > prefix.length && /^[A-Za-z0-9._/-]+$/.test(branch) && !branch.split("/").some((part) => part === "" || part.startsWith(".")) && !branch.includes("..");
}

/** Fixed text that may start run branches: see `checkBranchPattern` in @gustwork/core for the rules people see. */
export function isPushPrefix(prefix: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,99}$/.test(prefix) && !prefix.includes("..") && !prefix.includes("//") && !/^refs\//i.test(prefix);
}

/**
 * `/owner/name(.git)/info/refs?service=…`, `/owner/name(.git)/git-upload-pack`, `/owner/name(.git)/git-receive-pack`.
 * A GitLab project in subgroups has a longer path: `/group/subgroup/name(.git)/…`.
 * A Bitbucket Data Center personal repository's owner starts with "~": `/~jo/name(.git)/…`.
 */
export function parseGitPath(url: URL): { repo: string; suffix: string; service: Service } | undefined {
  const m = /^\/((?:~?[A-Za-z0-9_.@-]+\/)(?:[A-Za-z0-9_.-]+\/){0,19}[A-Za-z0-9_.-]+?)(?:\.git)?(\/info\/refs|\/git-upload-pack|\/git-receive-pack)$/.exec(url.pathname);
  if (!m) return undefined;
  const repo = m[1]!;
  // Never a path that climbs: the grant names one repository, and the upstream address is built from it.
  if (repo.split("/").some((part) => /^\.+$/.test(part))) return undefined;
  const suffix = m[2]!;
  const service = suffix === "/info/refs" ? url.searchParams.get("service") : suffix.slice(1);
  if (service !== "git-upload-pack" && service !== "git-receive-pack") return undefined;
  return { repo, suffix, service };
}

/** The refs a push may update. */
export function refAllowed(ref: string, branch: string): boolean {
  return ref === `refs/heads/${branch}` || ref.startsWith(`refs/heads/${branch}/`);
}

/**
 * Reads the command list at the start of a receive-pack request (pkt-lines up
 * to the first flush) and checks every ref it updates. Resolves with a stream
 * that replays what was read followed by the rest of the body.
 */
export async function checkPush(body: Readable, branch: string): Promise<PushCommands | { error: string }> {
  const chunks: Buffer[] = [];
  let buf = Buffer.alloc(0);
  let pos = 0;
  const refs: string[] = [];
  const commands: PushCommands["commands"] = [];
  let pushOptions = false;
  let capabilities: string[] = [];
  const done = () => ({ body: replay(chunks, iter), refs, commands, headLength: pos, pushOptions, capabilities });
  const iter = body[Symbol.asyncIterator]();

  for (;;) {
    while (buf.length - pos < 4) {
      const next = await iter.next();
      if (next.done) {
        // An empty body or a bare flush: git's auth probe. Nothing to check.
        if (buf.length - pos === 0) return done();
        return { error: "truncated push request" };
      }
      chunks.push(next.value as Buffer);
      buf = Buffer.concat([buf, next.value as Buffer]);
      if (buf.length > MAX_COMMANDS) return { error: "push command list too long" };
    }
    const len = parseInt(buf.subarray(pos, pos + 4).toString("latin1"), 16);
    if (Number.isNaN(len)) return { error: "malformed push request" };
    if (len === 0) {
      pos += 4;
      return done(); // flush: end of commands
    }
    if (len < 4) return { error: "malformed push request" };
    while (buf.length - pos < len) {
      const next = await iter.next();
      if (next.done) return { error: "truncated push request" };
      chunks.push(next.value as Buffer);
      buf = Buffer.concat([buf, next.value as Buffer]);
      if (buf.length > MAX_COMMANDS) return { error: "push command list too long" };
    }
    const [first, caps] = buf.subarray(pos + 4, pos + len).toString("utf8").split("\0");
    const line = first!.replace(/\n$/, "");
    if (caps !== undefined && commands.length === 0 && refs.length === 0) capabilities = caps.trim().split(/\s+/);
    if (caps && /(^|\s)push-options(\s|$)/.test(caps)) pushOptions = true;
    pos += len;
    if (/^shallow [0-9a-f]{40,64}$/.test(line)) continue;
    const cmd = /^[0-9a-f]{40,64} [0-9a-f]{40,64} (\S+)$/.exec(line);
    if (!cmd) return { error: "unsupported push request (signed pushes are not supported)" };
    const ref = cmd[1]!;
    if (!refAllowed(ref, branch)) return { error: `this run may only push to ${branch} and ${branch}/*, not ${ref}` };
    refs.push(ref);
    const [oldOid, newOid] = line.split(" ");
    commands.push({ oldOid: oldOid!, newOid: newOid!, ref });
  }
}

export interface PushCommands {
  /** The whole request body again, as it came in. */
  body: Readable;
  refs: string[];
  commands: { oldOid: string; newOid: string; ref: string }[];
  /** Bytes of the body up to and including the flush after the commands. */
  headLength: number;
  /** The client sends push options after the commands, before the pack. */
  pushOptions: boolean;
  /** The capabilities the client asked for, on its first command. */
  capabilities: string[];
}

const pkt = (data: Buffer | string) => {
  const b = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, "0"), "latin1"), b]);
};

/**
 * Refuses a push the way a git server does, so git shows the reason: "remote: <message>" and
 * "! [remote rejected] HEAD -> <branch> (<reason>)". A 403 would only say "HTTP 403". A client
 * that asked for no status report gets the 403.
 */
export function rejectPush(res: ServerResponse, push: Pick<PushCommands, "commands" | "capabilities">, message: string) {
  const caps = new Set(push.capabilities);
  if (!caps.has("report-status") && !caps.has("report-status-v2")) return deny(res, 403, message);
  const reason = message.split(":").slice(1).join(":").trim().split(". ")[0]!.replace(/[\r\n]+/g, " ").slice(0, 200) || "refused by Gustwork";
  const status = Buffer.concat([pkt("unpack ok\n"), ...push.commands.map((c) => pkt(`ng ${c.ref} ${reason}\n`)), Buffer.from("0000", "latin1")]);
  const band = caps.has("side-band-64k") ? 65515 : caps.has("side-band") ? 995 : 0;
  let body: Buffer;
  if (band) {
    const chunks: Buffer[] = [pkt(Buffer.concat([Buffer.from([2]), Buffer.from(`${message}\n`, "utf8")]))];
    for (let i = 0; i < status.length; i += band) chunks.push(pkt(Buffer.concat([Buffer.from([1]), status.subarray(i, i + band)])));
    body = Buffer.concat([...chunks, Buffer.from("0000", "latin1")]);
  } else body = status;
  res.writeHead(200, { "content-type": "application/x-git-receive-pack-result", "content-length": body.length, "cache-control": "no-cache" });
  res.end(body);
}

/** Writes a push body to a temporary file, so it can be checked before it is sent on. */
async function holdPush(body: Readable): Promise<{ file: string; size: number; release: () => Promise<void> } | { error: string }> {
  const dir = await mkdtemp(join(tmpdir(), "gustwork-push-"));
  const file = join(dir, "body");
  const release = () => rm(dir, { recursive: true, force: true });
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      cb(size > MAX_CHECKED_PUSH ? new Error("too large") : null, chunk);
    },
  });
  try {
    await pipeline(body, limit, createWriteStream(file));
  } catch (err) {
    await release();
    if (size > MAX_CHECKED_PUSH) return { error: `this push is over ${MAX_CHECKED_PUSH / 1024 ** 3} GiB, more than Gustwork checks for a run limited to paths` };
    throw err;
  }
  return { file, size, release };
}

/** Where the pack starts when push options follow the commands: after their own flush. */
async function afterPushOptions(file: string, from: number): Promise<number> {
  const head = await readHead(file, from, 1 << 20);
  let pos = 0;
  while (pos + 4 <= head.length) {
    const len = parseInt(head.subarray(pos, pos + 4).toString("latin1"), 16);
    if (Number.isNaN(len) || (len > 0 && len < 4)) throw new Error("malformed push options");
    if (len === 0) return from + pos + 4;
    pos += len;
  }
  throw new Error("push options too long");
}

async function readHead(file: string, from: number, max: number): Promise<Buffer> {
  const out: Buffer[] = [];
  for await (const c of createReadStream(file, { start: from, end: from + max - 1 })) out.push(c as Buffer);
  return Buffer.concat(out);
}

async function* rest(chunks: Buffer[], iter: AsyncIterator<unknown>) {
  for (const c of chunks) yield c;
  for (;;) {
    const next = await iter.next();
    if (next.done) return;
    yield next.value as Buffer;
  }
}

function replay(chunks: Buffer[], iter: AsyncIterator<unknown>): Readable {
  return Readable.from(rest(chunks, iter), { objectMode: false });
}

function pick(h: IncomingMessage["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of FORWARD) {
    const v = h[k];
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function deny(res: ServerResponse, code: number, message: string) {
  // Git prints the body of an error response, so the agent sees why.
  res.writeHead(code, { "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(message) + 1, connection: "close" });
  res.end(`${message}\n`);
}
