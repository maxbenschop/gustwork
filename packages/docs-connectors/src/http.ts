import { DocsSourceError, docsHttpError } from "@gustwork/core";

/** Where a connector gets its bearer token. `refresh` is called once after a 401, with the token that failed. */
export interface TokenSource {
  token(): Promise<string>;
  refresh(failed?: string): Promise<string>;
}

/** A token that never changes (tests, personal tokens). A 401 is final. */
export const staticToken = (token: string, service = "The docs service"): TokenSource => ({
  token: async () => token,
  refresh: async () => {
    throw new DocsSourceError("auth", `${service} no longer accepts Gustwork's access: the connection expired or was revoked.`);
  },
});

export interface HttpOptions {
  /** "Notion", "Confluence", "Google Drive": named in errors. */
  service: string;
  tokens: TokenSource;
  fetch?: typeof fetch;
  /** Injected by tests so rate-limit waits take no time. */
  sleep?: (ms: number) => Promise<void>;
  /** Extra headers on every request (Notion's API version). */
  headers?: Record<string, string>;
}

const MAX_ATTEMPTS = 5;
const MAX_WAIT_MS = 60_000;
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Authorized requests to a docs API: retries rate limits and brief outages (honoring
 * Retry-After), refreshes the token once on a 401, and turns failures into
 * DocsSourceErrors that say what went wrong. `missingOk` returns null for a 404.
 */
export class DocsHttp {
  private fetchImpl: typeof fetch;
  private sleep: (ms: number) => Promise<void>;

  constructor(private opts: HttpOptions) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? sleepMs;
  }

  async json<T>(url: string, init?: RequestInit & { missingOk?: false }): Promise<T>;
  async json<T>(url: string, init: RequestInit & { missingOk: true }): Promise<T | null>;
  async json<T>(url: string, init: RequestInit & { missingOk?: boolean } = {}): Promise<T | null> {
    const res = await this.request(url, init);
    return res ? ((await res.json()) as T) : null;
  }

  async request(url: string, init: RequestInit & { missingOk?: boolean } = {}): Promise<Response | null> {
    const { missingOk, ...rest } = init;
    let refreshed = false;
    let token = await this.opts.tokens.token();
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          ...rest,
          headers: { accept: "application/json", ...this.opts.headers, ...(rest.headers as Record<string, string>), authorization: `Bearer ${token}` },
        });
      } catch (e) {
        if (attempt < MAX_ATTEMPTS) {
          await this.sleep(backoff(attempt));
          continue;
        }
        throw new DocsSourceError("other", `Couldn't reach ${this.opts.service}: ${e instanceof Error ? e.message : String(e)}.`);
      }
      if (res.ok) return res;
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        token = await this.opts.tokens.refresh(token);
        continue;
      }
      if (res.status === 404 && missingOk) return null;
      const body = await res.text().catch(() => "");
      // Google says "rate limit" with a 403 and a reason in the body.
      const limited = res.status === 429 || (res.status === 403 && /rateLimitExceeded|userRateLimitExceeded/.test(body));
      if ((limited || res.status >= 500) && attempt < MAX_ATTEMPTS) {
        await this.sleep(retryAfter(res) ?? backoff(attempt));
        continue;
      }
      throw docsHttpError(this.opts.service, limited ? 429 : res.status, apiMessage(body));
    }
  }
}

function retryAfter(res: Response): number | undefined {
  const h = res.headers.get("retry-after");
  if (!h) return undefined;
  const s = Number(h);
  const ms = Number.isFinite(s) ? s * 1000 : Date.parse(h) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 500), MAX_WAIT_MS) : undefined;
}

const backoff = (attempt: number) => Math.min(1000 * 2 ** (attempt - 1), MAX_WAIT_MS);

/** The human part of an API's JSON error, if it has one. */
function apiMessage(body: string): string {
  try {
    const j = JSON.parse(body) as { message?: string; error?: { message?: string } | string; error_description?: string };
    return (typeof j.error === "object" ? j.error.message : undefined) ?? j.message ?? j.error_description ?? (typeof j.error === "string" ? j.error : "") ?? "";
  } catch {
    return body.slice(0, 200);
  }
}
