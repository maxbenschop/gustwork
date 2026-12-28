/**
 * The cap on one run's model spend (docs/decisions.md #4, gustwork#197). Pure functions: the worker
 * enforces the cap through the model gateway, and the web app shows it (Admin → Usage, the hand-off
 * dialog) and checks what an admin types against the install's ceiling.
 *
 * - The install sets a token cap (`GUSTWORK_RUN_TOKEN_BUDGET`, DEFAULT_RUN_TOKEN_BUDGET when unset,
 *   0 for none) and optionally a dollar cap (`GUSTWORK_RUN_BUDGET_USD`).
 * - An organization may set its own dollar cap (Admin → Usage). The install's dollar cap is the
 *   ceiling: the lower of the two applies.
 */
import { formatUsd, MAX_BUDGET_USD } from "./budgets";

/**
 * Tokens one run may use when the install sets nothing: four typical implementation runs
 * (1.5M tokens each, TYPICAL in setup.ts). It was 20,000,000 before gustwork#197.
 */
export const DEFAULT_RUN_TOKEN_BUDGET = 6_000_000;

/** Undefined means no limit of that kind. */
export interface RunCaps {
  tokens?: number;
  usd?: number;
}

/** A non-negative number from the environment; unset, empty or 0 means no limit. */
function optionalNumber(env: Record<string, string | undefined>, k: string): number | undefined {
  const v = env[k]?.trim();
  if (!v) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${k} must be a non-negative number`);
  return n === 0 ? undefined : n;
}

/** The install-wide caps from the environment. Throws when a value isn't a non-negative number. */
export function installRunCaps(env: Record<string, string | undefined>): RunCaps {
  return {
    tokens: env.GUSTWORK_RUN_TOKEN_BUDGET === undefined ? DEFAULT_RUN_TOKEN_BUDGET : optionalNumber(env, "GUSTWORK_RUN_TOKEN_BUDGET"),
    usd: optionalNumber(env, "GUSTWORK_RUN_BUDGET_USD"),
  };
}

/** The caps a run of this organization gets: the organization's dollar cap, never above the install's. */
export function runCaps(install: RunCaps, organizationUsd: number | null | undefined): RunCaps {
  const own = organizationUsd != null && organizationUsd > 0 ? organizationUsd : undefined;
  const usd = own === undefined ? install.usd : install.usd === undefined ? own : Math.min(own, install.usd);
  return { tokens: install.tokens, usd };
}

/** Why an organization can't set this dollar cap, or null when it can. */
export function runCapProblem(usd: number, install: RunCaps): string | null {
  if (!Number.isInteger(usd) || usd <= 0) return "The cap per run must be a whole number of dollars above 0. Leave it empty for no dollar cap.";
  if (usd > MAX_BUDGET_USD) return `The cap per run can be at most ${formatUsd(MAX_BUDGET_USD)}. Leave it empty for no dollar cap.`;
  if (install.usd !== undefined && usd > install.usd) return `This install allows at most ${formatUsd(install.usd)} per run (GUSTWORK_RUN_BUDGET_USD). Enter that or less.`;
  return null;
}

/** "A run stops at $25 or 6,000,000 tokens, whichever comes first." Null when nothing caps a run. */
export function describeRunCaps(caps: RunCaps): string | null {
  const tokens = caps.tokens === undefined ? null : `${caps.tokens.toLocaleString("en-US")} tokens`;
  const usd = caps.usd === undefined ? null : formatUsd(caps.usd);
  if (usd && tokens) return `A run stops at ${usd} or ${tokens}, whichever comes first.`;
  if (usd || tokens) return `A run stops at ${usd ?? tokens}.`;
  return null;
}
