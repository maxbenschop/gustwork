import { describe, expect, it, vi } from "vitest";
import { GitHubIdentityError, githubAuthorizeUrl, githubUserFromCode, githubUserInstallations } from "../src/index";

const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
const app = { clientId: "Iv1.abc", clientSecret: "shh" };
const redirectUri = "https://gustwork.example/github/callback";

/** A fake GitHub: answers the token exchange, /user and the revocation, and records every call. */
function github(opts: { token?: unknown; user?: unknown; userStatus?: number } = {}) {
  const calls: { url: string; method: string; body: unknown; auth: string | null }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const headers = new Headers(init?.headers);
    calls.push({ url: u, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null, auth: headers.get("authorization") });
    if (u.endsWith("/login/oauth/access_token")) return json(200, opts.token ?? { access_token: "ghu_user" });
    if (u.endsWith("/user")) return json(opts.userStatus ?? 200, opts.user ?? { id: 42, login: "ada", type: "User" });
    if (u.includes("/applications/")) return new Response(null, { status: 204 });
    return json(404, {});
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

describe("GitHub identity proof", () => {
  it("sends the person to GitHub's authorize page with the state", () => {
    const url = new URL(githubAuthorizeUrl(app, { redirectUri, state: "acme.xyz" }));
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: "Iv1.abc", redirect_uri: redirectUri, state: "acme.xyz", allow_signup: "false" });
    expect(githubAuthorizeUrl({ ...app, web: "https://ghe.acme.com/" }, { redirectUri, state: "s" })).toMatch(/^https:\/\/ghe\.acme\.com\/login\/oauth\/authorize\?/);
  });

  it("exchanges the code for the GitHub account, then revokes the user token", async () => {
    const gh = github();
    expect(await githubUserFromCode({ ...app, fetch: gh.fetch }, { code: "c0de", redirectUri })).toEqual({ id: 42, login: "ada" });
    expect(gh.calls[0]).toMatchObject({ method: "POST", body: { client_id: "Iv1.abc", client_secret: "shh", code: "c0de", redirect_uri: redirectUri } });
    expect(gh.calls[1]).toMatchObject({ url: "https://api.github.com/user", auth: "Bearer ghu_user" });
    expect(gh.calls[2]).toMatchObject({ method: "DELETE", url: "https://api.github.com/applications/Iv1.abc/token", body: { access_token: "ghu_user" } });
  });

  it("refuses an expired or reused code", async () => {
    const gh = github({ token: { error: "bad_verification_code", error_description: "The code passed is incorrect or expired." } });
    await expect(githubUserFromCode({ ...app, fetch: gh.fetch }, { code: "old", redirectUri })).rejects.toThrow(/expired or was already used/);
    expect(gh.calls).toHaveLength(1);
  });

  it("refuses an empty code without asking GitHub", async () => {
    const gh = github();
    await expect(githubUserFromCode({ ...app, fetch: gh.fetch }, { code: "", redirectUri })).rejects.toBeInstanceOf(GitHubIdentityError);
    expect(gh.calls).toHaveLength(0);
  });

  it("refuses an account it can't read, or one that isn't a person, and still revokes the token", async () => {
    for (const user of [{ login: "ada" }, { id: "42", login: "ada" }, { id: 7, login: "acme", type: "Organization" }]) {
      const gh = github({ user });
      await expect(githubUserFromCode({ ...app, fetch: gh.fetch }, { code: "c", redirectUri })).rejects.toBeInstanceOf(GitHubIdentityError);
      expect(gh.calls.at(-1)?.method).toBe("DELETE");
    }
    const gh = github({ userStatus: 401 });
    await expect(githubUserFromCode({ ...app, fetch: gh.fetch }, { code: "c", redirectUri })).rejects.toThrow(/didn't say who you are/);
  });

  it("lists the App's installations the person can reach, page by page, skipping what it can't read", async () => {
    const urls: string[] = [];
    const page = (n: number, from: number) => Array.from({ length: n }, (_, k) => ({ id: from + k, account: { id: 1000 + from + k, login: `acct-${from + k}`, type: "Organization" } }));
    const fetch = (async (url: string, init: RequestInit) => {
      urls.push(url);
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer ghu_user");
      const p = Number(new URL(url).searchParams.get("page"));
      return new Response(JSON.stringify({ installations: p === 1 ? page(100, 1) : [...page(2, 101), { id: "x", account: null }, { id: 200, account: { id: 1, login: "bot", type: "Bot" } }] }));
    }) as typeof globalThis.fetch;
    const out = await githubUserInstallations({ fetch }, "ghu_user");
    expect(out).toHaveLength(102);
    expect(out[101]).toEqual({ id: 102, account: { id: 1102, login: "acct-102", type: "Organization" } });
    expect(urls).toEqual(["https://api.github.com/user/installations?per_page=100&page=1", "https://api.github.com/user/installations?per_page=100&page=2"]);
    expect(await githubUserInstallations({ fetch }, "ghu_user", 5)).toHaveLength(5);
    await expect(githubUserInstallations({ fetch: (async () => new Response("{}", { status: 401 })) as typeof globalThis.fetch }, "t")).rejects.toBeInstanceOf(GitHubIdentityError);
  });
});
