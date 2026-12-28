import { RepoUnreachable, retryingFetch, type RetryOptions } from "@gustwork/core";

export interface GitLabOptions {
  /**
   * A group, project or personal access token with the `api` scope (read-only uses need only
   * `read_api`). It stays in the worker: sandboxes reach git through the git gateway.
   */
  token: string;
  /** Where GitLab lives: https://gitlab.com, or a self-managed address (a relative URL root is fine). */
  web?: string;
  fetch?: typeof fetch;
  /** How rate limits, 5xx answers and dropped connections are retried. */
  retry?: RetryOptions;
}

/** A failed GitLab response, with its HTTP status. */
export class GitLabError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GitLabError";
  }
}

/** A project's id in an API path: its full path, URL-encoded ("acme%2Fplatform%2Fapi"). */
export const projectId = (repo: string) => encodeURIComponent(repo);

/**
 * GitLab's REST (v4) and GraphQL APIs with one access token. GitLab answers 404 for a
 * project the token can't see as well as for one that doesn't exist; both are
 * `RepoUnreachable`. A 404 for something inside a project it can see is a plain error.
 */
export class GitLabClient {
  readonly web: string;
  private fetchImpl: typeof fetch;
  private token: string;
  private me?: Promise<string>;

  constructor(opts: GitLabOptions) {
    this.web = (opts.web || "https://gitlab.com").replace(/\/+$/, "");
    this.fetchImpl = retryingFetch(opts.fetch ?? fetch, opts.retry);
    this.token = opts.token;
  }

  /** What the worker's git gateway sends upstream. GitLab takes any user name with a token as the password. */
  gitAuthorization(): string {
    return `Basic ${Buffer.from(`oauth2:${this.token}`).toString("base64")}`;
  }

  /** The user name Gustwork posts as: the token's own (a bot user, for a group or project token). */
  username(): Promise<string> {
    if (!this.me) {
      const p = (this.json("", "GET", "/user") as Promise<{ username: string }>).then((u) => u.username);
      p.catch(() => this.me === p && (this.me = undefined));
      this.me = p;
    }
    return this.me;
  }

  request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, init: RequestInit = {}): Promise<Response> {
    return this.fetchImpl(path.startsWith("http") ? path : `${this.web}/api/v4${path}`, {
      ...init,
      method,
      headers: { accept: "application/json", authorization: `Bearer ${this.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  /** A REST call that must succeed. `repo` names the project the call is about, for the error. */
  async json(repo: string, method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await this.request(method, path, body);
    if (!res.ok) throw await failure(repo, res, `GitLab ${method} ${path}`);
    return res.status === 204 ? null : res.json();
  }

  async text(repo: string, path: string): Promise<string> {
    const res = await this.request("GET", path, undefined, { accept: "text/plain" });
    if (!res.ok) throw await failure(repo, res, `GitLab GET ${path}`);
    return res.text();
  }

  /**
   * Every item of a listing, following GitLab's `Link: rel="next"` header (offset or keyset
   * pagination alike) for at most `maxPages` pages.
   */
  async *pages<T>(repo: string, path: string, maxPages = 10): AsyncGenerator<T[]> {
    let next: string | undefined = path;
    for (let page = 0; next && page < maxPages; page++) {
      const res: Response = await this.request("GET", next);
      if (!res.ok) throw await failure(repo, res, `GitLab GET ${path}`);
      yield (await res.json()) as T[];
      next = nextLink(res.headers.get("link"), this.web);
    }
  }

  async all<T>(repo: string, path: string, maxPages = 10): Promise<T[]> {
    const out: T[] = [];
    for await (const page of this.pages<T>(repo, path, maxPages)) out.push(...page);
    return out;
  }

  /** A GraphQL query or mutation. GraphQL answers 200 with `errors` when something is wrong. */
  async graphql<T>(repo: string, query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await this.request("POST", `${this.web}/api/graphql`, { query, variables });
    if (!res.ok) throw await failure(repo, res, "GitLab GraphQL");
    const body = (await res.json()) as { data?: T; errors?: { message: string }[] };
    if (body.errors?.length || !body.data) throw new GitLabError(422, `GitLab GraphQL failed: ${(body.errors ?? []).map((e) => e.message).join("; ").slice(0, 500) || "no data"}`);
    return body.data;
  }
}

/** The address of the next page, only when it is on this GitLab: a response never sends the token elsewhere. */
export function nextLink(header: string | null, web: string): string | undefined {
  for (const part of (header ?? "").split(",")) {
    const m = /^\s*<([^>]+)>\s*;\s*rel="next"\s*$/.exec(part);
    if (m && m[1]!.startsWith(`${web}/api/v4/`)) return m[1];
  }
  return undefined;
}

export async function failure(repo: string, res: Response, what: string): Promise<Error> {
  const text = (await res.text().catch(() => "")).slice(0, 500);
  if (res.status === 404 && /project not found/i.test(text)) {
    return new RepoUnreachable(repo, `${what} failed: 404. Gustwork's GitLab access token can't reach ${repo}: the project is gone, or the token isn't a member of it.`);
  }
  if (res.status === 401) return new GitLabError(401, `${what} failed: GitLab rejected the access token (401). It may have expired or been revoked: replace it under Admin → Setup.`);
  return new GitLabError(res.status, `${what} failed: ${res.status} ${text}`);
}
