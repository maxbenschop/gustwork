/** What every client here is given, so tests can stand in for the cloud. */
export interface Deps {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  /** Reads a file (token files that an agent or the platform refreshes). */
  readFile: (path: string) => Promise<string>;
  now: () => number;
}

/** A key management service or secret store refused, or is set up wrongly. Never carries a secret. */
export class SecretStoreError extends Error {
  override name = "SecretStoreError";
  /**
   * True when the service could not be asked or failed on its side (no connection, a timeout,
   * 5xx, 408, 429), so asking again later may work. False for an answer that stands: denied,
   * not found, set up wrongly.
   */
  readonly transient: boolean;
  constructor(message: string, opts: { transient?: boolean } = {}) {
    super(message);
    this.transient = opts.transient ?? false;
  }
}

/** Metadata services answer in milliseconds or not at all. */
const METADATA_TIMEOUT_MS = 2_000;
const TIMEOUT_MS = 10_000;

export async function request(deps: Deps, what: string, url: string, init: RequestInit & { metadata?: boolean } = {}): Promise<unknown> {
  const { metadata, ...rest } = init;
  let res: Response;
  try {
    res = await deps.fetch(url, { ...rest, signal: AbortSignal.timeout(metadata ? METADATA_TIMEOUT_MS : TIMEOUT_MS) });
  } catch (e) {
    throw new SecretStoreError(`${what} could not be reached: ${e instanceof Error ? e.message : String(e)}`, { transient: true });
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const said = text ? errorText(text) : "";
    throw new SecretStoreError(`${what} answered ${res.status}${said ? `: ${said}` : res.status === 404 ? " (not found)" : ""}`, { transient: res.status >= 500 || res.status === 408 || res.status === 429 });
  }
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** The service's own words for an error, shortened. Error bodies name keys and paths, not secret values. */
function errorText(body: string): string {
  let text = body;
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    const inner = j.error && typeof j.error === "object" ? (j.error as Record<string, unknown>) : j;
    const errors = Array.isArray(j.errors) ? j.errors.join("; ") : undefined;
    text = String(errors ?? inner.message ?? inner.Message ?? j.error_description ?? j.__type ?? body);
    if (errors === "") text = "";
  } catch {
    // not JSON
  }
  return text.replace(/\s+/g, " ").slice(0, 200);
}

export const str = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !v) throw new SecretStoreError(`${what} is missing from the answer.`);
  return v;
};

export const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
