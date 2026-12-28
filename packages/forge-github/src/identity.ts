/**
 * Proving a GitHub identity with a GitHub App's user authorization (the OAuth web flow every App
 * has). Hosted Gustwork uses it to start a trial (HALL-56) and, for HALL-50, to claim an
 * installation: the person is sent to GitHub, signs in there, and GitHub sends the browser back
 * with a one-time `code` that only the App's client secret can exchange. What comes back is the
 * person's GitHub user id and login; the user token is used once and revoked, never stored.
 *
 * `state` ties the round trip to the person who started it. Generating, storing and checking it
 * is the caller's job (it must be single-use and bound to the organization and the signed-in user).
 */

import { ipAllowListRefusal } from "@gustwork/core";

export interface GitHubOAuthApp {
  clientId: string;
  clientSecret: string;
  /** https://github.com, or a GitHub Enterprise Server URL. */
  web?: string;
  /** https://api.github.com, or `<web>/api/v3`. */
  api?: string;
  fetch?: typeof fetch;
}

export interface GitHubUser {
  /** GitHub's numeric id. Stable: a login can be renamed and then taken by someone else. */
  id: number;
  login: string;
}

/** Why GitHub didn't prove an identity, in words for the person. */
export class GitHubIdentityError extends Error {}

/** The organization's IP allow list keeps Gustwork out, so GitHub won't say whether the person administers it. */
export class GitHubKeptOutError extends GitHubIdentityError {}

const strip = (u: string) => u.replace(/\/+$/, "");

