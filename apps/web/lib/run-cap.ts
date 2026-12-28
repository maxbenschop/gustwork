import "server-only";
import { DEFAULT_RUN_TOKEN_BUDGET, installRunCaps, runCaps, type RunCaps } from "@gustwork/core";

/**
 * The install's per-run caps as the web app reads them (gustwork#197), to show them and to check
 * what an admin types. The worker enforces its own copy, so both must get the same
 * GUSTWORK_RUN_TOKEN_BUDGET and GUSTWORK_RUN_BUDGET_USD: Docker Compose gives both the same .env,
 * and the Helm chart passes the worker's values on to the web app (docs/deploy-kubernetes.md).
 * Where they differ the worker's apply and this page is wrong, never the enforcement. The worker
 * refuses to start on a value that isn't a number; here it falls back to the default instead of
 * breaking the page.
 */
export function installCaps(): RunCaps {
  try {
    return installRunCaps(process.env);
  } catch {
    return { tokens: DEFAULT_RUN_TOKEN_BUDGET };
  }
}

/** What caps a run of this organization: its own dollar cap under the install's, and the install's token cap. */
export const orgRunCaps = (org: { runBudgetUsd: number | null }): RunCaps => runCaps(installCaps(), org.runBudgetUsd);
