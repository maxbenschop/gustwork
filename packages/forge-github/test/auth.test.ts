import { RepoUnreachable } from "@gustwork/core";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_PERMISSIONS, GitHubApp, GitHubForge, githubAuthFromEnv, ISSUE_PERMISSIONS, READ_FILES_LIMITS, TOKEN_PERMISSIONS, TokenAuth } from "../src/index";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

/** A fake GitHub API: one installation, tokens that last an hour, and a log of every call. */
function fakeGitHub(opts: { installed?: boolean; refuseStatuses?: boolean; refuseActions?: boolean; hideInstallation?: boolean } = {}) {
  let clock = Date.parse("2026-11-30T12:00:00Z");
  let minted = 0;
  const calls: { method: string; path: string; auth: string; body?: unknown }[] = [];
  const revoked = new Set<string>();
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.github.com", "");
    const auth = String((init.headers as Record<string, string>).authorization);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method!, path, auth, body });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (path === "/app") return json(200, { slug: "gustwork-review" });
    if (path === "/repos/acme/api/installation") return opts.installed === false ? json(404, { message: "Not Found" }) : json(200, { id: 42 });
    if (path === "/app/installations/42") {
      if (opts.hideInstallation) return json(500, { message: "Server Error" });
      return json(200, { id: 42, permissions: { contents: "write", pull_requests: "write", checks: "read", metadata: "read", ...(opts.refuseStatuses ? {} : { statuses: "read" }), ...(opts.refuseActions ? {} : { actions: "read" }) } });
    }
    if (path === "/app/installations/42/access_tokens") {
      if ((opts.refuseStatuses && body?.permissions?.statuses) || (opts.refuseActions && body?.permissions?.actions)) return json(422, { message: "The permissions requested are not granted to this installation." });
      minted++;
      return json(201, { token: `ghs_${minted}`, expires_at: new Date(clock + 3600_000).toISOString() });
    }
    if (path.startsWith("/repos/acme/api/")) {
      const token = auth.replace("Bearer ", "");
      if (revoked.has(token)) return json(401, { message: "Bad credentials" });
      return json(201, { number: 7, html_url: "https://github.com/acme/api/pull/7" });
    }
    return json(404, {});
  }) as typeof fetch;
  return {
    fetchImpl,
    calls,
    revoked,
    now: () => clock,
    advance: (ms: number) => void (clock += ms),
  };
}

describe("GitHubApp", () => {
  it("signs a valid RS256 JWT for the App", () => {
    const app = new GitHubApp({ appId: "123", privateKey: pem.replace(/\n/g, "\\n"), now: () => 1_800_000_000_000 });
    const [h, p, sig] = app.jwt().split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toEqual({ iat: 1_799_999_940, exp: 1_800_000_540, iss: "123" });
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(sig!, "base64url"))).toBe(true);
  });

  it("mints tokens scoped to the one repository with only the permissions Gustwork uses", async () => {
    const gh = fakeGitHub();
    const app = new GitHubApp({ appId: "123", privateKey: pem, fetch: gh.fetchImpl, now: gh.now });
    expect(await app.session().token("acme/api")).toBe("ghs_1");
    const mint = gh.calls.find((c) => c.path.endsWith("/access_tokens"))!;
    expect(mint.body).toEqual({ repositories: ["api"], permissions: TOKEN_PERMISSIONS });
    expect(mint.auth).toMatch(/^Bearer ey/);
  });

  it("names its bot login from the App's slug, once", async () => {
    const gh = fakeGitHub();
    const app = new GitHubApp({ appId: "123", privateKey: pem, fetch: gh.fetchImpl, now: gh.now });
    expect(await app.session().botLogin!()).toBe("gustwork-review[bot]");
    expect(await app.session().botLogin!()).toBe("gustwork-review[bot]");
    expect(gh.calls.filter((c) => c.path === "/app")).toHaveLength(1);
    expect(gh.calls[0]!.auth).toMatch(/^Bearer ey/);
  });

  it("mints per run, reuses within a run, and re-mints before the hour is up", async () => {
    const gh = fakeGitHub();
    const app = new GitHubApp({ appId: "123", privateKey: pem, fetch: gh.fetchImpl, now: gh.now });
    const run = app.session();
    expect(await Promise.all([run.token("acme/api"), run.token("acme/api")])).toEqual(["ghs_1", "ghs_1"]);
    gh.advance(50 * 60_000);
    expect(await run.token("acme/api")).toBe("ghs_1");
    gh.advance(6 * 60_000); // 4 minutes left: inside the refresh margin
    expect(await run.token("acme/api")).toBe("ghs_2");
    expect(await app.session().token("acme/api")).toBe("ghs_3");
    // The installation is looked up once per App.
    expect(gh.calls.filter((c) => c.path.endsWith("/installation"))).toHaveLength(1);
  });

  it("says so when the App is not installed on the repository", async () => {
    const gh = fakeGitHub({ installed: false });
    const app = new GitHubApp({ appId: "123", privateKey: pem, fetch: gh.fetchImpl, now: gh.now });
    await expect(app.session().token("acme/api")).rejects.toThrow(/not installed on acme\/api/);
    await expect(app.session().token("acme/api")).rejects.toBeInstanceOf(RepoUnreachable);
  });
});

