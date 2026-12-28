import { RepoUnreachable, retryingFetch, type RetryOptions } from "@gustwork/core";

/** A failed Bitbucket response, with its HTTP status. */
export class BitbucketError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "BitbucketError";
  }
}

const trim = (url: string) => url.replace(/\/+$/, "");

/** What both Bitbucket clients have: who to call, with which credential. */
abstract class BitbucketHttp {
  /** Where people open Bitbucket, without a trailing slash. */
  readonly web: string;
  protected fetchImpl: typeof fetch;
  protected token: string;

  constructor(web: string, token: string, fetchImpl?: typeof fetch, retry?: RetryOptions) {
    this.web = trim(web);
    this.token = token;
    // Rate limits, 5xx answers and dropped connections are retried with backoff (#175).
    this.fetchImpl = retryingFetch(fetchImpl ?? fetch, retry);
  }

  /** Where REST paths start, e.g. https://api.bitbucket.org/2.0. */
  protected abstract get api(): string;

  /** What the worker's git gateway sends upstream. */
  abstract gitAuthorization(): string;

  /** Whether a failed call about `repo` failed because the repository itself can't be reached. */
  protected abstract unreachable(repo: string, status: number, text: string): Promise<boolean>;

  /** A request to the REST API (`path` below `api`) or to any address on this Bitbucket. */
  request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const url = /^https?:\/\//.test(path) ? path : `${this.api}${path}`;
    return this.fetchImpl(url, {
      method,
      headers: { accept: "application/json", authorization: `Bearer ${this.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  /** A form upload that must succeed: how both editions commit a file through the API. */
  async form(repo: string, method: string, path: string, fields: Record<string, string>): Promise<void> {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.append(k, v);
    const url = /^https?:\/\//.test(path) ? path : `${this.api}${path}`;
    const res = await this.fetchImpl(url, { method, headers: { accept: "application/json", authorization: `Bearer ${this.token}` }, body });
    if (!res.ok) throw await this.failure(repo, res, `Bitbucket ${method} ${path.split("?")[0]}`);
    await res.body?.cancel().catch(() => {});
  }

  /** A REST call that must succeed. `repo` names the repository the call is about, for the error. */
  async json(repo: string, method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await this.request(method, path, body);
    if (!res.ok) throw await this.failure(repo, res, `Bitbucket ${method} ${path.split("?")[0]}`);
    if (res.status === 204) return null;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  async text(repo: string, path: string): Promise<string> {
    const res = await this.request("GET", path, undefined, { accept: "text/plain" });
    if (!res.ok) throw await this.failure(repo, res, `Bitbucket GET ${path.split("?")[0]}`);
    return res.text();
  }

  /** A failed response as an error a person can act on. */
  async failure(repo: string, res: Response, what: string): Promise<Error> {
    const text = (await res.text().catch(() => "")).slice(0, 500);
    if (repo && (await this.unreachable(repo, res.status, text))) {
      return new RepoUnreachable(repo, `${what} failed: ${res.status}. Gustwork's Bitbucket access token can't reach ${repo}: the repository is gone, or the token has no access to it.`);
    }
    if (res.status === 401) return new BitbucketError(401, `${what} failed: Bitbucket rejected the access token (401). It may have expired or been revoked: replace it under Admin → Setup.`);
    return new BitbucketError(res.status, `${what} failed: ${res.status} ${text}`);
  }
}

export interface BitbucketCloudOptions {
  /**
   * A workspace, project or repository access token (Bitbucket Cloud). It stays in the worker:
   * sandboxes reach git through the git gateway.
   */
  token: string;
  /** Where people open Bitbucket Cloud: https://bitbucket.org. */
  web?: string;
  /** Its REST API, https://api.bitbucket.org/2.0. Only a stand-in changes it. */
  api?: string;
  fetch?: typeof fetch;
  /** How rate limits, 5xx answers and dropped connections are retried. */
  retry?: RetryOptions;
}

/** Answers a client keeps (`BitbucketCloudClient.once`): a handful for each pull request 1,000 requests an hour can keep up with. */
const KEPT_ANSWERS = 5_000;

/**
 * Bitbucket Cloud's REST API 2.0 with one access token. A repository is
 * "workspace/repo_slug". Bitbucket Cloud answers 404 for a repository the token can't
 * see as well as for one that doesn't exist, and 403 when the token's scopes or role
 * don't cover a call.
 */
export class BitbucketCloudClient extends BitbucketHttp {
  readonly kind = "bitbucket";
  private readonly apiBase: string;
  private me?: Promise<BitbucketCloudUser>;
  private readonly kept = new Map<string, Promise<unknown>>();

  constructor(opts: BitbucketCloudOptions) {
    super(opts.web || "https://bitbucket.org", opts.token, opts.fetch, opts.retry);
    this.apiBase = trim(opts.api || "https://api.bitbucket.org/2.0");
  }

  protected get api() {
    return this.apiBase;
  }

  /** Bitbucket Cloud takes an access token as the password of the user `x-token-auth`. */
  gitAuthorization(): string {
    return `Basic ${Buffer.from(`x-token-auth:${this.token}`).toString("base64")}`;
  }

  /** "/repositories/acme/api" */
  repoPath(repo: string): string {
    const [workspace = "", slug = ""] = repo.split("/");
    return `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(slug)}`;
  }

  /**
   * Bitbucket Cloud's 404 says nothing reliable about what was missing: a pull request, a path,
   * or the repository. After one, ask for the repository itself.
   */
  protected async unreachable(repo: string, status: number): Promise<boolean> {
    if (status !== 404 && status !== 403) return false;
    const res = await this.request("GET", this.repoPath(repo));
    await res.body?.cancel().catch(() => {});
    return res.status === 404 || res.status === 403;
  }

  /** The account the token posts as: its bot user. A token without the `account` scope may never read it, so that refusal is kept as well. */
  user(): Promise<BitbucketCloudUser> {
    if (!this.me) {
      const p = this.json("", "GET", "/user") as Promise<BitbucketCloudUser>;
      p.catch((err) => this.me === p && !(err instanceof BitbucketError && err.status === 403) && (this.me = undefined));
      this.me = p;
    }
    return this.me;
  }

  /**
   * An answer that can't change while `key` stays the same, asked for once: an access token gets 1,000
   * requests an hour for all of Gustwork (gustwork#393). A failure isn't kept.
   */
  once<T>(key: string, ask: () => Promise<T>): Promise<T> {
    const answer = (this.kept.get(key) as Promise<T> | undefined) ?? ask();
    // Last in line again, so what nothing asks about any more goes first.
    this.kept.delete(key);
    this.kept.set(key, answer);
    if (this.kept.size > KEPT_ANSWERS) this.kept.delete(this.kept.keys().next().value!);
    answer.catch(() => this.kept.get(key) === answer && this.kept.delete(key));
    return answer;
  }

  /**
   * Every item of a listing, following Bitbucket Cloud's `next` link for at most `maxPages`
   * pages. A `next` on another host is never followed, so the token can't be sent elsewhere.
   */
  async all<T>(repo: string, path: string, maxPages = 10): Promise<T[]> {
    const out: T[] = [];
    let next: string | undefined = path;
    for (let page = 0; next && page < maxPages; page++) {
      const body = (await this.json(repo, "GET", next)) as { values?: T[]; next?: string };
      out.push(...(body.values ?? []));
      next = typeof body.next === "string" && body.next.startsWith(`${this.apiBase}/`) ? body.next : undefined;
    }
    return out;
  }
}

export interface BitbucketCloudUser {
  uuid?: string;
  account_id?: string;
  nickname?: string;
  display_name?: string;
  username?: string;
  type?: string;
}

export interface BitbucketDataCenterOptions {
  /**
   * An HTTP access token (Bitbucket Data Center): a project or repository token with the
   * Repository write permission (admin to add webhooks), or a personal one.
   */
  token: string;
  /** Where people open Bitbucket Data Center, e.g. https://bitbucket.example.com (a context path is fine). */
  web: string;
  fetch?: typeof fetch;
  /** How rate limits, 5xx answers and dropped connections are retried. */
  retry?: RetryOptions;
}

/**
 * Bitbucket Data Center's REST API 1.0 with one HTTP access token. A repository is
 * "PROJECT/repo_slug", or "~user/repo_slug" for a personal one.
 */
export class BitbucketDataCenterClient extends BitbucketHttp {
  readonly kind = "bitbucket-dc";
  private me?: Promise<{ name: string; slug: string }>;

  constructor(opts: BitbucketDataCenterOptions) {
    super(opts.web, opts.token, opts.fetch, opts.retry);
  }

  protected get api() {
    return `${this.web}/rest/api/latest`;
  }

  /** Data Center takes an HTTP access token as a bearer token for git as well. */
  gitAuthorization(): string {
    return `Bearer ${this.token}`;
  }

  /** "/projects/PROJ/repos/api", or "/users/jo/repos/api" for "~jo/api". */
  repoPath(repo: string): string {
    const [owner = "", slug = ""] = repo.split("/");
    const project = owner.startsWith("~") ? `~${encodeURIComponent(owner.slice(1))}` : encodeURIComponent(owner);
    return `/projects/${project}/repos/${encodeURIComponent(slug)}`;
  }

  /** The address git uses: `<web>/scm/proj/api.git`. */
  cloneUrl(repo: string): string {
    const [owner = "", slug = ""] = repo.split("/");
    return `${this.web}/scm/${owner.toLowerCase()}/${slug.toLowerCase()}.git`;
  }

  protected async unreachable(_repo: string, status: number, text: string): Promise<boolean> {
    return status === 404 && /NoSuchRepositoryException|NoSuchProjectException/.test(text);
  }

  /** The account the token acts as. Data Center names it in `X-AUSERNAME` on every authenticated answer. */
  user(): Promise<{ name: string; slug: string }> {
    if (!this.me) {
      const p = (async () => {
        const res = await this.request("GET", "/application-properties");
        if (!res.ok) throw await this.failure("", res, "Bitbucket GET /application-properties");
        const name = res.headers.get("x-ausername");
        if (!name) throw new BitbucketError(401, "Bitbucket didn't say who the access token is");
        // `/users/{slug}` wants a slug, which differs from the name for some accounts (an email
        // address, say): when it isn't found, look the name up in the user listing.
        let user = (await this.json("", "GET", `/users/${encodeURIComponent(name)}`).catch(() => null)) as { name?: string; slug?: string } | null;
        if (!user?.slug) {
          const found = (await this.json("", "GET", `/users?filter=${encodeURIComponent(name)}&limit=25`).catch(() => null)) as { values?: { name?: string; slug?: string }[] } | null;
          user = found?.values?.find((u) => u.name === name) ?? null;
        }
        return { name, slug: user?.slug ?? name.toLowerCase() };
      })();
      p.catch(() => this.me === p && (this.me = undefined));
      this.me = p;
    }
    return this.me;
  }

  /** Every item of a paged listing (`isLastPage`, `nextPageStart`), for at most `maxPages` pages. */
  async all<T>(repo: string, path: string, maxPages = 10, limit = 100): Promise<T[]> {
    const out: T[] = [];
    let start = 0;
    for (let page = 0; page < maxPages; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const body = (await this.json(repo, "GET", `${path}${sep}limit=${limit}&start=${start}`)) as { values?: T[]; isLastPage?: boolean; nextPageStart?: number };
      out.push(...(body.values ?? []));
      if (body.isLastPage !== false || typeof body.nextPageStart !== "number") break;
      start = body.nextPageStart;
    }
    return out;
  }
}

export type BitbucketClient = BitbucketCloudClient | BitbucketDataCenterClient;
