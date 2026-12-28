import { redactString } from "./redact";

export type Check = () => Promise<string | void>;

export interface CheckResult {
  ok: boolean;
  ms: number;
  /** A short note on success ("12 tables"), or the error on failure. */
  detail?: string;
}

export interface Readiness {
  status: "ok" | "fail";
  checks: Record<string, CheckResult>;
}

/**
 * Runs readiness checks in parallel, each with a timeout, and never throws.
 * Error messages are redacted: a probe response is often public inside the cluster.
 */
export async function runChecks(checks: Record<string, Check>, timeoutMs = 3000): Promise<Readiness> {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]): Promise<[string, CheckResult]> => {
      const start = performance.now();
      let timer: NodeJS.Timeout | undefined;
      try {
        const detail = await Promise.race([
          check(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
          }),
        ]);
        return [name, { ok: true, ms: Math.round(performance.now() - start), ...(detail ? { detail } : {}) }];
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return [name, { ok: false, ms: Math.round(performance.now() - start), detail: redactString(message).slice(0, 300) }];
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  const result = Object.fromEntries(entries);
  return { status: entries.every(([, r]) => r.ok) ? "ok" : "fail", checks: result };
}

/** Bearer token check for /metrics. Constant time, and false when no token is configured. */
export function metricsAuthorized(authorization: string | null | undefined, token = process.env.GUSTWORK_METRICS_TOKEN): boolean {
  if (!token) return false;
  const given = /^Bearer\s+(.+)$/i.exec(authorization ?? "")?.[1]?.trim() ?? "";
  if (given.length !== token.length) return false;
  let diff = 0;
  for (let i = 0; i < token.length; i++) diff |= given.charCodeAt(i) ^ token.charCodeAt(i);
  return diff === 0;
}
