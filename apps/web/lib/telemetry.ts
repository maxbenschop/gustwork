import "server-only";
import { createLogger, gustworkMetrics, trackProcess, type GustworkMetrics, type Logger } from "@gustwork/telemetry";
import { headers } from "next/headers";
import pkg from "../package.json";

export const version = process.env.GUSTWORK_VERSION || pkg.version;

const g = globalThis as unknown as { __gustworkLog?: Logger; __gustworkMetrics?: GustworkMetrics };

/** The web app's logger: JSON lines in production, readable ones in development. */
export const log: Logger = (g.__gustworkLog ??= createLogger({ service: "web" }));

/**
 * One registry per process, kept across hot reloads in development. The web app reports its
 * own process and what it enqueues; run counts and queue depth come from the worker, which can
 * see every organization (on hosted, the web app's database role sees one at a time).
 */
export const metrics: GustworkMetrics = (g.__gustworkMetrics ??= (() => {
  const m = gustworkMetrics();
  trackProcess(m, "web", version);
  return m;
})());

/** A logger carrying this request's id (set by proxy.ts), for server actions and route handlers. */
export async function requestLog(fields: { runId?: string; sessionId?: string } = {}): Promise<Logger> {
  const requestId = (await headers()).get("x-request-id") ?? undefined;
  return log.child({ requestId, ...fields });
}
