import { docsHttpError, DocsSourceError, githubDocsConfig, ipAllowListRefusal, MAX_INDEXED_CHARS, type DocBody, type DocsConnector, type DocStub } from "@gustwork/core";
import type { GitHubAuth } from "./auth";

/** Files worth indexing as docs. */
const DOC_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/i;
const MAX_FILES = 1000;
const MAX_FILE_BYTES = 1_000_000;

export interface GitHubDocsOptions {
  repo: string;
  /** Folder inside the repo; "" for the whole repo. */
  path: string;
  ref: string;
  /** Use read-only tokens (`auth({ readOnly: true })`). */
  auth: GitHubAuth;
  api?: string;
  web?: string;
  fetch?: typeof fetch;
}

/**
 * A docs folder in a GitHub repository, such as an ADR or runbook repo. Reads
 * through the API with the Gustwork GitHub App's installation on that repository,
 * so it can only index repositories the organization installed the App on.
 */
export class GitHubDocsConnector implements DocsConnector {
  private baseScope: string;
  /** What `list()` had to leave out, so the source says it is only partly indexed. */
  private limits: string[] = [];
  private cfg: { repo: string; path: string; ref: string };
  private api: string;
  private web: string;
  private fetchImpl: typeof fetch;

  constructor(private opts: GitHubDocsOptions) {
    this.cfg = githubDocsConfig(opts);
    this.api = (opts.api ?? "https://api.github.com").replace(/\/+$/, "");
    this.web = (opts.web ?? "https://github.com").replace(/\/+$/, "");
    this.fetchImpl = opts.fetch ?? fetch;
    const where = this.cfg.path ? `${this.cfg.path}/` : "the whole repository";
    const as = opts.auth.kind === "app" ? "a read-only token from the Gustwork GitHub App's installation" : "the worker's GITHUB_TOKEN";
    this.baseScope = `Markdown and text files in ${where} of ${this.cfg.repo} at ${this.cfg.ref}, read with ${as}.`;
  }

  /** Read after `list()` finishes: it then also says what was left out. */
  get scope(): string {
    return [this.baseScope, ...this.limits].join(" ");
  }

  /** Every doc file in the folder; a file's version is its blob sha, so unchanged files aren't fetched again. */
  async *list(): AsyncIterable<DocStub> {
    const { repo, path, ref } = this.cfg;
    const tree = (await this.get(`/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`)) as {
      tree: { path: string; type: string; sha: string; size?: number }[];
      truncated?: boolean;
    };
    const prefix = path ? `${path}/` : "";
    const docs = tree.tree.filter((e) => e.type === "blob" && e.path.startsWith(prefix) && DOC_FILE.test(e.path));
    const fits = docs.filter((e) => (e.size ?? 0) <= MAX_FILE_BYTES);
    const files = fits.slice(0, MAX_FILES);
    this.limits = [
      // GitHub stops listing very large trees; we can't tell which files it left out.
      tree.truncated && "Partly indexed: the repository is too large for GitHub to list in full. Connect a narrower folder to index all of it.",
      fits.length > MAX_FILES && `Partly indexed: only the first ${MAX_FILES} of ${fits.length} files. Connect a narrower folder to index the rest.`,
      docs.length > fits.length && `Skipped ${plural(docs.length - fits.length, "file")} over ${MAX_FILE_BYTES / 1_000_000} MB.`,
    ].filter((x): x is string => !!x);
    for (const f of files) {
      yield {
        uri: f.path,
        title: docTitle(f.path, ""),
        url: `${this.web}/${repo}/blob/${ref.split("/").map(encodeURIComponent).join("/")}/${f.path.split("/").map(encodeURIComponent).join("/")}`,
        version: f.sha,
      };
    }
  }

  async read(page: DocStub): Promise<DocBody> {
    const blob = (await this.get(`/repos/${this.cfg.repo}/git/blobs/${page.version}`)) as { content: string; encoding: string };
    const text = blob.encoding === "base64" ? Buffer.from(blob.content, "base64").toString("utf8") : blob.content;
    return { title: docTitle(page.uri, text), content: text.replace(/\0/g, "").slice(0, MAX_INDEXED_CHARS) };
  }

  private async get(path: string, retried = false): Promise<unknown> {
    const res = await this.fetchImpl(`${this.api}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${await this.opts.auth.token(this.cfg.repo)}`,
        "x-github-api-version": "2022-11-28",
      },
    });
    if (res.status === 401 && !retried && this.opts.auth.kind === "app") {
      this.opts.auth.invalidate(this.cfg.repo);
      return this.get(path, true);
    }
    if (res.status === 404) throw docsHttpError("GitHub", 404, `${this.cfg.repo} at ${this.cfg.ref}; is the Gustwork GitHub App installed on it?`);
    // GitHub says "rate limit" with a 403 too.
    if (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0") throw docsHttpError("GitHub", 429);
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      // Not something another account could fix, nor about one page (no status, so the sync stops here): the organization doesn't let this server in.
      const refused = res.status === 403 ? ipAllowListRefusal(text) : undefined;
      throw refused ? new DocsSourceError("other", refused) : docsHttpError("GitHub", res.status, `GET ${path}: ${text}`);
    }
    return res.json();
  }
}

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** The first Markdown heading or front-matter title, else the file name. */
export function docTitle(path: string, text: string): string {
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const front = /^title:\s*["']?(.+?)["']?\s*$/m.exec(frontMatter);
  const heading = /^#\s+(.+?)\s*#*\s*$/m.exec(text);
  const name = path.split("/").pop()!.replace(/\.[^.]+$/, "");
  return (front?.[1] ?? heading?.[1] ?? name).trim().slice(0, 200) || name;
}
