import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { ipAllowListRefusal, RepoUnreachable } from "@gustwork/core";

/** Where GitHub API tokens come from. Tokens are per repository so an App can scope them. */
export interface GitHubAuth {
  readonly kind: "app" | "token";
  token(repo: string): Promise<string>;
  /** Forget a token GitHub rejected, so the next `token` call fetches a fresh one. */
  invalidate(repo: string): void;
  /** The login GitHub shows on what an App posts (`<slug>[bot]`). Token auth leaves it out: the forge asks `/user`. */
  botLogin?(): Promise<string>;
}

/** A personal access token: one long-lived credential for everything. For development only. */
export class TokenAuth implements GitHubAuth {
  readonly kind = "token";
  constructor(private value: string) {}
  async token() {
    return this.value;
  }
  invalidate() {}
}

export interface GitHubAppOptions {
  appId: string;
  /** PEM. Literal `\n` sequences are accepted, so it fits on one line in `.env`. */
  privateKey: string;
  api?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Permissions every installation token asks for: no more than the engine uses. */
export const TOKEN_PERMISSIONS = { contents: "write", pull_requests: "write", checks: "read", statuses: "read", actions: "read", metadata: "read" } as const;
/**
 * Permissions a token asks for that older installations may not have accepted yet: `statuses`, for
 * CI that reports through the commit status API (#169), and `actions`, for the logs of failed
 * GitHub Actions jobs (#176) and for which workflows ran on a commit (gustwork#381).
 * GitHub refuses to mint a token asking for one the installation lacks,
 * so `mint` asks again with only the ones it has accepted rather than failing the run.
 */
export const OPTIONAL_PERMISSIONS: readonly string[] = ["statuses", "actions"];
/** How long to remember which optional permissions an installation has accepted, before asking for all again. */
const OPTIONAL_REFUSED_MS = 60 * 60_000;
/** For indexing docs: read file contents, nothing else. */
export const READ_ONLY_PERMISSIONS = { contents: "read", metadata: "read" } as const;
/**
 * For commenting on issues started from GitHub, nothing else. Kept out of TOKEN_PERMISSIONS: GitHub
 * refuses to mint a token asking for a permission the installation lacks, and installations that never
 * accepted Issues would then fail every run.
 */
export const ISSUE_PERMISSIONS = { issues: "write", metadata: "read" } as const;
/** For answering `/gustwork fix` comments on pull requests, nothing else: GitHub takes comments and reactions there with this one. */
export const PULL_REQUEST_COMMENT_PERMISSIONS = { pull_requests: "write", metadata: "read" } as const;
/** For polling GitHub when webhooks can't arrive (HALL-148): reading pull requests, issues and their comments. */
export const POLL_PERMISSIONS = { pull_requests: "read", issues: "read", metadata: "read" } as const;
export type TokenPermissions = Readonly<Record<string, "read" | "write">>;

/** The installation ids a run may mint tokens from (hosted: its organization's claimed, unsuspended installations). */
export type InstallationScope = () => Promise<readonly number[]>;

/** Re-mint this long before GitHub's expiry (tokens last one hour), so a token never expires mid-request. */
const REFRESH_MARGIN_MS = 5 * 60_000;

/**
 * A GitHub App. It signs short JWTs with its private key and exchanges them
 * for installation tokens. Use `session()` once per run: each session mints
 * its own tokens, scoped to the one repository it is asked about.
 */
export class GitHubApp {
  private key: KeyObject;
  private api: string;
  private fetchImpl: typeof fetch;
  private now: () => number;
  private installations = new Map<string, Promise<number>>();
  private slug?: Promise<string>;
  /** Installations that refused some OPTIONAL_PERMISSIONS: the ones they do have, and until when to ask for no others. */
  private refusedOptional = new Map<number, { until: number; granted: ReadonlySet<string> }>();

