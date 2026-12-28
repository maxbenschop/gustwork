import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GIT_HOST, GitGateway, gitOriginUrl } from "../src/git";
import { parseLfsPath } from "../src/lfs";
import { EgressProxy, type Lease } from "../src/proxy";
import { CREDENTIAL, HOST_TOKEN, hostRoot, MEDIA_TOKEN, SIGNATURE, startLfsHost, type FakeLfsHost, type LfsStyle } from "./fake-lfs-host";

const OID = "a".repeat(64);
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const hasLfs = (() => {
  try {
    execFileSync("git", ["lfs", "version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** Nothing the sandbox can see may hold the host's token, the storage's signature or its header. */
const SECRETS = [HOST_TOKEN, Buffer.from(`x-access-token:${HOST_TOKEN}`).toString("base64"), SIGNATURE, MEDIA_TOKEN, "X-Amz-Signature"];
const expectNoSecrets = (text: string, what: string) => {
  for (const secret of SECRETS) expect(text.includes(secret), `${what} holds ${secret}`).toBe(false);
};

describe("parseLfsPath", () => {
  const u = (s: string) => new URL(`http://${GIT_HOST}${s}`);
  it("recognises the batch API, an object and its verify", () => {
    expect(parseLfsPath(u("/acme/api.git/info/lfs/objects/batch"))).toEqual({ repo: "acme/api", kind: "batch" });
    expect(parseLfsPath(u("/acme/platform/api/info/lfs/objects/batch"))).toEqual({ repo: "acme/platform/api", kind: "batch" });
    expect(parseLfsPath(u(`/acme/api.git/info/lfs/objects/${OID}`))).toEqual({ repo: "acme/api", kind: "object", oid: OID });
    expect(parseLfsPath(u(`/acme/api.git/info/lfs/objects/${OID}/verify`))).toEqual({ repo: "acme/api", kind: "verify", oid: OID });
    expect(parseLfsPath(u("/acme/api.git/info/lfs/locks/verify"))).toEqual({ repo: "acme/api", kind: "locks" });
  });
  it("rejects everything else, and a path that climbs", () => {
    expect(parseLfsPath(u("/acme/api.git/info/lfs"))).toBeUndefined();
    expect(parseLfsPath(u("/acme/api.git/info/lfs/objects/abc"))).toBeUndefined();
    expect(parseLfsPath(u(`/acme/api.git/info/lfs/objects/${OID}/../batch`))).toEqual({ repo: "acme/api", kind: "batch" });
    expect(parseLfsPath(new URL(`http://${GIT_HOST}/acme/.../api.git/info/lfs/objects/batch`))).toBeUndefined();
    expect(parseLfsPath(u("/api.git/info/lfs/objects/batch"))).toBeUndefined();
  });
});

/**
 * Git LFS and submodule repositories through the gateway, against a stand-in for each of the two
 * hosts' ways of serving LFS (gustwork#208). Bitbucket and Azure DevOps have no stand-in here.
 */
describe.each<LfsStyle>(["github", "gitlab"])("Git LFS through the gateway (%s stand-in)", (style) => {
  let dir: string;
  let host: FakeLfsHost;
  let proxy: EgressProxy;
  let proxyPort: number;
  let gateway: GitGateway;
  let lease: Lease;
  let revoke: () => void;
  const content = Buffer.from("a large texture\n".repeat(64));
  const oid = sha256(content);

  // No developer or CI git config: the clones set LFS up themselves, as the clone step does.
  const env = () => ({ ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", HOME: dir });
  const run = (args: string[], cwd = dir, extra: Record<string, string> = {}) =>
    new Promise<{ stdout: string; stderr: string }>((resolve, reject) =>
      execFile("git", args, { cwd, encoding: "utf8", env: { ...env(), ...extra }, maxBuffer: 64 << 20 }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr, stdout })) : resolve({ stdout, stderr }))),
    );
  const git = async (args: string[], cwd = dir) => (await run(args, cwd)).stdout;
  const gitFails = async (args: string[], cwd: string) => {
    try {
      await run(args, cwd);
    } catch (e) {
      return `${(e as { stderr?: string }).stderr ?? ""}${(e as { stdout?: string }).stdout ?? ""}`;
    }
    throw new Error(`git ${args.join(" ")} succeeded`);
  };
  const proxyUrl = () => lease.url("127.0.0.1", proxyPort);
  const upstream = (repo: string) => ({ url: `http://127.0.0.1:${host.port}/${repo}.git`, headers: { authorization: CREDENTIAL } });
  const grant = (o: { push?: boolean; readOnly?: string[] } = {}) => {
    revoke?.();
    revoke = gateway.grant(lease.token, {
      repo: "acme/api",
      ...(o.push === false ? {} : { pushBranch: "gustwork/feature-1" }),
      remote: async () => upstream("acme/api"),
      readOnly: (o.readOnly ?? []).map((repo) => ({ repo, remote: async () => upstream(repo) })),
    });
  };
  /** A request as the sandbox makes it: through the proxy, with its lease and nothing else. */
  const call = (method: string, path: string, body?: Buffer | string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: Buffer; headers: Record<string, unknown> }>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: proxyPort, method, path: `http://${GIT_HOST}${path}`, headers: { "proxy-authorization": `Basic ${Buffer.from(`gustwork:${lease.token}`).toString("base64")}`, ...headers } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (d: Buffer) => chunks.push(d));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  const batch = (repo: string, operation: string, objects: { oid: string; size: number }[]) =>
    call("POST", `/${repo}.git/info/lfs/objects/batch`, JSON.stringify({ operation, transfers: ["tus", "basic"], objects }), { "content-type": "application/vnd.git-lfs+json" });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "gustwork-lfs-"));
    writeFileSync(join(dir, "gitconfig"), "");
    host = await startLfsHost(hostRoot(dir), style);
    for (const repo of ["acme/api", "acme/lib", "acme/secrets"]) {
      await git(["init", "-q", "--bare", "-b", "main", `upstream/${repo}.git`]);
      await git(["config", "http.receivepack", "true"], join(dir, `upstream/${repo}.git`));
    }
    // acme/lib: a plain repository another one uses as a submodule.
    const lib = join(dir, "seed-lib");
    await git(["init", "-q", "-b", "main", lib]);
    writeFileSync(join(lib, "lib.txt"), "shared code\n");
    await git(["add", "-A"], lib);
    await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "lib"], lib);
    await git(["push", "-q", join(dir, "upstream/acme/lib.git"), "main"], lib);
    await git(["push", "-q", join(dir, "upstream/acme/secrets.git"), "main"], lib);

    // acme/api: one LFS file (its pointer in git, its content on the host's storage) and two submodules.
    const seed = join(dir, "seed");
    await git(["init", "-q", "-b", "main", seed]);
    writeFileSync(join(seed, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    writeFileSync(join(seed, "texture.bin"), `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${content.length}\n`);
    writeFileSync(
      join(seed, ".gitmodules"),
      `[submodule "lib"]\n\tpath = vendor/lib\n\turl = https://code.example/acme/lib.git\n[submodule "secrets"]\n\tpath = vendor/secrets\n\turl = ../secrets.git\n`,
    );
    await git(["add", "-A"], seed);
    const libHead = (await git(["rev-parse", "HEAD"], lib)).trim();
    for (const path of ["vendor/lib", "vendor/secrets"]) await git(["update-index", "--add", "--cacheinfo", `160000,${libHead},${path}`], seed);
    await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], seed);
    await git(["push", "-q", join(dir, "upstream/acme/api.git"), "main"], seed);
    host.objects.set(oid, content);

    gateway = new GitGateway();
    proxy = new EgressProxy({ local: { [GIT_HOST]: gateway.handler } });
    proxyPort = (await proxy.listen(0, "127.0.0.1")).port;
  });

  afterAll(async () => {
    await proxy.close();
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    lease?.release();
    lease = proxy.lease({ allow: [] });
    grant();
    host.seen.length = host.storage.length = host.batches.length = host.verified.length = 0;
  });

  it("answers a batch request with its own addresses, and serves the object from the host's storage", async () => {
    const r = await batch("acme/api", "download", [{ oid, size: content.length }]);
    expect(r.status).toBe(200);
    const text = r.body.toString();
    expectNoSecrets(text, "the batch answer");
    expectNoSecrets(JSON.stringify(r.headers), "the batch answer's headers");
    const reply = JSON.parse(text) as { transfer: string; objects: { oid: string; authenticated: boolean; actions: { download: { href: string; header?: unknown } } }[] };
    expect(reply.transfer).toBe("basic");
    expect(reply.objects[0]!.actions.download.href).toBe(`${gitOriginUrl("acme/api")}/info/lfs/objects/${oid}`);
    expect(reply.objects[0]!.actions.download.header).toBeUndefined();
    // The host was asked with Gustwork's credential, for the basic transfer only.
    expect(host.seen.every((h) => h.authorization === CREDENTIAL)).toBe(true);
    expect(host.batches).toEqual([{ operation: "download", transfers: ["basic"] }]);

    const got = await call("GET", `/acme/api.git/info/lfs/objects/${oid}`);
    expect(got.status).toBe(200);
    expect(got.body.equals(content)).toBe(true);
    expectNoSecrets(JSON.stringify(got.headers), "the download's headers");
    expect(got.headers["x-amz-request-id"]).toBeUndefined();
    if (style === "github") expect(host.storage).toEqual([`GET /store/${oid}?X-Amz-Signature=${SIGNATURE}`]);
  });

  it("serves no object the batch API did not grant, and keeps a host's error free of signed addresses", async () => {
    expect((await call("GET", `/acme/api.git/info/lfs/objects/${oid}`)).status).toBe(404);
    expect(host.seen).toHaveLength(0);

    const missing = await batch("acme/api", "download", [{ oid: OID, size: 3 }]);
    expect(missing.status).toBe(200);
    expectNoSecrets(missing.body.toString(), "the batch answer for a missing object");
    expect(JSON.parse(missing.body.toString())).toMatchObject({ objects: [{ oid: OID, error: { code: 404 } }] });

    expect((await batch("acme/api", "download", [{ oid: "../etc", size: 1 }])).status).toBe(422);
    expect((await batch("acme/api", "delete", [])).status).toBe(422);
    expect((await call("POST", "/acme/api.git/info/lfs/locks/verify", "{}")).status).toBe(404);
  });

  it("another lease cannot use a download this one was granted", async () => {
    await batch("acme/api", "download", [{ oid, size: content.length }]);
    const mine = lease;
    lease = proxy.lease({ allow: [] });
    const undo = gateway.grant(lease.token, { repo: "acme/api", remote: async () => upstream("acme/api") });
    expect((await call("GET", `/acme/api.git/info/lfs/objects/${oid}`)).status).toBe(404);
    undo();
    lease.release();
    lease = mine;
    // And none outlives its grant.
    grant();
    expect((await call("GET", `/acme/api.git/info/lfs/objects/${oid}`)).status).toBe(404);
  });

  it("uploads only on a push grant", async () => {
    const fresh = Buffer.from(`new model ${style}\n`);
    const freshOid = sha256(fresh);
    grant({ push: false });
    const refused = await batch("acme/api", "upload", [{ oid: freshOid, size: fresh.length }]);
    expect(refused.status).toBe(403);
    expect(refused.body.toString()).toContain("may not push Git LFS objects");
    expect((await call("PUT", `/acme/api.git/info/lfs/objects/${freshOid}`, fresh)).status).toBe(403);
    expect(host.seen).toHaveLength(0);
    expect(host.objects.has(freshOid)).toBe(false);

    grant();
    const r = await batch("acme/api", "upload", [{ oid: freshOid, size: fresh.length }]);
    expect(r.status).toBe(200);
    expectNoSecrets(r.body.toString(), "the upload batch answer");
    const actions = (JSON.parse(r.body.toString()) as { objects: { actions: Record<string, { href: string }> }[] }).objects[0]!.actions;
    expect(actions.upload!.href).toBe(`${gitOriginUrl("acme/api")}/info/lfs/objects/${freshOid}`);
    expect((await call("PUT", actions.upload!.href.replace(`http://${GIT_HOST}`, ""), fresh, { "content-type": "application/octet-stream" })).status).toBe(200);
    expect(host.objects.get(freshOid)?.equals(fresh)).toBe(true);
    if (style === "github") {
      expect((await call("POST", `/acme/api.git/info/lfs/objects/${freshOid}/verify`, JSON.stringify({ oid: freshOid, size: fresh.length }))).status).toBe(200);
      expect(host.verified).toEqual([freshOid]);
    }
  });

  it("says only a status when the storage refuses, never the storage's own words", async () => {
    if (style !== "github") return;
    await batch("acme/api", "download", [{ oid, size: content.length }]);
    const kept = host.objects.get(oid)!;
    host.objects.delete(oid);
    try {
      const r = await call("GET", `/acme/api.git/info/lfs/objects/${oid}`);
      expect(r.status).toBe(404);
      expect(r.body.toString()).toContain("LFS storage answered 404");
      expectNoSecrets(r.body.toString(), "the storage error");
    } finally {
      host.objects.set(oid, kept);
    }
  });

  it("serves the workspace's submodule repositories read-only, and names the list when a repository is not on it", async () => {
    grant({ readOnly: ["acme/lib"] });
    expect(await git(["-c", `http.proxy=${proxyUrl()}`, "ls-remote", gitOriginUrl("acme/lib")])).toContain("refs/heads/main");
    // LFS of a submodule repository: download yes, upload no.
    expect((await batch("acme/lib", "download", [{ oid, size: content.length }])).status).toBe(200);
    expect((await batch("acme/lib", "upload", [{ oid: OID, size: 1 }])).status).toBe(403);

    const lib = join(dir, `lib-${style}`);
    await git(["clone", "-q", "-c", `http.proxy=${proxyUrl()}`, "-c", "http.proxyAuthMethod=basic", gitOriginUrl("acme/lib"), lib]);
    await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], lib);
    expect(await gitFails(["push", "-q", "origin", "HEAD:refs/heads/gustwork/feature-1"], lib)).toMatch(/may only fetch acme\/lib/);

    const other = await gitFails(["-c", `http.proxy=${proxyUrl()}`, "ls-remote", gitOriginUrl("acme/secrets")], dir);
    expect(other).toContain("this run may only reach acme/api and, to fetch only, acme/lib");
    expect(other).toContain("To let it fetch acme/secrets, add it to the workspace's submodule repositories");
    const lfs = await batch("acme/secrets", "download", [{ oid, size: content.length }]);
    expect(lfs.status).toBe(403);
    expect(JSON.parse(lfs.body.toString())).toMatchObject({ message: expect.stringContaining("add it to the workspace's submodule repositories") });
  });

  it("checks out a submodule in an allowed repository, and refuses one that is not on the list", async () => {
    grant({ readOnly: ["acme/lib"] });
    const repo = join(dir, `sub-${style}`);
    const config = ["-c", `http.proxy=${proxyUrl()}`, "-c", "http.proxyAuthMethod=basic", "-c", `url.http://${GIT_HOST}/.insteadOf=https://code.example/`];
    await git(["clone", "-q", ...config.slice(0, 4), gitOriginUrl("acme/api"), repo]);
    // The host's own address in .gitmodules is rewritten to the gateway; a relative one resolves against the origin.
    await git([...config, "submodule", "update", "-q", "--init", "--depth", "1", "--", "vendor/lib"], repo);
    expect(readFileSync(join(repo, "vendor/lib/lib.txt"), "utf8")).toBe("shared code\n");
    expectNoSecrets(readFileSync(join(repo, ".git/modules/lib/config"), "utf8"), "the submodule's git config");

    const refused = await gitFails([...config, "submodule", "update", "--init", "--depth", "1", "--", "vendor/secrets"], repo);
    expect(refused).toContain("To let it fetch acme/secrets, add it to the workspace's submodule repositories");
    expect(existsSync(join(repo, "vendor/secrets/lib.txt"))).toBe(false);
  });

  it.skipIf(!hasLfs)("git-lfs clones real file contents and pushes a new LFS file, with no token or signed address in the sandbox", async () => {
    const repo = join(dir, `clone-${style}`);
    const trace = { GIT_TRACE: "1", GIT_CURL_VERBOSE: "1", GIT_TRANSFER_TRACE: "1" };
    const logs: string[] = [];
    const traced = async (args: string[], cwd: string) => {
      const r = await run(args, cwd, trace);
      logs.push(r.stdout, r.stderr);
      return r.stdout;
    };
    await traced(["clone", "-q", "-c", `http.proxy=${proxyUrl()}`, "-c", "http.proxyAuthMethod=basic", gitOriginUrl("acme/api"), repo], dir);
    // Without LFS set up, the file is the pointer.
    expect(readFileSync(join(repo, "texture.bin"), "utf8")).toContain("version https://git-lfs.github.com/spec/v1");
    await traced(["lfs", "install", "--local"], repo);
    await traced(["lfs", "pull"], repo);
    expect(readFileSync(join(repo, "texture.bin")).equals(content)).toBe(true);

    const model = Buffer.from(`a new model, ${style}\n`.repeat(200));
    writeFileSync(join(repo, "model.bin"), model);
    await git(["config", "user.name", "t"], repo);
    await git(["config", "user.email", "t@t"], repo);
    await traced(["add", "-A"], repo);
    await traced(["commit", "-q", "-m", "add a model"], repo);
    await traced(["push", "-q", "origin", "HEAD:refs/heads/gustwork/feature-1"], repo);
    // The content went to the host's storage; git got the pointer.
    expect(host.objects.get(sha256(model))?.equals(model)).toBe(true);
    if (style === "github") expect(host.verified).toEqual([sha256(model)]);
    const pushed = await git(["cat-file", "-p", "gustwork/feature-1:model.bin"], join(dir, "upstream/acme/api.git"));
    expect(pushed).toContain(`oid sha256:${sha256(model)}`);

    // What the sandbox saw and kept: git's and git-lfs's traces with headers, and every small file under .git.
    const output = logs.join("\n");
    expect(output).toContain("info/lfs/objects/batch");
    expectNoSecrets(output, "git's trace output");
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
    for (const file of walk(join(repo, ".git"))) {
      if (statSync(file).size < 1 << 20) expectNoSecrets(readFileSync(file, "latin1"), file);
    }
    expectNoSecrets(JSON.stringify(env()), "the environment");

    // A run that may only fetch still gets its LFS files, and cannot add any.
    grant({ push: false });
    writeFileSync(join(repo, "other.bin"), "more\n");
    await git(["add", "-A"], repo);
    await git(["commit", "-q", "-m", "more"], repo);
    expect(await gitFails(["push", "-q", "origin", "HEAD:refs/heads/gustwork/feature-1"], repo)).toMatch(/may not push/);
  });
});
