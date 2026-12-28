/**
 * Billing providers for hosted usage (docs/hosted.md section 4). Which provider, and the prices,
 * are the owner's decision; until then the worker can only log what it would send.
 * GUSTWORK_BILLING_PROVIDER: unset or "none" sends nothing (usage is still metered and shown),
 * "log" writes each organization's day to the worker's log.
 */
import type { BillingProvider, DailyUsage } from "@gustwork/core";

export function billingProviderFromEnv(env: Record<string, string | undefined> = process.env, log: (line: string) => void = console.log): BillingProvider | null {
  const name = (env.GUSTWORK_BILLING_PROVIDER ?? "none").trim() || "none";
  if (name === "none") return null;
  if (name === "log") {
    return {
      name: "log",
      reportDailyUsage: async (u: DailyUsage, { idempotencyKey }) => {
        log(`[billing] ${u.day} ${u.organizationId}: ${u.sandboxSeconds} sandbox seconds, ${u.storageBytes ?? "?"} bytes stored, ${u.seats ?? "?"} seats (${idempotencyKey})`);
      },
    };
  }
  throw new Error(`GUSTWORK_BILLING_PROVIDER must be "none" or "log", not ${JSON.stringify(name)}`);
}
