/**
 * HALL-50: with one public App, a token is minted only from the run's organization's own
 * installations, and only an admin of the GitHub account an installation is on may claim it.
 */
import { RepoUnreachable } from "@gustwork/core";
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GitHubApp, GitHubKeptOutError, githubAccountAdmin, installedRepositories, parseInstallationEvent, webhookInstallationId, withGitHubUser } from "../src/index";

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });

/** Two companies on one App: x-corp's repositories are installation 1, y-corp's installation 2. */
function sharedApp() {
  const calls: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.github.com", "");
    calls.push(`${init.method ?? "GET"} ${path}`);
    if (path === "/repos/x-corp/api/installation") return json(200, { id: 1 });
    if (path === "/repos/y-corp/web/installation") return json(200, { id: 2 });
    const m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (m) return json(201, { token: `ghs_inst${m[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (path === "/app/installations?per_page=100") return json(200, [{ id: 1 }, { id: 2 }]);
    if (path.startsWith("/installation/repositories")) {
      const token = String((init.headers as Record<string, string>).authorization);
      return json(200, { repositories: [{ full_name: token.includes("inst1") ? "x-corp/api" : "y-corp/web", default_branch: "main", private: true }] });
    }
    return json(404, {});
  }) as typeof fetch;
  return { app: new GitHubApp({ appId: "1", privateKey: pem, fetch: fetchImpl }), calls };
}

describe("scoped token minting", () => {
  it("an organization mints only from its own installations, asked again on every mint", async () => {
    const { app } = sharedApp();
    let orgA = [1];
    const a = app.session(undefined, async () => orgA);
    expect(await a.token("x-corp/api")).toBe("ghs_inst1");
    // y-corp's repository is only on installation 2, which organization A doesn't hold.
    await expect(a.token("y-corp/web")).rejects.toBeInstanceOf(RepoUnreachable);
    // Once released, a fresh session (a new run) gets nothing either.
    orgA = [];
    await expect(app.session(undefined, async () => orgA).token("x-corp/api")).rejects.toBeInstanceOf(RepoUnreachable);
    // A cache shared by several organizations (the worker's long-lived forges) re-checks a cached token too.
    let current = [1];
    const shared = app.session(undefined, async () => current);
    expect(await shared.token("x-corp/api")).toBe("ghs_inst1");
    current = [2];
    await expect(shared.token("x-corp/api")).rejects.toBeInstanceOf(RepoUnreachable);
    // Unscoped (self-hosted, the install's own App) is unchanged.
    expect(await app.session().token("y-corp/web")).toBe("ghs_inst2");
  });

  it("a reinstall (a new installation id) is picked up without a restart, by the repo cache and the token cache", async () => {
    let id = 100;
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const path = url.replace("https://api.github.com", "");
      calls.push(`${init.method ?? "GET"} ${path}`);
      if (path === "/repos/x-corp/api/installation") return json(200, { id });
      const m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
      if (m) return json(201, { token: `ghs_inst${m[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
      return json(404, {});
    }) as typeof fetch;
    const app = new GitHubApp({ appId: "1", privateKey: pem, fetch: fetchImpl });
    let scope = [100];
    const shared = app.session(undefined, async () => scope);
    expect(await app.installationIn("x-corp/api", async () => scope)).toBe(100);
    expect(await shared.token("x-corp/api")).toBe("ghs_inst100");
    // x-corp uninstalls and installs again (installation 200), and the organization claims 200.
    id = 200;
    scope = [200];
    expect(await app.installationIn("x-corp/api", async () => scope)).toBe(200);
    expect(await shared.token("x-corp/api")).toBe("ghs_inst200");
    expect(await shared.token("x-corp/api")).toBe("ghs_inst200");
    // Another organization still gets nothing, after asking GitHub once more.
    const before = calls.filter((c) => c.endsWith("/installation")).length;
    await expect(app.installationIn("x-corp/api", async () => [100])).rejects.toBeInstanceOf(RepoUnreachable);
    expect(calls.filter((c) => c.endsWith("/installation")).length).toBe(before + 1);
  });

  it("lists only the organization's own installations' repositories, without listing everyone's", async () => {
    const { app, calls } = sharedApp();
    expect((await installedRepositories(app, 500, async () => [2])).map((r) => r.fullName)).toEqual(["y-corp/web"]);
    expect((await app.reachableRepos(async () => [1])).map((r) => r.repo)).toEqual(["x-corp/api"]);
    expect(calls.some((c) => c.includes("/app/installations?"))).toBe(false);
    expect((await installedRepositories(app)).map((r) => r.fullName)).toEqual(["x-corp/api", "y-corp/web"]);
  });
});