describe("permissions added later", () => {
  const asked = (gh: ReturnType<typeof fakeGitHub>) => gh.calls.filter((c) => c.path.endsWith("/access_tokens")).map((c) => (c.body as { permissions: object }).permissions);
  const { statuses: _s, ...withoutStatuses } = TOKEN_PERMISSIONS;
  const { actions: _a, ...withoutActions } = TOKEN_PERMISSIONS;
  const { actions: _b, ...withoutEither } = withoutStatuses;

  it("mints without statuses for an installation that hasn't accepted it, and stops asking for an hour", async () => {
    const gh = fakeGitHub({ refuseStatuses: true });
    const app = new GitHubApp({ appId: "123", privateKey: pem, fetch: gh.fetchImpl, now: gh.now });
    expect(await app.session().token("acme/api")).toBe("ghs_1");
    expect(asked(gh)).toEqual([TOKEN_PERMISSIONS, withoutStatuses]);
    expect(await app.session().token("acme/api")).toBe("ghs_2");
    expect(asked(gh)).toHaveLength(3);
    gh.advance(61 * 60_000);
    expect(await app.session().token("acme/api")).toBe("ghs_3");
    expect(asked(gh).slice(3)).toEqual([TOKEN_PERMISSIONS, withoutStatuses]);
  });

  it("keeps statuses for an installation that hasn't accepted actions (#176)", async () => {
    const gh = fakeGitHub({ refuseActions: true });
    const app = new GitHubApp({ appId: "123", privateKey: pem, fetch: gh.fetchImpl, now: gh.now });
    expect(await app.session().token("acme/api")).toBe("ghs_1");
    expect(asked(gh)).toEqual([TOKEN_PERMISSIONS, withoutActions]);
    expect(withoutActions).toMatchObject({ statuses: "read" });
    expect(await app.session().token("acme/api")).toBe("ghs_2");
    expect(asked(gh).at(-1)).toEqual(withoutActions);
  });

  it("mints with the required permissions alone when GitHub won't say what the installation accepted", async () => {
    const gh = fakeGitHub({ refuseActions: true, hideInstallation: true });
    const app = new GitHubApp({ appId: "123", privateKey: pem, fetch: gh.fetchImpl, now: gh.now });
    expect(await app.session().token("acme/api")).toBe("ghs_1");
    expect(asked(gh)).toEqual([TOKEN_PERMISSIONS, withoutEither]);
  });

  it("asks run tokens and the App for actions (read)", () => {
    expect(TOKEN_PERMISSIONS).toMatchObject({ actions: "read" });
    expect(APP_PERMISSIONS).toMatchObject({ actions: "read" });
  });

  it("asks run tokens and the App for statuses (read)", () => {
    expect(TOKEN_PERMISSIONS).toMatchObject({ statuses: "read" });
    expect(APP_PERMISSIONS).toMatchObject({ statuses: "read" });
  });
});