  constructor(private opts: GitHubAppOptions) {
    this.key = createPrivateKey(opts.privateKey.replace(/\\n/g, "\n"));
    this.api = (opts.api ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  /**
   * A fresh token cache for one run. Tokens get `permissions` (by default, what the engine needs).
   * With `installations` (hosted, HALL-50), a token is minted only from an installation in that
   * list, asked again for every mint: the run's organization's own installations.
   */
  session(permissions: TokenPermissions = TOKEN_PERMISSIONS, installations?: InstallationScope): GitHubAuth {
    return new InstallationTokens(this, this.now, permissions, installations);
  }

  /** RS256 JWT for the App itself, valid ten minutes (backdated a minute for clock drift). */
  jwt(): string {
    const iat = Math.floor(this.now() / 1000) - 60;
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const unsigned = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({ iat, exp: iat + 600, iss: this.opts.appId })}`;
    const sig = createSign("RSA-SHA256").update(unsigned).sign(this.key).toString("base64url");
    return `${unsigned}.${sig}`;
  }

  /** The App's bot login, `<slug>[bot]`: the author of every review and comment the App posts. */
  botLogin(): Promise<string> {
    if (!this.slug) {
      const p = (this.call("GET", "/app") as Promise<{ slug: string }>).then((r) => `${r.slug}[bot]`);
      p.catch(() => this.slug === p && (this.slug = undefined));
      this.slug = p;
    }
    return this.slug;
  }

  /**
   * Every repository the App's installations can read, with its default branch: what the
   * code search may index (#71). Reads with metadata-only tokens. Disabled repositories are left out;
   * archived ones are marked, so their index is kept for its retention and then deleted (docs/data.md).
   */
  async reachableRepos(scope?: InstallationScope): Promise<{ repo: string; defaultBranch: string; archived?: boolean }[]> {
    const out: { repo: string; defaultBranch: string; archived?: boolean }[] = [];
    // Scoped (hosted): only the organization's own installations, never a listing of everyone's.
    const scoped = scope ? (await scope()).map((id) => ({ id, suspended_at: null })) : null;
    for (let page = 1; page <= 50; page++) {
      const installations = scoped ?? ((await this.call("GET", `/app/installations?per_page=100&page=${page}`)) as { id: number; suspended_at?: string | null }[]);
      for (const inst of installations) {
        if (inst.suspended_at) continue;
        const { token } = (await this.call("POST", `/app/installations/${inst.id}/access_tokens`, { permissions: { metadata: "read" } })) as { token: string };
        for (let p = 1; p <= 100; p++) {
          const res = await this.fetchImpl(`${this.api}/installation/repositories?per_page=100&page=${p}`, {
            headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
          });
          if (!res.ok) throw refusal("GitHub GET /installation/repositories failed", res.status, (await res.text()).slice(0, 300));
          const body = (await res.json()) as { repositories: { full_name: string; default_branch?: string; archived?: boolean; disabled?: boolean }[] };
          for (const r of body.repositories) if (!r.disabled) out.push({ repo: r.full_name, defaultBranch: r.default_branch ?? "main", ...(r.archived ? { archived: true } : {}) });
          if (body.repositories.length < 100) break;
        }
      }
      if (scoped || installations.length < 100) break;
    }
    return out;
  }

  /**
   * Mints an installation token that can reach `repo` and nothing else. With `scope`, only from an
   * installation it lists: the App's installation on `repo` must be one of them.
   */
  async mint(repo: string, permissions: TokenPermissions = TOKEN_PERMISSIONS, scope?: InstallationScope): Promise<{ token: string; expiresAt: number; installation: number }> {
    const installation = scope ? await this.installationIn(repo, scope) : await this.installationFor(repo);
    const name = repo.split("/")[1]!;
    const optional = Object.keys(permissions).filter((k) => OPTIONAL_PERMISSIONS.includes(k));
    /** `permissions` without the optional ones the installation hasn't accepted. */
    const narrowed = (granted: ReadonlySet<string>): TokenPermissions => Object.fromEntries(Object.entries(permissions).filter(([k]) => !optional.includes(k) || granted.has(k)));
    const refused = this.refusedOptional.get(installation);
    const ask = (p: TokenPermissions) =>
      this.call("POST", `/app/installations/${installation}/access_tokens`, { repositories: [name], permissions: p }) as Promise<{ token: string; expires_at: string }>;
    let res: { token: string; expires_at: string };
    if (optional.length && refused && refused.until > this.now()) res = await ask(narrowed(refused.granted));
    else {
      try {
        res = await ask(permissions);
      } catch (err) {
        // An installation that hasn't accepted a permission added later: work without it.
        if (!(err instanceof PermissionsNotGranted) || !optional.length) throw err;
        const granted = await this.grantedOptional(installation);
        this.refusedOptional.set(installation, { until: this.now() + OPTIONAL_REFUSED_MS, granted });
        res = await ask(narrowed(granted));
      }
    }
    return { token: res.token, expiresAt: Date.parse(res.expires_at), installation };
  }

  /**
   * The OPTIONAL_PERMISSIONS an installation has accepted, so refusing one doesn't cost a run the
   * others. None when GitHub won't say: the run then works on the required permissions alone.
   */
  private async grantedOptional(installation: number): Promise<ReadonlySet<string>> {
    try {
      const { permissions = {} } = (await this.call("GET", `/app/installations/${installation}`)) as { permissions?: Record<string, string> };
      return new Set(OPTIONAL_PERMISSIONS.filter((k) => permissions[k] === "read" || permissions[k] === "write"));
    } catch {
      return new Set();
    }
  }

  /**
   * The App's installation on `repo`, when it is one `scope` lists; else RepoUnreachable. GitHub
   * says which installation covers the repository; `scope` (the organization's own claimed
   * installations, read fresh) says whether this organization may use it.
   */
  async installationIn(repo: string, scope: InstallationScope): Promise<number> {
    const cached = this.installations.get(repo);
    let [installation, allowed] = await Promise.all([this.installationFor(repo), scope()]);
    // GitHub's answer is cached for the process; it goes stale when the account reinstalls the App
    // (a new installation id) or the repository moves. Ask GitHub once more before refusing.
    if (!allowed.includes(installation) && cached && this.installations.get(repo) === cached) {
      this.installations.delete(repo);
      installation = await this.installationFor(repo);
    }
    if (!allowed.includes(installation)) {
      throw new RepoUnreachable(repo, `${repo} isn't covered by a GitHub App installation this organization has connected. Connect GitHub for its owner under Admin → Setup.`);
    }
    return installation;
  }