/** Where to send the browser: GitHub's sign-in and "Authorize <App>" page. */
export function githubAuthorizeUrl(app: Pick<GitHubOAuthApp, "clientId" | "web">, opts: { redirectUri: string; state: string }): string {
  const url = new URL(`${strip(app.web ?? "https://github.com")}/login/oauth/authorize`);
  url.searchParams.set("client_id", app.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("state", opts.state);
  // Someone without a GitHub account has nothing to prove; don't offer to make one mid-flow.
  url.searchParams.set("allow_signup", "false");
  return url.toString();
}

/**
 * Exchanges the `code` GitHub sent back for the person's GitHub account. `redirectUri` must be
 * the one the authorize URL used. Throws GitHubIdentityError when GitHub refuses (an expired or
 * reused code, a denied authorization).
 */
export async function githubUserFromCode(app: GitHubOAuthApp, opts: { code: string; redirectUri: string }): Promise<GitHubUser> {
  return withGitHubUser(app, opts, async (user) => user);
}

/**
 * Like `githubUserFromCode`, and runs `use` with the person's user token before it is revoked:
 * HALL-50 asks GitHub, as that person, whether they administer the account an installation is on
 * (`githubAccountAdmin`). The token never leaves `use`.
 */
export async function withGitHubUser<T>(app: GitHubOAuthApp, opts: { code: string; redirectUri: string }, use: (user: GitHubUser, token: string) => Promise<T>): Promise<T> {
  const f = app.fetch ?? fetch;
  const web = strip(app.web ?? "https://github.com");
  const api = strip(app.api ?? "https://api.github.com");
  if (!opts.code || opts.code.length > 200) throw new GitHubIdentityError("GitHub didn't send back a sign-in code. Try again.");
  const res = await f(`${web}/login/oauth/access_token`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ client_id: app.clientId, client_secret: app.clientSecret, code: opts.code, redirect_uri: opts.redirectUri }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
  if (!res.ok || !body.access_token) {
    throw new GitHubIdentityError(body.error === "bad_verification_code" ? "That GitHub sign-in expired or was already used. Try again." : `GitHub didn't confirm your account${body.error_description ? `: ${body.error_description}` : "."}`);
  }
  const token = body.access_token;
  try {
    const me = await f(`${api}/user`, { headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" } });
    if (!me.ok) throw new GitHubIdentityError(`GitHub didn't say who you are (${me.status}). Try again.`);
    const user = (await me.json()) as { id?: unknown; login?: unknown; type?: unknown };
    if (typeof user.id !== "number" || !Number.isSafeInteger(user.id) || user.id <= 0 || typeof user.login !== "string" || !user.login) {
      throw new GitHubIdentityError("GitHub sent back an account Gustwork can't read. Try again.");
    }
    if (user.type && user.type !== "User") throw new GitHubIdentityError("Sign in to GitHub as a person, not a bot or an organization.");
    return await use({ id: user.id, login: user.login }, token);
  } finally {
    // The token proved who the person is; nothing else may use it.
    await f(`${api}/applications/${encodeURIComponent(app.clientId)}/token`, {
      method: "DELETE",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}`,
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
      },
      body: JSON.stringify({ access_token: token }),
    }).catch(() => undefined);
  }
}

/** The GitHub account a GitHub App is installed on. */
export interface InstallationAccount {
  id: number;
  login: string;
  type: "User" | "Organization";
}

/**
 * Whether `user` administers `account` (rule 3 of docs/hosted.md section 2): it is their own user
 * account, or an organization where GitHub says, for `GET /user/memberships/orgs/{org}` asked with
 * their own user token, `role: admin` and `state: active`. Being a member, an outside
 * collaborator, the admin of one repository, or the person who installed the App is not enough.
 * Anything GitHub doesn't answer plainly is `false`: fail closed. The one exception is an
 * organization whose IP allow list keeps Gustwork out: that throws a GitHubKeptOutError which says
 * so, because "not an admin" would send the person looking in the wrong place.
 *
 * `fallback`, when given, is asked only when the user token can't read the membership (403): it
 * should ask `GET /orgs/{org}/memberships/{username}` with an installation token, which needs the
 * App's "Members: read" permission.
 */
export async function githubAccountAdmin(
  app: Pick<GitHubOAuthApp, "api" | "fetch">,
  token: string,
  user: GitHubUser,
  account: InstallationAccount,
  fallback?: (org: string, login: string) => Promise<{ role?: unknown; state?: unknown } | null>,
): Promise<boolean> {
  if (account.type === "User") return account.id === user.id;
  if (account.type !== "Organization" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(account.login)) return false;
  const f = app.fetch ?? fetch;
  const api = strip(app.api ?? "https://api.github.com");
  const res = await f(`${api}/user/memberships/orgs/${encodeURIComponent(account.login)}`, {
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
  });
  type Membership = { role?: unknown; state?: unknown; organization?: { id?: unknown } };
  let m: Membership | null = null;
  if (res.ok) {
    const body = (await res.json().catch(() => null)) as Membership | null;
    // The organization must be the installation's own, not one that took over its old login.
    if (body?.organization?.id !== undefined && body.organization.id !== account.id) return false;
    m = body;
  } else if (res.status === 403) {
    // Turned away by the organization's IP allow list: that says nothing about the person.
    const keptOut = ipAllowListRefusal(await res.text().catch(() => ""));
    m = fallback ? await fallback(account.login, user.login).catch(() => null) : null;
    if (!m && keptOut) throw new GitHubKeptOutError(keptOut);
  }
  return m?.role === "admin" && m?.state === "active";
}

/**
 * The installations of this GitHub App that the person can reach (`GET /user/installations`,
 * asked with their own user token: GitHub lists only the App's own). Reaching one says nothing
 * about who administers its account: check each with `githubAccountAdmin`. At most `max`.
 */
export async function githubUserInstallations(app: Pick<GitHubOAuthApp, "api" | "fetch">, token: string, max = 300): Promise<{ id: number; account: InstallationAccount }[]> {
  const f = app.fetch ?? fetch;
  const api = strip(app.api ?? "https://api.github.com");
  const out: { id: number; account: InstallationAccount }[] = [];
  for (let page = 1; out.length < max; page++) {
    const res = await f(`${api}/user/installations?per_page=100&page=${page}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
    });
    if (!res.ok) throw new GitHubIdentityError(`GitHub didn't list your installations of the App (${res.status}). Try again.`);
    const body = (await res.json().catch(() => null)) as { installations?: { id?: unknown; account?: { id?: unknown; login?: unknown; type?: unknown } | null }[] } | null;
    const batch = Array.isArray(body?.installations) ? body.installations : [];
    for (const i of batch) {
      const a = i.account;
      if (typeof i.id !== "number" || !Number.isSafeInteger(i.id) || i.id <= 0 || !a || typeof a.id !== "number" || typeof a.login !== "string") continue;
      if (a.type !== "User" && a.type !== "Organization") continue;
      out.push({ id: i.id, account: { id: a.id, login: a.login, type: a.type } });
    }
    if (batch.length < 100) break;
  }
  return out.slice(0, max);
}
