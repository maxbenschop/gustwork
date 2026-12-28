import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { WHOLE_OUTPUT_BYTES } from "@gustwork/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pushedChanges } from "../src/git-paths";
import { checkPush, GIT_HOST, GitGateway, gitOriginUrl, isPushableBranch, parseGitPath } from "../src/git";
import { EgressProxy, type Lease } from "../src/proxy";

const pkt = (s: string) => `${(s.length + 4).toString(16).padStart(4, "0")}${s}`;
const A = "a".repeat(40);
const B = "b".repeat(40);
const cmd = (ref: string) => pkt(`${A} ${B} ${ref}\0report-status side-band-64k\n`);
const streamOf = (...parts: (string | Buffer)[]) => Readable.from(parts.map((p) => Buffer.from(p)));
const drain = async (r: Readable) => {
  const out: Buffer[] = [];
  for await (const c of r) out.push(c as Buffer);
  return Buffer.concat(out).toString("latin1");
};

describe("parseGitPath", () => {
  const u = (s: string) => new URL(`http://${GIT_HOST}${s}`);
  it("recognises the smart-HTTP endpoints", () => {
    expect(parseGitPath(u("/acme/api.git/info/refs?service=git-upload-pack"))).toEqual({ repo: "acme/api", suffix: "/info/refs", service: "git-upload-pack" });
    expect(parseGitPath(u("/acme/api/git-receive-pack"))).toEqual({ repo: "acme/api", suffix: "/git-receive-pack", service: "git-receive-pack" });
  });
  it("rejects everything else", () => {
    expect(parseGitPath(u("/acme/api.git/info/refs"))).toBeUndefined();
    expect(parseGitPath(u("/acme/api.git/objects/info/packs"))).toBeUndefined();
    expect(parseGitPath(u("/api.git/git-upload-pack"))).toBeUndefined();
  });
  it("takes a GitLab project in subgroups", () => {
    expect(parseGitPath(u("/acme/platform/api.git/git-upload-pack"))).toEqual({ repo: "acme/platform/api", suffix: "/git-upload-pack", service: "git-upload-pack" });
    expect(parseGitPath(u("/acme/platform/payments/api/info/refs?service=git-receive-pack"))?.repo).toBe("acme/platform/payments/api");
  });
  it("takes a Bitbucket Data Center personal repository, and '~' only at the start", () => {
    expect(parseGitPath(u("/~jo.smith/scratch.git/git-upload-pack"))?.repo).toBe("~jo.smith/scratch");
    expect(parseGitPath(u("/PAY/~api.git/git-upload-pack"))).toBeUndefined();
    expect(parseGitPath(u("/~/api.git/git-upload-pack"))).toBeUndefined();
  });
  it("never takes a path that climbs", () => {
    expect(parseGitPath(u("/acme/%2e%2e/api.git/git-upload-pack"))).toBeUndefined();
    expect(parseGitPath(new URL(`http://${GIT_HOST}/acme/.../api.git/git-upload-pack`))).toBeUndefined();
  });
});

describe("isPushableBranch", () => {
  it("allows only gustwork/ branches", () => {
    expect(isPushableBranch("gustwork/fix-1a2b3c")).toBe(true);
    expect(isPushableBranch("gustwork/")).toBe(false);
    expect(isPushableBranch("main")).toBe(false);
    expect(isPushableBranch("refs/pull/4/head")).toBe(false);
  });

  it("allows a run's own custom prefix and nothing outside it", () => {
    expect(isPushableBranch("bot/ENG-12-fix-login-3fa9c1", "bot/")).toBe(true);
    expect(isPushableBranch("feature/team-a-fix-3fa9c1", "feature/team-a-")).toBe(true);
    expect(isPushableBranch("gustwork/fix-1a2b3c", "bot/")).toBe(false);
    expect(isPushableBranch("bot/", "bot/")).toBe(false);
    expect(isPushableBranch("main", "bot/")).toBe(false);
    expect(isPushableBranch("bot/../main", "bot/")).toBe(false);
    expect(isPushableBranch("bot//x", "bot/")).toBe(false);
    expect(isPushableBranch("bot/.hidden", "bot/")).toBe(false);
    expect(isPushableBranch("bot/*", "bot/")).toBe(false);
  });

  it("refuses prefixes no checked pattern can give", () => {
    for (const prefix of ["", "/", "refs/heads/", "*", "bot/*/", "../", "a..b/", "-x/", "bot//", "bot x/"]) {
      expect(isPushableBranch(`${prefix}fix-1a2b3c`, prefix)).toBe(false);
    }
  });
});