  /** Which installation of the App covers `repo` (GitHub's answer, cached while it succeeds). */
  installationFor(repo: string): Promise<number> {
    let p = this.installations.get(repo);
    if (!p) {
      p = (this.call("GET", `/repos/${repo}/installation`) as Promise<{ id: number }>).then((r) => r.id);
      // Don't cache failures: the App may be installed a minute from now.
      p.catch(() => this.installations.delete(repo));
      this.installations.set(repo, p);
    }
    return p;
  }

  /** A GitHub API call as the App (JWT), or with an installation token when one is given. */
  request(method: string, path: string, body?: unknown, token?: string): Promise<unknown> {
    return this.call(method, path, body, token);
  }

  private async call(method: string, path: string, body?: unknown, token?: string): Promise<unknown> {
    const res = await this.fetchImpl(`${this.api}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: token ? `token ${token}` : `Bearer ${this.jwt()}`,
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 404 && path.endsWith("/installation")) {
      const repo = path.split("/").slice(2, 4).join("/");
      throw new RepoUnreachable(repo, `The Gustwork GitHub App is not installed on ${repo}. Install it on that repository first.`);
    }
    // An installation that no longer includes the repository won't mint a token for it.
    if (res.status === 422 && path.endsWith("/access_tokens") && body && typeof body === "object" && "repositories" in body) {
      const [name] = (body as { repositories: string[] }).repositories;
      const text = (await res.text()).slice(0, 300);
      // "The permissions requested are not granted to this installation."
      if (/permission/i.test(text)) throw new PermissionsNotGranted(`GitHub App ${method} ${path} failed: 422 ${text}`);
      throw new RepoUnreachable(name ?? "", `The Gustwork GitHub App can't reach the repository ${name}: ${text}`);
    }
    if (!res.ok) throw refusal(`GitHub App ${method} ${path} failed`, res.status, (await res.text()).slice(0, 500));
    return res.json();
  }
}

/**
 * The error for an answer that isn't OK. An IP allow list is a plain error too, not RepoUnreachable: polling skips a
 * repository the App can't reach, and has to read this one again once the address is on the list.
 */
const refusal = (what: string, status: number, text: string) => new Error((status === 403 && ipAllowListRefusal(text)) || `${what}: ${status} ${text}`);

/** GitHub refused to mint a token: the installation hasn't accepted a permission it asked for. */
export class PermissionsNotGranted extends Error {}

class InstallationTokens implements GitHubAuth {
  readonly kind = "app";
  private tokens = new Map<string, Promise<{ token: string; expiresAt: number; installation: number }>>();

  constructor(
    private app: GitHubApp,
    private now: () => number,
    private permissions: TokenPermissions,
    private scope?: InstallationScope,
  ) {}

  async token(repo: string): Promise<string> {
    const cached = this.tokens.get(repo);
    if (cached) {
      const t = await cached.catch(() => undefined);
      // Scoped: one cache may serve several organizations (a worker's long-lived forge), so a
      // cached token is handed out only while the asking organization still holds its installation.
      // A token from an installation the organization doesn't hold (anymore) is dropped, and `mint`
      // below decides afresh: it may be a reinstall the organization has since claimed.
      const inScope = !t || !this.scope || (await this.scope()).includes(t.installation);
      if (t && inScope && t.expiresAt - this.now() > REFRESH_MARGIN_MS) return t.token;
      if (!inScope && this.tokens.get(repo) === cached) this.tokens.delete(repo);
      if (this.tokens.get(repo) !== cached) return this.token(repo); // someone else is re-minting
    }
    const minted = this.app.mint(repo, this.permissions, this.scope);
    this.tokens.set(repo, minted);
    minted.catch(() => this.tokens.get(repo) === minted && this.tokens.delete(repo));
    return (await minted).token;
  }

