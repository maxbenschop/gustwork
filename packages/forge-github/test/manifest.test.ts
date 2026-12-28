import { RepoUnreachable } from "@gustwork/core";
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { APP_EVENTS, APP_PERMISSIONS, GitHubApp, ISSUE_PERMISSIONS, POLL_PERMISSIONS, READ_ONLY_PERMISSIONS, TOKEN_PERMISSIONS, unreachableFromGitHub, likelyUnreachableFromGitHub, nonPublicAddress, appCreationUrl, appManifest, convertManifestCode, githubUrls, installAppUrl, installedRepositories, manifestFormHtml, resolveGitHub } from "../src/index";

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });

describe("GitHub URLs", () => {
  it("defaults to github.com", () => {
    expect(githubUrls("")).toEqual({ web: "https://github.com", api: "https://api.github.com" });
    expect(githubUrls("https://github.com/")).toEqual({ web: "https://github.com", api: "https://api.github.com" });
  });

  it("derives the API of GitHub Enterprise Server", () => {
    expect(githubUrls("ghe.acme.com/")).toEqual({ web: "https://ghe.acme.com", api: "https://ghe.acme.com/api/v3" });
    expect(() => githubUrls("ftp://ghe")).toThrow(/https/);
  });

  it("creates the App on the account or an organization", () => {
    const gh = githubUrls();
    expect(appCreationUrl(gh, "", "s1")).toBe("https://github.com/settings/apps/new?state=s1");
    expect(appCreationUrl(gh, "acme")).toBe("https://github.com/organizations/acme/settings/apps/new");
    expect(() => appCreationUrl(gh, "../evil")).toThrow(/organization name/);
    expect(installAppUrl("https://github.com/apps/gustwork-1/")).toBe("https://github.com/apps/gustwork-1/installations/new");
  });
});