describe("githubAccountAdmin", () => {
  const user = { id: 10, login: "ada" };
  const org = { id: 900, login: "x-corp", type: "Organization" as const };
  const membership = (status: number, body: unknown) => {
    const seen: string[] = [];
    const f = (async (url: string, init: RequestInit) => {
      seen.push(`${url} ${String((init.headers as Record<string, string>).authorization)}`);
      return json(status, body);
    }) as typeof fetch;
    return { f, seen };
  };

  it("a personal account: only its own user", async () => {
    expect(await githubAccountAdmin({}, "t", user, { id: 10, login: "ada", type: "User" })).toBe(true);
    expect(await githubAccountAdmin({}, "t", user, { id: 11, login: "ada", type: "User" })).toBe(false);
  });

  it("an organization: only an active admin, asked with the person's own token", async () => {
    const ok = membership(200, { role: "admin", state: "active", organization: { id: 900 } });
    expect(await githubAccountAdmin({ fetch: ok.f }, "ghu_x", user, org)).toBe(true);
    expect(ok.seen).toEqual(["https://api.github.com/user/memberships/orgs/x-corp Bearer ghu_x"]);
    // A member who is admin of one repository (the person who installed the App on it) is a plain member.
    expect(await githubAccountAdmin({ fetch: membership(200, { role: "member", state: "active", organization: { id: 900 } }).f }, "t", user, org)).toBe(false);
    expect(await githubAccountAdmin({ fetch: membership(200, { role: "admin", state: "pending", organization: { id: 900 } }).f }, "t", user, org)).toBe(false);
    // An outside collaborator with read access to one repository isn't a member at all.
    expect(await githubAccountAdmin({ fetch: membership(404, { message: "Not Found" }).f }, "t", user, org)).toBe(false);
    // A different organization that took the login.
    expect(await githubAccountAdmin({ fetch: membership(200, { role: "admin", state: "active", organization: { id: 901 } }).f }, "t", user, org)).toBe(false);
  });

  it("asks the fallback only when the user token can't read memberships", async () => {
    const forbidden = membership(403, { message: "Resource not accessible" });
    expect(await githubAccountAdmin({ fetch: forbidden.f }, "t", user, org)).toBe(false);
    expect(await githubAccountAdmin({ fetch: forbidden.f }, "t", user, org, async () => ({ role: "admin", state: "active" }))).toBe(true);
    expect(await githubAccountAdmin({ fetch: forbidden.f }, "t", user, org, async () => ({ role: "member", state: "active" }))).toBe(false);
    expect(await githubAccountAdmin({ fetch: membership(404, {}).f }, "t", user, org, async () => ({ role: "admin", state: "active" }))).toBe(false);
  });
});

describe("githubAccountAdmin behind an IP allow list", () => {
  it("says that Gustwork was turned away, not that the person is no admin", async () => {
    const message = "Although you appear to have the correct authorization credentials, the `x-corp` organization has an IP allow list enabled, and your IP address is not permitted to access this resource.";
    const f = (async () => json(403, { message })) as unknown as typeof fetch;
    const ask = (fallback?: Parameters<typeof githubAccountAdmin>[4]) => githubAccountAdmin({ fetch: f }, "t", { id: 10, login: "ada" }, { id: 900, login: "x-corp", type: "Organization" }, fallback);
    await expect(ask()).rejects.toThrow(/has an IP allow list, and Gustwork's address isn't on it/);
    await expect(ask(async () => null)).rejects.toThrow(GitHubKeptOutError);
    // Read another way, the answer counts as before.
    expect(await ask(async () => ({ role: "admin", state: "active" }))).toBe(true);
    expect(await ask(async () => ({ role: "member", state: "active" }))).toBe(false);
  });
});

describe("withGitHubUser", () => {
  it("hands the user token to the check, then revokes it", async () => {
    const seen: string[] = [];
    const f = (async (url: string, init: RequestInit) => {
      seen.push(`${init.method ?? "GET"} ${url}`);
      if (url.endsWith("/login/oauth/access_token")) return json(200, { access_token: "ghu_1" });
      if (url.endsWith("/user")) return json(200, { id: 10, login: "ada", type: "User" });
      return json(204, {});
    }) as typeof fetch;
    const out = await withGitHubUser({ clientId: "c", clientSecret: "s", fetch: f }, { code: "x", redirectUri: "https://h/cb" }, async (u, token) => `${u.login}:${token}`);
    expect(out).toBe("ada:ghu_1");
    expect(seen.at(-1)).toBe("DELETE https://api.github.com/applications/c/token");
  });
});

describe("installation webhooks", () => {
  const base = { installation: { id: 5, account: { id: 900, login: "x-corp", type: "Organization" } }, sender: { id: 77, login: "contractor" } };
  it("reads the installation and its account; the sender is only recorded", () => {
    expect(parseInstallationEvent("installation", { ...base, action: "created" })).toMatchObject({ action: "seen", installationId: 5, account: { id: 900, login: "x-corp", type: "Organization" }, sender: { login: "contractor" } });
    expect(parseInstallationEvent("installation", { ...base, action: "deleted" })?.action).toBe("deleted");
    expect(parseInstallationEvent("installation", { ...base, action: "suspend" })?.suspendedAt).toBeInstanceOf(Date);
    expect(parseInstallationEvent("installation", { ...base, action: "unsuspend" })).toMatchObject({ action: "unsuspend", suspendedAt: null });
    expect(parseInstallationEvent("installation_repositories", { ...base, action: "added" })?.action).toBe("seen");
    expect(parseInstallationEvent("pull_request", base)).toBeNull();
    expect(parseInstallationEvent("installation", { installation: { id: 5 } })).toBeNull();
    expect(webhookInstallationId(base)).toBe(5);
    expect(webhookInstallationId({ installation: { id: "5" } })).toBeNull();
  });
});
