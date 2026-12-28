import { pipeline, Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { createGunzip } from "node:zlib";
import { ipAllowListRefusal, MAX_CODE_FILE_BYTES, readTar, RepoUnreachable, type CodeHost, type CodeRepo, type SourceFile } from "@gustwork/core";
import type { GitHubAuth } from "./auth";

export interface GitHubCodeHostOptions {
  /** Read-only tokens (`auth({ readOnly: true })`). */
  auth: GitHubAuth;
  /** Lists the repositories the GitHub App can read. Without it (a personal token) only workspace repos are indexed. */
  reachableRepos?: () => Promise<CodeRepo[]>;
  api?: string;
  web?: string;
  fetch?: typeof fetch;
}

/**
 * Where the code search indexer reads code on GitHub: repository tarballs at
 * a commit, fetched with read-only installation tokens, so it can only ever
 * read what the organization installed the Gustwork GitHub App on.
 */
export class GitHubCodeHost implements CodeHost {
  readonly kind = "github";
  readonly web: string;
  readonly repos?: () => Promise<CodeRepo[]>;
  private api: string;
  private fetchImpl: typeof fetch;
  /**
   * Answers to the two calls `head` makes, by path. The sweep asks about every repository every few
   * minutes; GitHub doesn't count a 304 against the rate limit, so unchanged repositories cost nothing.
   */
  private etags = new Map<string, { etag: string; status: number; body: string }>();

  constructor(private opts: GitHubCodeHostOptions) {
    this.api = (opts.api ?? "https://api.github.com").replace(/\/+$/, "");
    this.web = (opts.web ?? "https://github.com").replace(/\/+$/, "");
    this.fetchImpl = opts.fetch ?? fetch;
    if (opts.reachableRepos) this.repos = opts.reachableRepos;
  }

  async head(repo: string): Promise<{ defaultBranch: string; commit: string }> {
    const meta = await this.cached(repo, `/repos/${repo}`);
    const defaultBranch = (JSON.parse(meta.body) as { default_branch?: string }).default_branch ?? "main";
    const head = await this.cached(repo, `/repos/${repo}/commits/${encodeURIComponent(defaultBranch)}`, { accept: "application/vnd.github.sha" }, [409]);
    if (head.status === 409) throw new Error(`${repo} is empty`);
    const commit = head.body.trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error(`GitHub returned no commit for ${repo}@${defaultBranch}`);
    return { defaultBranch, commit };
  }

  async *files(repo: string, commit: string): AsyncIterable<SourceFile> {
    // Redirects to codeload.github.com with a short-lived URL token; fetch drops our Authorization header on the way.
    const res = await this.get(repo, `/repos/${repo}/tarball/${commit}`);
    if (!res.ok || !res.body) throw await failure(repo, res, `GitHub GET the tarball of ${repo}@${commit.slice(0, 12)}`);
    // Not `pipe`: a download that is cut off must fail this index, not the process.
    const gunzip = pipeline(Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>), createGunzip(), () => {});
    try {
      for await (const entry of readTar(gunzip, { maxFileBytes: MAX_CODE_FILE_BYTES })) {
        // Every path starts with "<owner>-<name>-<sha>/".
        const slash = entry.path.indexOf("/");
        const path = slash === -1 ? "" : entry.path.slice(slash + 1);
        if (!path) continue;
        yield entry.bytes ? { path, bytes: entry.bytes } : { path, bytes: new Uint8Array(0), skipped: entry.size };
      }
    } finally {
      gunzip.destroy();
    }
  }

  /**
   * A GET that sends the last ETag and answers from the cache on a 304. Only successful answers
   * are cached. Other statuses throw (RepoUnreachable for 404 and 403), except those in `allow`.
   */
  private async cached(repo: string, path: string, headers: Record<string, string> = {}, allow: number[] = []): Promise<{ status: number; body: string }> {
    const key = `${path}\0${headers.accept ?? ""}`;
    const hit = this.etags.get(key);
    const res = await this.get(repo, path, hit ? { ...headers, "if-none-match": hit.etag } : headers);
    if (res.status === 304 && hit) return hit;
    if (!res.ok) {
      this.etags.delete(key);
      if (allow.includes(res.status)) return { status: res.status, body: await res.text() };
      throw await failure(repo, res, `GitHub GET ${path}`);
    }
    const out = { status: res.status, body: await res.text() };
    const etag = res.headers.get("etag");
    if (etag) this.etags.set(key, { etag, ...out });
    return out;
  }

  private async get(repo: string, path: string, headers: Record<string, string> = {}, retried = false): Promise<Response> {
    const res = await this.fetchImpl(`${this.api}${path}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${await this.opts.auth.token(repo)}`, "x-github-api-version": "2022-11-28", ...headers },
    });
    if (res.status === 401 && !retried && this.opts.auth.kind === "app") {
      this.opts.auth.invalidate(repo);
      return this.get(repo, path, headers, true);
    }
    return res;
  }
}

async function failure(repo: string, res: Response, what: string): Promise<Error> {
  const text = (await res.text().catch(() => "")).slice(0, 300);
  const rateLimited = res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after") || /rate limit/i.test(text);
  if (res.status === 404 || (res.status === 403 && !rateLimited)) return new RepoUnreachable(repo, ipAllowListRefusal(text) ?? `${what} failed: ${res.status}. Gustwork's GitHub App can't read ${repo}.`);
  return new Error(`${what} failed: ${res.status} ${text}`);
}