describe("GitGateway.grant", () => {
  const remote = async () => ({ url: "http://upstream.invalid/acme/api.git", headers: {} });
  it("checks the branch against the run's own prefix", () => {
    const g = new GitGateway();
    expect(() => g.grant("t1", { repo: "acme/api", pushBranch: "bot/fix-1", pushPrefix: "bot/", remote })).not.toThrow();
    expect(() => g.grant("t2", { repo: "acme/api", pushBranch: "bot/fix-1", remote })).toThrow(/under gustwork\//);
    expect(() => g.grant("t3", { repo: "acme/api", pushBranch: "main", pushPrefix: "bot/", remote })).toThrow(/under bot\//);
    expect(() => g.grant("t4", { repo: "acme/api", pushBranch: "release/1", pushPrefix: "", remote })).toThrow();
  });
});

describe("checkPush", () => {
  it("passes the run's branch and its stacked branches, replaying the body unchanged", async () => {
    const body = `${pkt(`shallow ${A}`)}${cmd("refs/heads/gustwork/x")}${pkt(`${A} ${B} refs/heads/gustwork/x/pr-2`)}0000PACKDATA`;
    const r = await checkPush(streamOf(body.slice(0, 7), body.slice(7, 60), body.slice(60)), "gustwork/x");
    if ("error" in r) throw new Error(r.error);
    expect(r.refs).toEqual(["refs/heads/gustwork/x", "refs/heads/gustwork/x/pr-2"]);
    expect(await drain(r.body)).toBe(body);
  });

  it("refuses other branches, tags and look-alike prefixes", async () => {
    for (const ref of ["refs/heads/main", "refs/tags/v1", "refs/heads/gustwork/x-other", "refs/heads/gustwork/y"]) {
      const r = await checkPush(streamOf(`${cmd(ref)}0000PACK`), "gustwork/x");
      expect(r).toMatchObject({ error: expect.stringContaining(ref) });
    }
    // One bad ref among good ones fails the whole push.
    const mixed = await checkPush(streamOf(`${cmd("refs/heads/gustwork/x")}${pkt(`${A} ${B} refs/heads/main`)}0000`), "gustwork/x");
    expect(mixed).toHaveProperty("error");
  });

  it("lets git's empty auth probe through and refuses malformed or signed pushes", async () => {
    expect(await checkPush(streamOf("0000"), "gustwork/x")).toHaveProperty("body");
    expect(await checkPush(streamOf(""), "gustwork/x")).toHaveProperty("body");
    expect(await checkPush(streamOf("zzzz"), "gustwork/x")).toHaveProperty("error");
    expect(await checkPush(streamOf(cmd("refs/heads/gustwork/x").slice(0, 20)), "gustwork/x")).toHaveProperty("error");
    expect(await checkPush(streamOf(`${pkt("push-cert\0report-status")}0000`), "gustwork/x")).toHaveProperty("error");
  });
});

/**
 * End to end with real git: the client goes through the egress proxy to
 * git.gustwork.internal, the gateway forwards to `git http-backend` (standing in
 * for GitHub), which only accepts requests carrying the gateway's credential.
 */
describe("GitGateway through the egress proxy", () => {
  const CREDENTIAL = `Basic ${Buffer.from("x-access-token:ghs_secret").toString("base64")}`;
  let dir: string;
  let upstream: Server;
  let upstreamPort: number;
  let proxy: EgressProxy;
  let proxyPort: number;
  let gateway: GitGateway;
  let lease: Lease;
  let revoke: () => void;
  let seen: IncomingHttpHeaders[];
  let mints: number;

  // Async: the proxy and the fake upstream run in this process, so git must not block its event loop.
  const git = (args: string[], cwd = dir) =>
    new Promise<string>((resolve, reject) =>
      execFile("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) =>
        err ? reject(Object.assign(err, { stderr })) : resolve(stdout),
      ),
    );
  const gitFails = async (args: string[], cwd: string) => {
    try {
      await git(args, cwd);
    } catch (e) {
      return String((e as { stderr?: string }).stderr ?? e);
    }
    throw new Error(`git ${args.join(" ")} succeeded`);
  };
  const proxyUrl = () => lease.url("127.0.0.1", proxyPort);
  const cloneInto = async (name: string) => {
    await git(["clone", "-q", "-c", `http.proxy=${proxyUrl()}`, "-c", "http.proxyAuthMethod=basic", gitOriginUrl("acme/api"), name]);
    const repo = join(dir, name);
    await git(["config", "user.name", "t"], repo);
    await git(["config", "user.email", "t@t"], repo);
    return repo;
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "gustwork-git-"));
    await git(["init", "-q", "--bare", "-b", "main", "upstream/acme/api.git"]);
    await git(["config", "http.receivepack", "true"], join(dir, "upstream/acme/api.git"));
    const seed = join(dir, "seed");
    await git(["init", "-q", "-b", "main", seed]);
    await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], seed);
    await git(["push", "-q", join(dir, "upstream/acme/api.git"), "main"], seed);

    upstream = createServer((req, res) => {
      seen.push(req.headers);
      if (req.headers.authorization !== CREDENTIAL) return void res.writeHead(401, { "www-authenticate": 'Basic realm="x"' }).end();
      const url = new URL(req.url!, "http://x");
      const cgi = spawn("git", ["http-backend"], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: join(dir, "upstream"),
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method!,
          CONTENT_TYPE: req.headers["content-type"] ?? "",
          REMOTE_USER: "x-access-token",
          ...(req.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] } : {}),
          ...(req.headers["git-protocol"] ? { GIT_PROTOCOL: String(req.headers["git-protocol"]) } : {}),
        },
      });
      req.pipe(cgi.stdin);
      const out: Buffer[] = [];
      cgi.stdout.on("data", (d: Buffer) => out.push(d));
      cgi.on("close", () => {
        const all = Buffer.concat(out);
        const end = all.indexOf("\r\n\r\n");
        const head = all.subarray(0, end).toString().split("\r\n");
        const headers: Record<string, string> = {};
        let status = 200;
        for (const h of head) {
          const [k, ...v] = h.split(": ");
          if (k!.toLowerCase() === "status") status = parseInt(v.join(": "));
          else headers[k!] = v.join(": ");
        }
        res.writeHead(status, headers).end(all.subarray(end + 4));
      });
    });
    upstreamPort = await new Promise<number>((r) => upstream.listen(0, "127.0.0.1", () => r((upstream.address() as AddressInfo).port)));

    gateway = new GitGateway();
    proxy = new EgressProxy({ local: { [GIT_HOST]: gateway.handler } });
    proxyPort = (await proxy.listen(0, "127.0.0.1")).port;
  });

  afterAll(async () => {
    await proxy.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    revoke?.();
    lease?.release();
    seen = [];
    mints = 0;
    lease = proxy.lease({ allow: [] });
    revoke = gateway.grant(lease.token, {
      repo: "acme/api",
      pushBranch: "gustwork/feature-1",
      remote: async () => {
        mints++;
        return { url: `http://127.0.0.1:${upstreamPort}/acme/api.git`, headers: { authorization: CREDENTIAL } };
      },
    });
  });

  it("clones, and the clone holds no git host credential", async () => {
    const repo = await cloneInto("clone-a");
    expect((await git(["log", "--format=%s"], repo)).trim()).toBe("init");
    const config = readFileSync(join(repo, ".git/config"), "utf8");
    expect(config).not.toContain("ghs_secret");
    expect(config).not.toContain(Buffer.from("x-access-token:ghs_secret").toString("base64"));
    expect(config).toContain(`url = http://${GIT_HOST}/acme/api.git`);
    // Every upstream request carried the gateway's credential, fetched afresh each time.
    expect(seen.every((h) => h.authorization === CREDENTIAL)).toBe(true);
    expect(mints).toBe(seen.length);
  });

  it("pushes the run's branch and its stacked branches, and refuses anything else", async () => {
    const repo = await cloneInto("clone-b");
    await git(["commit", "-q", "--allow-empty", "-m", "work"], repo);
    // A run pushes either its branch or its stacked branches under it (git can't hold both).
    await git(["push", "-q", "origin", "HEAD:refs/heads/gustwork/feature-1/pr-1"], repo);
    await git(["push", "-q", "origin", "HEAD:refs/heads/gustwork/feature-1/pr-2"], repo);
    expect((await git(["ls-remote", "--heads", "origin"], repo))).toContain("refs/heads/gustwork/feature-1/pr-2");

    expect(await gitFails(["push", "-q", "origin", "HEAD:main"], repo)).toMatch(/403|may only push/);
    expect(await gitFails(["push", "-q", "origin", "HEAD:refs/heads/gustwork/other"], repo)).toMatch(/403|may only push/);
    expect(await gitFails(["push", "-q", "origin", "HEAD:refs/tags/v1"], repo)).toMatch(/403|may only push/);
    const refs = await git(["ls-remote", "origin"], repo);
    expect(refs).not.toMatch(/gustwork\/other|refs\/tags\/v1/);
    const upstreamMain = (await git(["rev-parse", "main"], join(dir, "upstream/acme/api.git"))).trim();
    expect(upstreamMain).not.toBe((await git(["rev-parse", "HEAD"], repo)).trim());
  });

  it("pushes under a custom prefix only to the run's own branch", async () => {
    revoke();
    revoke = gateway.grant(lease.token, {
      repo: "acme/api",
      pushBranch: "bot/ENG-12-fix-login-3fa9c1",
      pushPrefix: "bot/",
      remote: async () => ({ url: `http://127.0.0.1:${upstreamPort}/acme/api.git`, headers: { authorization: CREDENTIAL } }),
    });
    const repo = await cloneInto("clone-custom");
    await git(["commit", "-q", "--allow-empty", "-m", "work"], repo);
    await git(["push", "-q", "origin", "HEAD:refs/heads/bot/ENG-12-fix-login-3fa9c1/pr-1"], repo);
    expect(await git(["ls-remote", "--heads", "origin"], repo)).toContain("refs/heads/bot/ENG-12-fix-login-3fa9c1/pr-1");

    // Another branch under the same prefix, the old prefix, and the base branch are all refused.
    for (const ref of ["refs/heads/bot/ENG-13-other-aaaaaa", "refs/heads/gustwork/feature-1", "refs/heads/main"]) {
      expect(await gitFails(["push", "-q", "origin", `HEAD:${ref}`], repo)).toMatch(/403|may only push/);
    }
    expect(await git(["ls-remote", "origin"], repo)).not.toContain("ENG-13");
  });

  it("checks gzip-compressed push bodies too", async () => {
    const body = gzipSync(Buffer.from(`${cmd("refs/heads/main")}0000`));
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: proxyPort,
          method: "POST",
          path: `${gitOriginUrl("acme/api")}/git-receive-pack`,
          headers: {
            "proxy-authorization": `Basic ${Buffer.from(`gustwork:${lease.token}`).toString("base64")}`,
            "content-type": "application/x-git-receive-pack-request",
            "content-encoding": "gzip",
          },
        },
        (r) => (r.resume(), resolve(r.statusCode ?? 0)),
      );
      req.on("error", reject);
      req.end(body);
    });
    expect(status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it("reports a credential GitHub rejects instead of making git prompt for one", async () => {
    revoke();
    revoke = gateway.grant(lease.token, { repo: "acme/api", remote: async () => ({ url: `http://127.0.0.1:${upstreamPort}/acme/api.git`, headers: { authorization: "Basic expired" } }) });
    const out = await gitFails(["-c", `http.proxy=${proxyUrl()}`, "ls-remote", gitOriginUrl("acme/api")], dir);
    expect(out).toContain("rejected Gustwork's credential");
    expect(out).not.toMatch(/Username/);
  });

  it("refuses other repositories, runs without push rights, and revoked or missing leases", async () => {
    const repo = await cloneInto("clone-c");
    expect(await gitFails(["ls-remote", `http://${GIT_HOST}/acme/secrets.git`], repo)).toMatch(/403|may only reach/);

    revoke();
    revoke = gateway.grant(lease.token, { repo: "acme/api", remote: async () => ({ url: `http://127.0.0.1:${upstreamPort}/acme/api.git`, headers: { authorization: CREDENTIAL } }) });
    await git(["commit", "-q", "--allow-empty", "-m", "x"], repo);
    expect(await gitFails(["push", "-q", "origin", "HEAD:refs/heads/gustwork/feature-1"], repo)).toMatch(/403|may not push/);

    revoke();
    expect(await gitFails(["fetch", "-q", "origin"], repo)).toMatch(/403|no git access/);
    lease.release();
    expect(await gitFails(["fetch", "-q", "origin"], repo)).toMatch(/407|authentication/i);
  });

  describe("a change across repositories, and a fork (gustwork#213)", () => {
    const remoteOf = (repo: string) => async () => ({ url: `http://127.0.0.1:${upstreamPort}/${repo}.git`, headers: { authorization: CREDENTIAL } });
    const bare = (repo: string) => join(dir, `upstream/${repo}.git`);
    const heads = async (repo: string) => git(["for-each-ref", "--format=%(refname)", "refs/heads"], bare(repo));
    const push = (repo: string, target: string, ref: string) => git(["-c", `http.proxy=${proxyUrl()}`, "push", "-q", gitOriginUrl(target), `HEAD:${ref}`], repo);
    const pushFails = (repo: string, target: string, ref: string) => gitFails(["-c", `http.proxy=${proxyUrl()}`, "push", "-q", gitOriginUrl(target), `HEAD:${ref}`], repo);

    beforeAll(async () => {
      // Two more repositories on the host: another one of the change, and a fork of acme/api.
      for (const repo of ["acme/client", "gustwork-bot/api", "acme/secrets"]) {
        await git(["init", "-q", "--bare", "-b", "main", `upstream/${repo}.git`]);
        await git(["config", "http.receivepack", "true"], bare(repo));
        await git(["push", "-q", bare(repo), "main"], join(dir, "seed"));
      }
    });

    it("lets a run of a change push to its own repository only, and fetch the others", async () => {
      revoke();
      revoke = gateway.grant(lease.token, { repo: "acme/api", pushBranch: "gustwork/change-1", remote: remoteOf("acme/api"), readOnly: [{ repo: "acme/client", remote: remoteOf("acme/client") }] });
      const repo = await cloneInto("change-api");
      await git(["commit", "-q", "--allow-empty", "-m", "work"], repo);
      await push(repo, "acme/api", "refs/heads/gustwork/change-1/pr-1");
      expect(await heads("acme/api")).toContain("refs/heads/gustwork/change-1/pr-1");

      // The other repository of the change: readable, never writable, whatever the branch.
      expect(await git(["-c", `http.proxy=${proxyUrl()}`, "ls-remote", "--heads", gitOriginUrl("acme/client")], repo)).toContain("refs/heads/main");
      for (const ref of ["refs/heads/gustwork/change-1", "refs/heads/gustwork/change-1/pr-1", "refs/heads/main"]) {
        expect(await pushFails(repo, "acme/client", ref)).toMatch(/403|may only fetch/);
      }
      expect((await heads("acme/client")).trim()).toBe("refs/heads/main");

      // A repository outside the change: neither.
      expect(await gitFails(["-c", `http.proxy=${proxyUrl()}`, "ls-remote", gitOriginUrl("acme/secrets")], repo)).toMatch(/403|may only reach/);
      expect(await pushFails(repo, "acme/secrets", "refs/heads/gustwork/change-1")).toMatch(/403|may only reach/);
      expect((await heads("acme/secrets")).trim()).toBe("refs/heads/main");
    });

    it("never lets the next run of the change push to the repository of the one before", async () => {
      // The second leg: the grant is turned around, on a branch of its own.
      revoke();
      revoke = gateway.grant(lease.token, { repo: "acme/client", pushBranch: "gustwork/change-2", remote: remoteOf("acme/client"), readOnly: [{ repo: "acme/api", remote: remoteOf("acme/api") }] });
      const repo = await cloneInto("change-client");
      await git(["commit", "-q", "--allow-empty", "-m", "work"], repo);
      const before = await heads("acme/api");
      for (const ref of ["refs/heads/gustwork/change-2", "refs/heads/gustwork/change-1/pr-1", "refs/heads/main"]) {
        expect(await pushFails(repo, "acme/api", ref)).toMatch(/403|may only fetch/);
      }
      expect(await heads("acme/api")).toBe(before);
      await push(repo, "acme/client", "refs/heads/gustwork/change-2/pr-2");
      expect(await heads("acme/client")).toContain("refs/heads/gustwork/change-2/pr-2");
    });

    it("pushes to the fork and only fetches the repository itself, when the workspace pushes to a fork", async () => {
      revoke();
      revoke = gateway.grant(lease.token, { repo: "acme/api", pushBranch: "gustwork/forked-1", remote: remoteOf("acme/api"), pushTo: { repo: "gustwork-bot/api", remote: remoteOf("gustwork-bot/api") } });
      const repo = await cloneInto("fork-api");
      await git(["commit", "-q", "--allow-empty", "-m", "work"], repo);
      const before = await heads("acme/api");
      expect(await pushFails(repo, "acme/api", "refs/heads/gustwork/forked-1")).toMatch(/403|may only fetch/);
      expect(await heads("acme/api")).toBe(before);

      await push(repo, "gustwork-bot/api", "refs/heads/gustwork/forked-1");
      expect(await heads("gustwork-bot/api")).toContain("refs/heads/gustwork/forked-1");
      // The fork takes the run's branch and nothing else, as the repository itself would.
      expect(await pushFails(repo, "gustwork-bot/api", "refs/heads/main")).toMatch(/403|may only push/);
      expect(await git(["-c", `http.proxy=${proxyUrl()}`, "ls-remote", "--heads", gitOriginUrl("gustwork-bot/api")], repo)).toContain("refs/heads/gustwork/forked-1");
    });
  });

  describe("path scopes of a guest team (gustwork#221)", () => {
    const REPO = "acme/mono";
    const bare = () => join(dir, `upstream/${REPO}.git`);
    const heads = async () => git(["for-each-ref", "--format=%(refname)", "refs/heads"], bare());
    const remote = async () => ({ url: `http://127.0.0.1:${upstreamPort}/${REPO}.git`, headers: { authorization: CREDENTIAL } });
    const write = async (repo: string, path: string, text: string) => {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(join(repo, path, ".."), { recursive: true });
      writeFileSync(join(repo, path), text);
    };
    let n = 0;
    const scoped = async (scopes: string[]) => {
      revoke();
      const branch = `gustwork/scoped-${++n}`;
      revoke = gateway.grant(lease.token, { repo: REPO, pushBranch: branch, remote, pathScopes: scopes, pathBase: "main" });
      const repo = join(dir, `mono-${n}`);
      await git(["clone", "-q", "-c", `http.proxy=${proxyUrl()}`, gitOriginUrl(REPO), repo]);
      await git(["config", "user.name", "t"], repo);
      await git(["config", "user.email", "t@t"], repo);
      return { repo, branch, push: () => git(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], repo), pushFails: () => gitFails(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], repo) };
    };

    beforeAll(async () => {
      await git(["init", "-q", "--bare", "-b", "main", `upstream/${REPO}.git`]);
      await git(["config", "http.receivepack", "true"], bare());
      // As GitHub does: partial clones and fetching a commit by its id.
      await git(["config", "uploadpack.allowFilter", "true"], bare());
      await git(["config", "uploadpack.allowAnySHA1InWant", "true"], bare());
      const seed = join(dir, "mono-seed");
      await git(["init", "-q", "-b", "main", seed]);
      // Big enough files that git sends changes to them as deltas against what the upstream has (a thin pack).
      const lines = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n");
      await write(seed, "services/payments/ledger.ts", lines);
      await write(seed, "services/billing/invoice.ts", lines);
      await write(seed, "README.md", "mono\n");
      await git(["add", "."], seed);
      await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], seed);
      await git(["push", "-q", bare(), "main"], seed);
    });

    it("refuses a push that changes a file outside the paths, naming it, and sends nothing on", async () => {
      const { repo, branch, pushFails } = await scoped(["services/payments/**"]);
      await write(repo, "services/payments/ledger.ts", "changed\n");
      await write(repo, "services/billing/invoice.ts", "changed too\n");
      await git(["commit", "-qam", "both"], repo);
      const err = await pushFails();
      expect(err).toMatch(/may change only services\/payments\/\*\*: commit [0-9a-f]{12} changes services\/billing\/invoice\.ts/);
      expect(await heads()).not.toContain(branch);
    });

    it("lets a push through that changes files inside the paths only, over several commits", async () => {
      const { repo, branch, push } = await scoped(["services/payments/**", "libs/proto"]);
      const before = (await git(["show", "HEAD:services/payments/ledger.ts"], repo)).split("\n");
      before[1500] = "changed in the middle";
      await write(repo, "services/payments/ledger.ts", before.join("\n"));
      await git(["commit", "-qam", "one"], repo);
      await write(repo, "services/payments/new/file.ts", "new\n");
      await write(repo, "libs/proto/a.proto", "syntax\n");
      await git(["add", "."], repo);
      await git(["commit", "-qm", "two"], repo);
      await push();
      expect(await heads()).toContain(`refs/heads/${branch}`);
    });

    it("refuses deleting or renaming a file outside the paths, and a later commit that touches one", async () => {
      const { repo, pushFails } = await scoped(["services/payments/"]);
      await write(repo, "services/payments/ok.ts", "fine\n");
      await git(["add", "."], repo);
      await git(["commit", "-qm", "fine"], repo);
      await git(["rm", "-q", "README.md"], repo);
      await git(["commit", "-qm", "delete"], repo);
      expect(await pushFails()).toMatch(/changes README\.md/);
      await git(["reset", "-q", "--hard", "HEAD~1"], repo);
      await git(["mv", "services/billing/invoice.ts", "services/payments/invoice.ts"], repo);
      await git(["commit", "-qm", "move"], repo);
      expect(await pushFails()).toMatch(/changes services\/billing\/invoice\.ts/);
    });

    it("lets a merge of the base branch through: what others changed there is not the run's change", async () => {
      const { repo, branch, push } = await scoped(["services/payments/**"]);
      await write(repo, "services/payments/ok.ts", "mine\n");
      await git(["add", "."], repo);
      await git(["commit", "-qm", "mine"], repo);
      // Meanwhile someone else changes billing on main.
      const other = join(dir, `mono-other-${n}`);
      await git(["clone", "-q", bare(), other]);
      await write(other, "services/billing/invoice.ts", "billing team's change\n");
      await git(["-c", "user.name=o", "-c", "user.email=o@o", "commit", "-qam", "billing"], other);
      await git(["push", "-q", "origin", "main"], other);
      await git(["fetch", "-q", "origin"], repo);
      await git(["merge", "-q", "--no-edit", "origin/main"], repo);
      await push();
      expect(await heads()).toContain(`refs/heads/${branch}`);
    });

    /** Someone else commits to main upstream, not through the gateway. */
    const onMain = async (files: Record<string, string>, message: string, times = 1) => {
      const other = join(dir, `mono-main-${++n}`);
      await git(["clone", "-q", bare(), other]);
      for (let i = 0; i < times; i++) {
        for (const [path, text] of Object.entries(files)) await write(other, path, times > 1 ? `${text}${i}\n` : text);
        await git(["-c", "user.name=o", "-c", "user.email=o@o", "commit", "-qam", message], other);
      }
      await git(["push", "-q", "origin", "HEAD:main"], other);
      return (await git(["rev-parse", "HEAD"], other)).trim();
    };

    it("refuses a merge that takes a file outside the paths from an older upstream commit", async () => {
      const before = (await git(["rev-parse", "main"], bare())).trim();
      await onMain({ "services/billing/invoice.ts": "security fix\n" }, "fix billing");
      const { repo, branch, pushFails } = await scoped(["services/payments/**"]);
      // A merge of main and the commit before the fix that keeps the old billing file and edits payments:
      // against each parent on its own (`diff-tree -c`) only payments differs from both.
      await git(["checkout", "-q", before, "--", "services/billing/invoice.ts"], repo);
      await write(repo, "services/payments/ledger.ts", "mine\n");
      await git(["add", "."], repo);
      const tree = (await git(["write-tree"], repo)).trim();
      const merge = (await git(["commit-tree", tree, "-p", "HEAD", "-p", before, "-m", "merge"], repo)).trim();
      await git(["reset", "-q", "--hard", merge], repo);
      expect(await git(["diff-tree", "-r", "--name-only", "-c", merge], repo)).not.toContain("services/billing");
      expect(await pushFails()).toMatch(/scoped-\d+ changes services\/billing\/invoice\.ts against main/);
      expect(await heads()).not.toContain(branch);
    });

    it("refuses moving the branch to a commit already upstream that changes a file outside the paths", async () => {
      const { repo, branch, pushFails } = await scoped(["services/payments/**"]);
      const other = join(dir, `mono-elsewhere-${n}`);
      await git(["clone", "-q", bare(), other]);
      await write(other, "services/billing/invoice.ts", "elsewhere\n");
      await git(["-c", "user.name=o", "-c", "user.email=o@o", "commit", "-qam", "elsewhere"], other);
      await git(["push", "-q", "origin", "HEAD:refs/heads/elsewhere"], other);
      await git(["fetch", "-q", "origin", "elsewhere"], repo);
      await git(["reset", "-q", "--hard", "FETCH_HEAD"], repo);
      expect(await pushFails()).toMatch(/changes services\/billing\/invoice\.ts against main/);
      expect(await heads()).not.toContain(`refs/heads/${branch}`);
    });

    it("lets a branch through whose base moved on by many commits since it branched", async () => {
      const { repo, branch, push } = await scoped(["services/payments/**"]);
      await onMain({ "services/billing/invoice.ts": "billing " }, "billing", 80);
      await write(repo, "services/payments/late.ts", "late\n");
      await git(["add", "."], repo);
      await git(["commit", "-qm", "late"], repo);
      await push();
      expect(await heads()).toContain(`refs/heads/${branch}`);
    }, 30_000); // 80 upstream commits: slow under a full parallel test run

    it("lets a scoped push to a fork through when the fork is behind the repository", async () => {
      // The fork still has the old main; main has since changed billing. git sends those main commits
      // to the fork with the run's own, and they are not the run's change.
      const FORK = "gustwork-bot/mono";
      const forkBare = join(dir, `upstream/${FORK}.git`);
      await git(["clone", "-q", "--bare", bare(), forkBare]);
      for (const [k, v] of [["http.receivepack", "true"], ["uploadpack.allowFilter", "true"], ["uploadpack.allowAnySHA1InWant", "true"]]) await git(["config", k!, v!], forkBare);
      await onMain({ "services/billing/invoice.ts": "billing on main " }, "billing", 3);
      const { repo } = await scoped(["services/payments/**"]);
      const branch = `gustwork/forked-scoped-${n}`;
      revoke();
      const forkRemote = async () => ({ url: `http://127.0.0.1:${upstreamPort}/${FORK}.git`, headers: { authorization: CREDENTIAL } });
      revoke = gateway.grant(lease.token, { repo: REPO, pushBranch: branch, remote, pushTo: { repo: FORK, remote: forkRemote }, pathScopes: ["services/payments/**"], pathBase: "main" });
      const toFork = (ref = branch) => ["-c", `http.proxy=${proxyUrl()}`, "push", "-q", gitOriginUrl(FORK), `HEAD:refs/heads/${ref}`];
      await write(repo, "services/payments/forked.ts", "mine\n");
      await git(["add", "."], repo);
      await git(["commit", "-qm", "mine"], repo);
      await git(toFork(), repo);
      expect(await git(["for-each-ref", "--format=%(refname)", "refs/heads"], forkBare)).toContain(`refs/heads/${branch}`);

      // The run's own commits are still checked one by one.
      await write(repo, "services/billing/invoice.ts", "not mine to change\n");
      await git(["commit", "-qam", "billing"], repo);
      await write(repo, "services/billing/invoice.ts", (await git(["show", "origin/main:services/billing/invoice.ts"], repo)));
      await git(["commit", "-qam", "undo"], repo);
      expect(await gitFails(toFork(), repo)).toMatch(/commit [0-9a-f]{12} changes services\/billing\/invoice\.ts/);
    });

    it("finds the merge base in the last round, fetching all the history, after a shallow one", async () => {
      // One round 1 commit deep can't find it (main moved on by two), so the last one fetches all of it.
      const { repo } = await scoped(["services/payments/**"]);
      await onMain({ "services/billing/invoice.ts": "deep " }, "billing", 2);
      await write(repo, "services/payments/deep.ts", "deep\n");
      await git(["add", "."], repo);
      await git(["commit", "-qm", "deep"], repo);
      const tip = (await git(["rev-parse", "HEAD"], repo)).trim();
      const pack = join(dir, `deep-${n}.pack`);
      const { writeFileSync } = await import("node:fs");
      const body = await new Promise<Buffer>((resolve, reject) => {
        const child = spawn("git", ["pack-objects", "--stdout", "--thin", "--revs", "-q"], { cwd: repo });
        const out: Buffer[] = [];
        child.stdout.on("data", (d: Buffer) => out.push(d));
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`pack-objects ${code}`))));
        child.stdin.end(`${tip}\n^${tip}~1\n`);
      });
      writeFileSync(pack, body);
      const changes = await pushedChanges(pack, 0, [{ newOid: tip, ref: "refs/heads/gustwork/deep" }], await remote(), { branch: "main", depths: [1] });
      expect(changes.refs[0]!.paths).toEqual(["services/payments/deep.ts"]);
      expect(changes.commits.map((c) => c.paths)).toEqual([["services/payments/deep.ts"]]);
    });

    it("keeps no file of a held push that can't be sent on, and sends none on for a sandbox that is gone", async () => {
      const hangsUp = createServer((req) => void req.once("data", () => req.socket.destroy()));
      const port = await new Promise<number>((r) => hangsUp.listen(0, "127.0.0.1", () => r((hangsUp.address() as AddressInfo).port)));
      const tmp = mkdtempSync(join(dir, "tmp-"));
      const { repo, branch } = await scoped(["services/payments/**"]);
      let client: ChildProcess;
      /** Pushes one new commit. The gateway asks for its credential several times, the last time to send the push on. */
      const push = async (atSend?: { ask: number; remote: typeof remote }) => {
        let asks = 0;
        revoke();
        revoke = gateway.grant(lease.token, { repo: REPO, pushBranch: branch, pathScopes: ["services/payments/**"], pathBase: "main", remote: () => (++asks === atSend?.ask ? atSend.remote() : remote()) });
        await git(["reset", "-q", "--hard", "origin/main"], repo);
        // More than is read from the held file in one go.
        await write(repo, "services/payments/held.ts", randomBytes(300_000).toString("hex"));
        await git(["add", "."], repo);
        await git(["commit", "-qm", "held"], repo);
        client = spawn("git", ["push", "-q", "origin", `+HEAD:refs/heads/${branch}`], { cwd: repo, stdio: "ignore", detached: true });
        const code = await new Promise((r) => client.on("close", r));
        return { code, asks };
      };
      vi.stubEnv("TMPDIR", tmp);
      try {
        const { code, asks } = await push();
        expect(code).toBe(0);
        for (const last of [
          async () => Promise.reject(new Error("no credential today")),
          async () => ({ url: `http://127.0.0.1:${port}/x.git`, headers: {} }),
          async () => {
            process.kill(-client.pid!, "SIGKILL");
            await new Promise((r) => setTimeout(r, 300));
            seen = [];
            return remote();
          },
        ]) {
          expect((await push({ ask: asks, remote: last as typeof remote })).code).not.toBe(0);
          await vi.waitFor(() => expect(readdirSync(tmp)).toEqual([]));
        }
        await new Promise((r) => setTimeout(r, 300));
        expect(seen).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        hangsUp.close();
      }
    }, 30_000);

    it("lets a push with a very large file through, and refuses one whose commit unpacks to more than it reads", async () => {
      const { repo, branch, push } = await scoped(["services/payments/**"]);
      // Both take a few kilobytes in the pack: what they unpack to is up to the run.
      await write(repo, "services/payments/fixture.bin", "x".repeat(WHOLE_OUTPUT_BYTES + 1));
      await git(["add", "."], repo);
      await git(["commit", "-qm", "large file"], repo);
      await push();
      expect(await heads()).toContain(`refs/heads/${branch}`);

      const message = join(dir, "message");
      await write(dir, "message", "x".repeat(WHOLE_OUTPUT_BYTES + 1));
      const commit = (await git(["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-F", message], repo)).trim();
      expect(await gitFails(["push", "-q", "origin", `${commit}:refs/heads/${branch}`], repo)).toMatch(/couldn't check which files this push changes: git cat-file printed more than 64 MB/);
      expect((await git(["rev-parse", branch], bare())).trim()).not.toBe(commit);
    }, 30_000);

    it("still lets the run delete its own branch, and a run without paths push anything", async () => {
      const { repo, branch, push } = await scoped(["services/payments/**"]);
      await write(repo, "services/payments/x.ts", "x\n");
      await git(["add", "."], repo);
      await git(["commit", "-qm", "x"], repo);
      await push();
      await git(["push", "-q", "origin", `:refs/heads/${branch}`], repo);
      expect(await heads()).not.toContain(`refs/heads/${branch}`);

      revoke();
      revoke = gateway.grant(lease.token, { repo: REPO, pushBranch: "gustwork/unscoped-1", remote });
      await write(repo, "services/billing/invoice.ts", "anything\n");
      await git(["commit", "-qam", "anything"], repo);
      await git(["push", "-q", "origin", "HEAD:refs/heads/gustwork/unscoped-1"], repo);
      expect(await heads()).toContain("refs/heads/gustwork/unscoped-1");
    });
  });
});