describe("GitHubForge", () => {
  it("gives the worker an authenticated git remote", async () => {
    const forge = new GitHubForge(new TokenAuth("ghp_x"));
    expect(await forge.gitRemote("acme/api")).toEqual({
      url: "https://github.com/acme/api.git",
      headers: { authorization: `Basic ${Buffer.from("x-access-token:ghp_x").toString("base64")}` },
    });
  });

  it("says its App tokens can't push workflow files, and leaves a personal token alone", () => {
    const gh = fakeGitHub();
    const app = new GitHubApp({ appId: "123", privateKey: pem, fetch: gh.fetchImpl, now: gh.now });
    expect(new GitHubForge(app.session()).refusesWorkflowPushes).toBe(true);
    expect(new GitHubForge(new TokenAuth("ghp_x")).refusesWorkflowPushes).toBe(false);
  });

  it("re-mints once when GitHub rejects an App token mid-run", async () => {
    const gh = fakeGitHub();
    const app = new GitHubApp({ appId: "123", privateKey: pem, fetch: gh.fetchImpl, now: gh.now });
    const forge = new GitHubForge(app.session(), { fetch: gh.fetchImpl });
    await forge.openPullRequest({ repo: "acme/api", head: "gustwork/x", base: "main", title: "t", body: "b" });
    gh.revoked.add("ghs_1");
    const pr = await forge.openPullRequest({ repo: "acme/api", head: "gustwork/x", base: "main", title: "t", body: "b" });
    expect(pr.number).toBe(7);
    expect(gh.calls.filter((c) => c.path === "/repos/acme/api/pulls").map((c) => c.auth)).toEqual(["Bearer ghs_1", "Bearer ghs_1", "Bearer ghs_2"]);
  });
});

describe("GitHubForge.readFiles", () => {
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  function fakeContents(listing: unknown, status = 200) {
    const paths: string[] = [];
    const fetchImpl = (async (url: string) => {
      const path = url.replace("https://api.github.com", "");
      paths.push(path);
      if (path.startsWith("/repos/acme/api/contents/.gustwork/blueprints?")) return new Response(JSON.stringify(listing), { status });
      const m = /contents\/(.+)\?/.exec(path);
      return new Response(JSON.stringify({ encoding: "base64", content: b64(`file ${decodeURIComponent(m![1]!)}`) }), { status: 200 });
    }) as typeof fetch;
    return { forge: new GitHubForge(new TokenAuth("ghp_x"), { fetch: fetchImpl }), paths };
  }
  const yaml = (n: string) => n.endsWith(".yaml");

  it("reads the matching files in a directory at a ref", async () => {
    const { forge, paths } = fakeContents([
      { type: "file", name: "b.yaml", path: ".gustwork/blueprints/b.yaml", size: 10 },
      { type: "file", name: "README.md", path: ".gustwork/blueprints/README.md", size: 10 },
      { type: "dir", name: "nested.yaml", path: ".gustwork/blueprints/nested.yaml", size: 0 },
      { type: "file", name: "a.yaml", path: ".gustwork/blueprints/a.yaml", size: 10 },
    ]);
    const files = await forge.readFiles({ repo: "acme/api", ref: "release/1.0", dir: ".gustwork/blueprints", match: yaml });
    expect(files).toEqual([
      { path: ".gustwork/blueprints/a.yaml", content: "file .gustwork/blueprints/a.yaml" },
      { path: ".gustwork/blueprints/b.yaml", content: "file .gustwork/blueprints/b.yaml" },
    ]);
    expect(paths[0]).toBe("/repos/acme/api/contents/.gustwork/blueprints?ref=release%2F1.0");
  });

  it("treats a missing directory as empty", async () => {
    const { forge } = fakeContents({ message: "Not Found" }, 404);
    expect(await forge.readFiles({ repo: "acme/api", ref: "main", dir: ".gustwork/blueprints", match: yaml })).toEqual([]);
  });

  it("refuses oversized files and directories", async () => {
    const big = fakeContents([{ type: "file", name: "a.yaml", path: ".gustwork/blueprints/a.yaml", size: READ_FILES_LIMITS.bytes + 1 }]);
    await expect(big.forge.readFiles({ repo: "acme/api", ref: "main", dir: ".gustwork/blueprints", match: yaml })).rejects.toThrow(/limit/);
    const many = fakeContents(Array.from({ length: READ_FILES_LIMITS.files + 1 }, (_, i) => ({ type: "file", name: `${i}.yaml`, path: `.gustwork/blueprints/${i}.yaml`, size: 1 })));
    await expect(many.forge.readFiles({ repo: "acme/api", ref: "main", dir: ".gustwork/blueprints", match: yaml })).rejects.toThrow(/limit/);
  });
});

