/**
 * Retries for code host API calls (#175). Every forge adapter wraps its `fetch` in
 * `retryingFetch`, so one rate limit, bad gateway or dropped connection doesn't end a run.
 */

export interface RetryOptions {
  /** Tries after the first one. Default 3. */
  retries?: number;
  /** The first wait; each later one doubles. Default 1 second. */
  baseMs?: number;
  /**
   * The longest single wait. A host that asks for more (a primary rate limit resets up to an
   * hour later) gets its answer returned as it is: the caller decides. Default 60 seconds.
   */
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** 0 to 1, for jitter. */
  random?: () => number;
}

/** Answers that mean "not now": the request can be sent again whatever its method. */
const BUSY = new Set([429]);
/** Answers that may hide a request that did go through: only repeated for reads. */
const BROKEN = new Set([500, 502, 503, 504]);

/**
 * `fetch`, but a call that failed for a passing reason is sent again with exponential backoff
 * and jitter, waiting at least as long as the host asks (`Retry-After`, or the rate limit's
 * reset time when none is left).
 *
 * - A rate limit (429, or a 403 that says it is one) is retried for every method: the host
 *   refused the request before doing anything.
 * - A 5xx or a network error is retried only for GET and HEAD. A POST may have gone through,
 *   and sending it twice would post a comment or open a pull request twice.
 *
 * After the last try the response (or the network error) goes to the caller unchanged.
 */
export function retryingFetch(inner: typeof fetch, opts: RetryOptions = {}): typeof fetch {
  const retries = opts.retries ?? 3;
  const baseMs = opts.baseMs ?? 1000;
  const maxWaitMs = opts.maxWaitMs ?? 60_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;

  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const read = method === "GET" || method === "HEAD";
    // A body that can only be read once can't be sent again.
    const replayable = !(input instanceof Request && input.body) && !(init?.body instanceof ReadableStream);
    for (let attempt = 0; ; attempt++) {
      const last = attempt >= retries || !replayable;
      // Half the backoff is fixed and half is random, so runs that were refused together don't come back together.
      const backoff = baseMs * 2 ** attempt * (0.5 + random() / 2);
      let res: Response;
      try {
        res = await inner(input, init);
      } catch (err) {
        if (last || !read || init?.signal?.aborted) throw err;
        await sleep(Math.min(backoff, maxWaitMs));
        continue;
      }
      if (last || !(await passing(res, read))) return res;
      const asked = hostWait(res, now());
      if (asked > maxWaitMs) return res;
      await res.body?.cancel().catch(() => {});
      await sleep(Math.min(Math.max(backoff, asked), maxWaitMs));
    }
  }) as typeof fetch;
}

/** Whether a response is a failure that sending the request again may cure. */
async function passing(res: Response, read: boolean): Promise<boolean> {
  if (BUSY.has(res.status)) return true;
  if (BROKEN.has(res.status)) return read;
  if (res.status !== 403) return false;
  // GitHub answers 403 for both of its rate limits, and for "you may not see this" as well.
  if (res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0") return true;
  const text = await res
    .clone()
    .text()
    .catch(() => "");
  return /rate limit/i.test(text.slice(0, 2000));
}

/** How long the host asked to be left alone, in milliseconds; 0 when it didn't say. */
export function hostWait(res: Response, now: number): number {
  const after = res.headers.get("retry-after");
  if (after) {
    const seconds = Number(after);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(after);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  // GitHub (`x-ratelimit-*`) and GitLab (`ratelimit-*`) say when the limit resets, in epoch seconds.
  for (const prefix of ["x-ratelimit", "ratelimit"]) {
    if (res.headers.get(`${prefix}-remaining`) !== "0") continue;
    const reset = Number(res.headers.get(`${prefix}-reset`));
    // A second on top: the host's clock and ours don't agree to the millisecond.
    if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - now) + 1000;
  }
  return 0;
}