  invalidate(repo: string) {
    this.tokens.delete(repo);
  }

  botLogin() {
    return this.app.botLogin();
  }
}

/** An App created from the setup checklist, as stored (decrypted) in the database. */
export interface StoredGitHubApp {
  appId: string;
  privateKey: string;
  webUrl: string;
  apiUrl: string;
}

export interface GitHubConnection {
  kind: "app" | "token";
  /** Where the credentials came from, for messages: `.env` or the setup checklist. */
  source: "env" | "database";
  urls: { web?: string; api?: string };
  /** The App itself, when there is one (to list installations). */
  app?: GitHubApp;
  /** Credentials for one run: read-only, for issue comments only, or (default) for pushing and pull requests. */
  auth: (opts?: AuthOptions) => GitHubAuth;
}

export interface AuthOptions {
  readOnly?: boolean;
  issues?: boolean;
  /** Comment on pull requests, nothing else (PULL_REQUEST_COMMENT_PERMISSIONS). */
  prComments?: boolean;
  /** Read pull requests, issues and comments, to poll for what a webhook would have said (POLL_PERMISSIONS). */
  poll?: boolean;
  /** Hosted: mint only from these installations (see `GitHubApp.session`). */
  installations?: InstallationScope;
}

const permissionsFor = (opts?: AuthOptions) => (opts?.issues ? ISSUE_PERMISSIONS : opts?.prComments ? PULL_REQUEST_COMMENT_PERMISSIONS : opts?.poll ? POLL_PERMISSIONS : opts?.readOnly ? READ_ONLY_PERMISSIONS : TOKEN_PERMISSIONS);

/**
 * How Gustwork reaches GitHub, in order: the App from `.env` (`GITHUB_APP_ID`), the App
 * created from the setup checklist (`stored`), then a personal token (`GITHUB_TOKEN`,
 * development only). Null when none is configured.
 */
export function resolveGitHub(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string,
  stored: StoredGitHubApp | null,
  cache?: Map<string, GitHubApp>,
): GitHubConnection | null {
  const envUrls = { api: env.GITHUB_API_URL || undefined, web: env.GITHUB_URL || undefined };
  const appFor = (appId: string, privateKey: string, api?: string) => {
    const key = `${appId}|${api ?? ""}|${privateKey.length}|${privateKey.slice(-64)}`;
    let app = cache?.get(key);
    if (!app) {
      app = new GitHubApp({ appId, privateKey, api });
      cache?.set(key, app);
    }
    return app;
  };
  if (env.GITHUB_APP_ID) {
    const privateKey = env.GITHUB_APP_PRIVATE_KEY || (env.GITHUB_APP_PRIVATE_KEY_PATH ? readFile(env.GITHUB_APP_PRIVATE_KEY_PATH) : "");
    if (!privateKey) throw new Error("GITHUB_APP_ID is set but GITHUB_APP_PRIVATE_KEY and GITHUB_APP_PRIVATE_KEY_PATH are not");
    const app = appFor(env.GITHUB_APP_ID, privateKey, envUrls.api);
    return { kind: "app", source: "env", urls: envUrls, app, auth: (opts) => app.session(permissionsFor(opts), opts?.installations) };
  }
  if (stored) {
    const app = appFor(stored.appId, stored.privateKey, stored.apiUrl);
    return { kind: "app", source: "database", urls: { api: stored.apiUrl, web: stored.webUrl }, app, auth: (opts) => app.session(permissionsFor(opts), opts?.installations) };
  }
  if (env.GITHUB_TOKEN) {
    const auth = new TokenAuth(env.GITHUB_TOKEN);
    return { kind: "token", source: "env", urls: envUrls, auth: () => auth };
  }
  return null;
}

/**
 * GitHub credentials from the environment. Prefers the App
 * (`GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY` or `GITHUB_APP_PRIVATE_KEY_PATH`)
 * and falls back to `GITHUB_TOKEN`. `auth()` gives one run its credentials;
 * `auth({ readOnly: true })` gives tokens that can only read, and `auth({ issues: true })` tokens that
 * can only comment on issues (the App's; a personal token can't be narrowed).
 */
export function githubAuthFromEnv(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string,
): { kind: "app" | "token"; auth: (opts?: AuthOptions) => GitHubAuth; app?: GitHubApp } {
  const c = resolveGitHub(env, readFile, null);
  if (!c) throw new Error("Connect GitHub: set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY (see README), or GITHUB_TOKEN for development");
  return { kind: c.kind, auth: c.auth, app: c.app };
}