describe("GitHubForge.pullRequest", () => {
  it("reads a past pull request and its diff at the PR's own head", async () => {
    const accepts: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const accept = (init?.headers as Record<string, string>).accept!;
      accepts.push(`${String(url)} ${accept}`);
      if (accept.endsWith(".diff")) return new Response("diff --git a/x b/x\n");
      return Response.json({ number: 12, title: "Refund totals", html_url: "https://github.com/acme/api/pull/12", merged: true, head: { sha: "a1b2c3" } });
    }) as typeof fetch;
    const forge = new GitHubForge(new TokenAuth("ghp_x"), { fetch: fetchImpl });
    expect(await forge.pullRequest({ repo: "acme/api", number: 12 })).toEqual({
      number: 12,
      title: "Refund totals",
      url: "https://github.com/acme/api/pull/12",
      headSha: "a1b2c3",
      merged: true,
      diff: "diff --git a/x b/x\n",
    });
    expect(accepts).toEqual([
      "https://api.github.com/repos/acme/api/pulls/12 application/vnd.github+json",
      "https://api.github.com/repos/acme/api/pulls/12 application/vnd.github.diff",
    ]);
  });
});

describe("githubAuthFromEnv", () => {
  it("prefers the App, falls back to a token, and fails without either", () => {
    expect(githubAuthFromEnv({ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: pem, GITHUB_TOKEN: "t" }, () => "").kind).toBe("app");
    expect(githubAuthFromEnv({ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY_PATH: "/k.pem" }, () => pem).kind).toBe("app");
    expect(githubAuthFromEnv({ GITHUB_TOKEN: "t" }, () => "").kind).toBe("token");
    expect(() => githubAuthFromEnv({ GITHUB_APP_ID: "1" }, () => "")).toThrow(/PRIVATE_KEY/);
    expect(() => githubAuthFromEnv({}, () => "")).toThrow(/GITHUB_APP_ID/);
  });
});

describe("issue permissions", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps issues out of run tokens, so installations without the Issues permission keep working", () => {
    expect(TOKEN_PERMISSIONS).not.toHaveProperty("issues");
    expect(ISSUE_PERMISSIONS).toEqual({ issues: "write", metadata: "read" });
  });

  it("comments on an issue with a token that asks only for issues", async () => {
    const gh = fakeGitHub();
    vi.stubGlobal("fetch", gh.fetchImpl);
    const github = githubAuthFromEnv({ GITHUB_APP_ID: "123", GITHUB_APP_PRIVATE_KEY: pem }, () => "");
    const forge = new GitHubForge(github.auth({ issues: true }), { fetch: gh.fetchImpl });
    await forge.comment({ tracker: "github", repo: "acme/api", number: 3, url: "" }, "Plan ready");
    const mint = gh.calls.find((c) => c.path.endsWith("/access_tokens"))!;
    expect(mint.body).toEqual({ repositories: ["api"], permissions: ISSUE_PERMISSIONS });
    expect(gh.calls.at(-1)).toMatchObject({ method: "POST", path: "/repos/acme/api/issues/3/comments", auth: "Bearer ghs_1", body: { body: "Plan ready" } });
    // A run's own token still asks for exactly what runs use.
    await github.auth().token("acme/api");
    expect(gh.calls.filter((c) => c.path.endsWith("/access_tokens")).at(-1)!.body).toEqual({ repositories: ["api"], permissions: TOKEN_PERMISSIONS });
  });
});
