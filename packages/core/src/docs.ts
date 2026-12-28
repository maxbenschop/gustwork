import type { DocBody, DocsConnector, DocStub } from "./ports";

/**
 * Internal docs for research and plan runs (#31). Sources are indexed by the
 * worker; a `docs` blueprint step searches them and copies the best pages into
 * the sandbox, so agents read them like files and cite their URLs.
 */

/** pg-boss queue that carries `{ sourceId }` jobs: (re)index one docs source. `{ all: true }` queues every source. */
export const DOCS_SYNC_QUEUE = "gustwork-docs-sync";
export type DocsSyncJob = { sourceId: string } | { all: true };

/**
 * How often every source is synced again, so edits, deletions and unshared pages reach the
 * index without anyone clicking Re-index. Syncs are incremental, so this is cheap.
 * GUSTWORK_DOCS_SYNC_MINUTES; 0 turns it off. The pg-boss cron for it, or null.
 */
export function docsSyncCron(minutes: number): string | null {
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  const m = Math.max(5, Math.round(minutes));
  if (m < 60) return `*/${m} * * * *`;
  const h = Math.min(24, Math.round(m / 60));
  return h >= 24 ? "0 0 * * *" : `0 */${h} * * *`;
}
/**
 * With `singletonKey: sourceId` on every job, at most one sync per source is queued and one
 * is running: clicking Re-index twice, or during a sync, runs it once more after the current one.
 */
export const DOCS_SYNC_QUEUE_OPTIONS = { policy: "stately" } as const;

/** Longest page the index keeps. Postgres can't build a tsvector over much more than this. */
export const MAX_INDEXED_CHARS = 200_000;

const STOPWORDS = new Set(
  "a about above after again all also am an and any are as at be because been before being below between both but by can could did do does doing down during each few for from further had has have having he her here hers him his how i if in into is it its itself just me more most my no nor not now of off on once only or other our out over own same she should so some such than that the their them then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours please make want need like use using".split(" "),
);

/**
 * The words of a question worth searching for: lowercase, letters and digits only,
 * no stopwords, deduplicated, at most `max`. Safe to join into a tsquery.
 */
export function searchTerms(text: string, max = 32): string[] {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const w = m[0];
    if (w.length < 3 || w.length > 40 || STOPWORDS.has(w)) continue;
    out.add(w);
    if (out.size >= max) break;
  }
  return [...out];
}

/** "03-payouts-runbook.md": numbered by rank, safe as a file name. */
export function docFileName(index: number, title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/, "");
  return `${String(index + 1).padStart(2, "0")}-${slug || "page"}.md`;
}