describe("manifest", () => {
  it("asks for what installation tokens use, and points back at Gustwork", () => {
    const m = appManifest({ gustworkUrl: "https://gustwork.acme.com/", name: "Gustwork 1a2b" });
    expect(m.default_permissions).toEqual(APP_PERMISSIONS);
    // Every permission a token asks for is one the App has.
    for (const perms of [TOKEN_PERMISSIONS, READ_ONLY_PERMISSIONS, ISSUE_PERMISSIONS, POLL_PERMISSIONS]) {
      for (const [k, v] of Object.entries(perms)) expect([v, "write"]).toContain((APP_PERMISSIONS as Record<string, string>)[k]);
    }
    expect(m.public).toBe(false);
    expect(m.redirect_url).toBe("https://gustwork.acme.com/admin/setup/github/callback");
    expect(m.setup_url).toBe("https://gustwork.acme.com/admin/setup/github/installed");
    expect(m.callback_urls).toEqual(["https://gustwork.acme.com/auth/github/callback"]);
  });

  it("subscribes the webhook receiver when GitHub can reach Gustwork, and leaves webhooks off otherwise", () => {
    const m = appManifest({ gustworkUrl: "https://gustwork.acme.com", name: "Gustwork" });
    expect(m.hook_attributes).toEqual({ url: "https://gustwork.acme.com/api/webhooks/github", active: true });
    expect(m.default_events).toEqual([...APP_EVENTS]);
    for (const local of ["http://localhost:3000", "http://127.0.0.1:3000", "http://10.0.0.5", "http://192.168.1.2:3000", "http://gustwork.internal", "http://[::1]:3000"]) {
      const l = appManifest({ gustworkUrl: local, name: "Gustwork" });
      expect(l.hook_attributes, local).toBeUndefined();
      expect(l.default_events, local).toEqual([]);
    }
    expect(unreachableFromGitHub("https://172.20.0.1")).toBe(true);
    expect(unreachableFromGitHub("https://172.32.0.1")).toBe(false);
    expect(appManifest({ gustworkUrl: "https://gustwork.corp.acme.com", name: "Gustwork", webhook: false }).hook_attributes).toBeUndefined();
  });

  it("knows the addresses GitHub can't connect to (HALL-157)", () => {
    for (const a of ["10.1.2.3", "127.0.0.1", "100.64.0.1", "100.101.102.103", "100.127.255.255", "169.254.1.1", "172.16.0.1", "192.168.0.1", "0.0.0.0", "::1", "::", "fd7a:115c:a1e0::1", "fe80::1", "::ffff:192.168.1.1"]) expect(nonPublicAddress(a), a).toBe(true);
    for (const a of ["100.63.255.255", "100.128.0.1", "8.8.8.8", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8", "gustwork.acme.com"]) expect(nonPublicAddress(a), a).toBe(false);
    expect(unreachableFromGitHub("https://100.101.102.103:4443")).toBe(true);
    expect(unreachableFromGitHub("https://[fd7a:115c:a1e0::1]")).toBe(true);
    expect(unreachableFromGitHub("https://nas.home.arpa")).toBe(true);
  });

  it("guesses from DNS too when the App is created: VPN, Tailscale and split-horizon names start by polling (HALL-157)", async () => {
    const dns = (answers: Record<string, string[]>) => async (host: string) => {
      if (!answers[host]) throw new Error("ENOTFOUND");
      return answers[host]!;
    };
    const lookup = dns({ "gustwork.corp.acme.com": ["10.20.0.4"], "gustwork.acme.com": ["203.0.113.9"], "split.acme.com": ["192.168.1.4", "fd00::4"], "mixed.acme.com": ["10.0.0.1", "203.0.113.9"] });
    expect(await likelyUnreachableFromGitHub("https://box.tail1234.ts.net:4443", lookup)).toBe(true);
    expect(await likelyUnreachableFromGitHub("https://gustwork.corp.acme.com", lookup)).toBe(true);
    expect(await likelyUnreachableFromGitHub("https://split.acme.com", lookup)).toBe(true);
    expect(await likelyUnreachableFromGitHub("http://localhost:3000", lookup)).toBe(true);
    expect(await likelyUnreachableFromGitHub("https://gustwork.acme.com", lookup)).toBe(false);
    expect(await likelyUnreachableFromGitHub("https://mixed.acme.com", lookup)).toBe(false);
    // Can't look it up here: the name decides, and polling covers a wrong guess.
    expect(await likelyUnreachableFromGitHub("https://unknown.acme.com", lookup)).toBe(false);
    // "Add webhook" goes by the name alone, so Tailscale Funnel still works.
    expect(unreachableFromGitHub("https://box.tail1234.ts.net")).toBe(false);
  });

  it("escapes the manifest in the auto-submitting form", () => {
    const html = manifestFormHtml("https://github.com/settings/apps/new?state=a&b", { name: '"><script>x</script>' }, "<b>");
    expect(html).not.toContain("<script>x");
    expect(html).toContain("state=a&amp;b");
    expect(html).toContain("&lt;b&gt;");
    expect(html).toContain("<script>document");
    expect(manifestFormHtml("https://github.com/x", {}, "n", "abc=")).toContain('<script nonce="abc=">document');
  });
});

describe("convertManifestCode", () => {
  it("returns the App's credentials", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      return json(201, { id: 9, slug: "gustwork-1", name: "Gustwork 1", html_url: "https://github.com/apps/gustwork-1", owner: { login: "acme" }, client_id: "Iv1", client_secret: "cs", pem, webhook_secret: "wh" });
    }) as typeof fetch;
    const app = await convertManifestCode("abc123", githubUrls("ghe.acme.com"), fetchImpl);
    expect(calls).toEqual(["POST https://ghe.acme.com/api/v3/app-manifests/abc123/conversions"]);
    expect(app).toMatchObject({ id: 9, slug: "gustwork-1", owner: "acme", privateKey: pem, webhookSecret: "wh", clientSecret: "cs" });
  });

  it("says what to do when the code expired", async () => {
    const fetchImpl = (async () => json(404, {})) as unknown as typeof fetch;
    await expect(convertManifestCode("abc", undefined, fetchImpl)).rejects.toThrow(/expired.*Start again/);
    await expect(convertManifestCode("a/../b", undefined, fetchImpl)).rejects.toThrow(/invalid code/);
  });
});