/** A folder in a GitHub repository, validated: "owner/name", a relative path without "..", a branch or tag. */
export function githubDocsConfig(input: { repo: string; path?: string; ref?: string }): { repo: string; path: string; ref: string } {
  const repo = input.repo.trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('repository must look like "owner/name"');
  const path = (input.path ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (path.split("/").some((p) => p === ".." || p === ".") || /[\0\\]/.test(path)) throw new Error("folder must be a plain path inside the repository");
  const ref = (input.ref ?? "").trim() || "main";
  if (!/^[\w./-]+$/.test(ref) || ref.includes("..")) throw new Error("branch must be a plain branch or tag name");
  return { repo, path, ref };
}

// ── Sources (#31 GitHub folders; #72 Notion, Confluence Cloud and Google Drive) ──

export const DOC_SOURCE_KINDS = ["github", "notion", "confluence", "gdrive"] as const;
export type DocSourceKind = (typeof DOC_SOURCE_KINDS)[number];

/** How people name each kind in the UI and in citations. */
export const DOC_SOURCE_LABELS: Record<DocSourceKind, string> = {
  github: "GitHub",
  notion: "Notion",
  confluence: "Confluence",
  gdrive: "Google Drive",
};

/** A folder of Markdown and text files in a repository the GitHub App can read. */
export type GithubDocsSourceConfig = { repo: string; path: string; ref: string };
/** OAuth sources: whose account the index reads as, e.g. "Jane Doe (jane@acme.com)". Shown in the scope. */
type ConnectedAs = { connectedAs: string };
/** The pages and databases the connecting person shared with Gustwork in Notion's own picker. */
export type NotionDocsSourceConfig = ConnectedAs & { workspaceId: string; workspaceName: string };
/** Spaces of one Confluence Cloud site. `site` is its base URL, e.g. "https://acme.atlassian.net". */
export type ConfluenceDocsSourceConfig = ConnectedAs & { cloudId: string; site: string; spaces: string[] };
/** Folders or shared drives in Google Drive, by id. */
export type GdriveDocsSourceConfig = ConnectedAs & { folders: string[] };

export type DocSourceConfigs = {
  github: GithubDocsSourceConfig;
  notion: NotionDocsSourceConfig;
  confluence: ConfluenceDocsSourceConfig;
  gdrive: GdriveDocsSourceConfig;
};
export type DocSourceConfig = DocSourceConfigs[DocSourceKind];

/**
 * OAuth tokens a Notion, Confluence or Drive source was connected with. Stored encrypted
 * (AES-256-GCM, like provider keys) and only ever decrypted by the worker and by Disconnect.
 */
export interface DocsCredentials {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds; unset when the token doesn't expire (Notion). */
  expiresAt?: number;
}

/**
 * Why a sync failed, so the UI can say how to fix it: reconnect (auth), share more or
 * ask an admin (permission), wait and re-index (rate_limit), check the source (not_found).
 */
export const DOCS_ERROR_KINDS = ["auth", "permission", "rate_limit", "not_found", "other"] as const;
export type DocsErrorKind = (typeof DOCS_ERROR_KINDS)[number];

/** A sync failure with a sentence for the person and its kind. Connectors throw these. */
export class DocsSourceError extends Error {
  constructor(
    readonly kind: DocsErrorKind,
    message: string,
    /** The HTTP status that caused it, when there was one. */
    readonly status?: number,
  ) {
    super(message);
    this.name = "DocsSourceError";
  }
}

/**
 * Whether an error reading one page is about that page only: the account can't open or
 * export it (403, e.g. Drive's "viewers can't download"), it's gone (404), or the service
 * refuses that one request (another 4xx). Such a page is skipped and the sync goes on.
 * An expired sign-in, a rate limit, a 5xx or a network error stops the sync instead:
 * skipping would drop pages that are still there.
 */
export function isPageLevelError(err: unknown): boolean {
  if (!(err instanceof DocsSourceError)) return false;
  if (err.kind === "permission" || err.kind === "not_found") return true;
  const s = err.status;
  return err.kind === "other" && s !== undefined && s >= 400 && s < 500 && s !== 401 && s !== 408 && s !== 429;
}

export const docsErrorKind = (err: unknown): DocsErrorKind => (err instanceof DocsSourceError ? err.kind : "other");

/** The error for a failed HTTP call to a docs service, by status code. */
export function docsHttpError(service: string, status: number, detail = ""): DocsSourceError {
  const more = detail ? ` (${detail.replace(/\s+/g, " ").trim().slice(0, 300)})` : "";
  if (status === 401) return new DocsSourceError("auth", `${service} no longer accepts Gustwork's access: the connection expired or was revoked${more}.`, status);
  if (status === 403) return new DocsSourceError("permission", `${service} refused access: the account that connected it can't read this${more}.`, status);
  if (status === 404) return new DocsSourceError("not_found", `${service} can't find it, or the account that connected it can't see it${more}.`, status);
  if (status === 429) return new DocsSourceError("rate_limit", `${service} is rate limiting Gustwork${more}.`, status);
  return new DocsSourceError("other", `${service} answered ${status}${more}.`, status);
}

/** What the Docs tab suggests for each kind of failure. */
export const DOCS_ERROR_FIXES: Record<DocsErrorKind, string> = {
  auth: "Reconnect the source to sign in again.",
  permission: "Reconnect with an account that can read it, or share the pages with Gustwork.",
  rate_limit: "Gustwork keeps what it indexed so far. Re-index in a few minutes to continue.",
  not_found: "Check the source still exists, then reconnect or re-index it.",
  other: "Re-index to try again.",
};

/** A source row with its config narrowed by `kind`. */
export type TypedDocSource = { [K in DocSourceKind]: { kind: K; config: DocSourceConfigs[K] } }[DocSourceKind];
export const typedDocSource = <T extends { kind: DocSourceKind; config: DocSourceConfig }>(s: T): T & TypedDocSource => s as T & TypedDocSource;

/** Where a source reads from, in a few words: "acme/handbook/docs on main", "ENG and OPS on acme.atlassian.net". */
export function docSourceWhere(source: { kind: DocSourceKind; config: DocSourceConfig }): string {
  const s = typedDocSource(source);
  switch (s.kind) {
    case "github":
      return `${s.config.repo}${s.config.path ? `/${s.config.path}` : ""} on ${s.config.ref}`;
    case "notion":
      return `Notion workspace ${s.config.workspaceName || s.config.workspaceId}`;
    case "confluence":
      return `${listWords(s.config.spaces)} on ${s.config.site.replace(/^https?:\/\//, "")}`;
    case "gdrive":
      return s.config.folders.length === 1 ? "1 Google Drive folder" : `${s.config.folders.length} Google Drive folders`;
  }
}

const listWords = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** Confluence space keys from "ENG, ops": uppercased (personal spaces, "~...", keep their case), deduplicated. */
export function confluenceSpaceKeys(input: string): string[] {
  const keys = [...new Set(input.split(/[\s,]+/).map((k) => (k.startsWith("~") ? k : k.toUpperCase())).filter(Boolean))];
  if (!keys.length) throw new Error("name at least one space key, e.g. ENG");
  for (const k of keys) if (!/^[A-Z0-9~][A-Z0-9_~]{0,254}$/i.test(k)) throw new Error(`"${k}" isn't a Confluence space key`);
  return keys;
}

/**
 * Google Drive folder or shared drive ids from links or ids, one per line or comma:
 * "https://drive.google.com/drive/folders/1AbC...", "https://drive.google.com/drive/u/0/folders/0AB...", or a bare id.
 */
export function gdriveFolderIds(input: string): string[] {
  const ids = input
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((x) => {
      const m = /\/folders\/([\w-]+)/.exec(x) ?? /[?&]id=([\w-]+)/.exec(x);
      const id = m?.[1] ?? x;
      if (!/^[\w-]{10,200}$/.test(id)) throw new Error(`"${x.slice(0, 80)}" isn't a Google Drive folder link or id`);
      return id;
    });
  if (!ids.length) throw new Error("paste at least one Google Drive folder or shared drive link");
  return [...new Set(ids)];
}

/** Lists and reads every page of a connector, in order: a full, non-incremental read, for tests and previews. */
export async function readAllDocs(connector: DocsConnector): Promise<(DocStub & { content: string })[]> {
  const out: (DocStub & { content: string })[] = [];
  for await (const stub of connector.list()) {
    const body: DocBody | undefined = await connector.read(stub);
    if (body) out.push({ ...stub, title: body.title || stub.title, content: body.content });
  }
  return out;
}