describe("installedRepositories", () => {
  it("lists every installation's repositories with read-only tokens", async () => {
    const calls: { path: string; auth: string; body?: unknown }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const path = url.replace("https://api.github.com", "");
      calls.push({ path, auth: String((init.headers as Record<string, string>).authorization), body: init.body ? JSON.parse(String(init.body)) : undefined });
      if (path.startsWith("/app/installations?")) return json(200, [{ id: 1 }, { id: 2 }]);
      if (path === "/app/installations/1/access_tokens") return json(201, { token: "t1" });
      if (path === "/app/installations/2/access_tokens") return json(201, { token: "t2" });
      if (path.startsWith("/installation/repositories")) {
        const t = String((init.headers as Record<string, string>).authorization);
        return json(200, { repositories: t === "token t1" ? [{ full_name: "acme/web", default_branch: "main", private: true }] : [{ full_name: "acme/api", default_branch: "trunk", private: false }] });
      }
      return json(404, {});
    }) as typeof fetch;
    const app = new GitHubApp({ appId: "9", privateKey: pem, fetch: fetchImpl });
    expect(await installedRepositories(app)).toEqual([
      { fullName: "acme/api", defaultBranch: "trunk", private: false },
      { fullName: "acme/web", defaultBranch: "main", private: true },
    ]);
    expect(calls.find((c) => c.path === "/app/installations/1/access_tokens")?.body).toEqual({ permissions: { metadata: "read" } });
    expect(calls[0]!.auth).toMatch(/^Bearer /);
  });

  it("says when an organization's IP allow list is why they can't be listed or read, without calling them lost", async () => {
    const message = "Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled, and your IP address is not permitted to access this resource.";
    const fetchImpl = (async (url: string) => {
      const path = url.replace("https://api.github.com", "");
      if (path.startsWith("/app/installations?")) return json(200, [{ id: 1 }]);
      if (path === "/app/installations/1/access_tokens") return json(201, { token: "t1" });
      return json(403, { message });
    }) as typeof fetch;
    const app = new GitHubApp({ appId: "9", privateKey: pem, fetch: fetchImpl });
    const refused = /^GitHub turned Gustwork away: the acme organization has an IP allow list/;
    await expect(installedRepositories(app)).rejects.toThrow(refused);
    await expect(app.reachableRepos()).rejects.toThrow(refused);
    // What polling reads with. It skips a repository the App can't reach and forgets the time it covered; this one it reads again.
    const polled = app.request("GET", "/repos/acme/api/pulls?state=open", undefined, "t1");
    await expect(polled).rejects.toThrow(refused);
    await expect(polled).rejects.not.toBeInstanceOf(RepoUnreachable);
  });
});

describe("resolveGitHub", () => {
  const stored = { appId: "7", privateKey: pem, webUrl: "https://ghe.acme.com", apiUrl: "https://ghe.acme.com/api/v3" };
  const read = () => pem;

  it("prefers the App from .env, then the stored App, then a token", () => {
    expect(resolveGitHub({ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: pem, GITHUB_TOKEN: "x" }, read, stored)).toMatchObject({ kind: "app", source: "env" });
    expect(resolveGitHub({ GITHUB_TOKEN: "x" }, read, stored)).toMatchObject({ kind: "app", source: "database", urls: { web: "https://ghe.acme.com" } });
    expect(resolveGitHub({ GITHUB_TOKEN: "x" }, read, null)).toMatchObject({ kind: "token" });
    expect(resolveGitHub({}, read, null)).toBeNull();
  });

  it("narrows tokens the same way for the stored App as for the App in .env", () => {
    const spy = vi.spyOn(GitHubApp.prototype, "session");
    const conn = resolveGitHub({}, read, stored)!;
    conn.auth();
    conn.auth({ readOnly: true });
    conn.auth({ issues: true });
    expect(spy.mock.calls.map((c) => c[0])).toEqual([TOKEN_PERMISSIONS, READ_ONLY_PERMISSIONS, ISSUE_PERMISSIONS]);
    spy.mockRestore();
  });

  it("reuses one App per key so installation lookups stay cached", () => {
    const cache = new Map();
    const a = resolveGitHub({}, read, stored, cache)!.app;
    const b = resolveGitHub({}, read, stored, cache)!.app;
    expect(a).toBe(b);
  });
});
