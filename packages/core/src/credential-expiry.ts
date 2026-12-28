/**
 * When a code host's long-lived credential runs out (gustwork#209). GitHub mints a short-lived
 * token per run; GitLab, Bitbucket and Azure DevOps (with a personal access token or a client
 * secret) use one credential for every repository, so its expiry stops every run at once.
 * Pure functions: the doctor warns, the worker notifies owners, the web app shows a banner.
 */

/** Days ahead owners are notified, largest first. Each fires once per credential. */
export const CREDENTIAL_ALERT_DAYS = [30, 14, 3] as const;
/** Days ahead the doctor and Admin → System start warning. */
export const CREDENTIAL_WARN_DAYS = 14;

const DAY_MS = 86_400_000;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A credential's expiry as a calendar date ("2027-03-01"), from what a person typed, an env
 * variable or an API answer ("2027-03-01T00:00:00Z"). Null when empty; throws a sentence to
 * show when it isn't a date.
 */
export function expiryDate(input: string | null | undefined): string | null {
  const raw = (input ?? "").trim();
  if (!raw) return null;
  const day = raw.slice(0, 10);
  const m = DATE.exec(day);
  const ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
  if (!m || Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== day) throw new Error(`"${raw.slice(0, 40)}" is not a date. Use the form 2027-03-01.`);
  return day;
}

/** Whole days from `now` until the credential stops working at the start of `expiresOn` (UTC). Negative once it has run out. */
export function daysLeft(expiresOn: string, now: Date = new Date()): number {
  const [y, m, d] = expiresOn.split("-").map(Number);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((Date.UTC(y!, m! - 1, d!) - today) / DAY_MS);
}

/** "expires in 5 days", "expires tomorrow", "expires today", "ran out 2 days ago". */
export function expiryPhrase(days: number): string {
  if (days < 0) return `ran out ${-days} day${days === -1 ? "" : "s"} ago`;
  if (days === 0) return "expires today";
  if (days === 1) return "expires tomorrow";
  return `expires in ${days} days`;
}

/**
 * The alert levels a credential has reached: every level at or above the days left, so a
 * credential first seen 10 days out alerts once at 14 and later at 3. Nothing once it has run
 * out (the doctor fails it then, and runs say why).
 */
export function reachedExpiryAlerts(days: number): number[] {
  if (days < 0) return [];
  return CREDENTIAL_ALERT_DAYS.filter((d) => days <= d);
}

/** Of the levels reached, the one to send now: the smallest. The others are recorded as sent so they never fire late. */
export const currentExpiryAlert = (days: number): number | null => reachedExpiryAlerts(days).at(-1) ?? null;

/** Where the expiry of a credential set in the environment comes from, per host. */
export const EXPIRY_ENV = {
  gitlab: "GITLAB_TOKEN_EXPIRES_AT",
  bitbucket: "BITBUCKET_TOKEN_EXPIRES_AT",
  "azure-devops": "AZURE_DEVOPS_SECRET_EXPIRES_AT",
} as const;

export type ExpiringHost = keyof typeof EXPIRY_ENV;

/** The install's code host credential with a known expiry date. */
export interface CredentialExpiry {
  host: ExpiringHost;
  /** "GitLab", "Bitbucket", "Azure DevOps". */
  name: string;
  /** "access token", "personal access token", "client secret". */
  what: string;
  /** Calendar date, UTC. */
  expiresOn: string;
  source: "env" | "database";
}

const HOST_NAME: Record<ExpiringHost, string> = { gitlab: "GitLab", bitbucket: "Bitbucket", "azure-devops": "Azure DevOps" };

/** A date or nothing: an unreadable date in .env is the doctor's to point out, not a reason to stop. */
const safeDate = (raw: string | null | undefined): string | null => {
  try {
    return expiryDate(raw);
  } catch {
    return null;
  }
};

/** What the setup checklist stored about the chosen host's credential. */
export interface StoredExpiry {
  gitlab?: { tokenExpiresAt: string | null } | null;
  bitbucket?: { tokenExpiresAt: string | null } | null;
  azureDevOps?: { authKind: string; secretExpiresAt: string | null } | null;
}

/**
 * When the credential of the code host `kind` (chosen by `chooseCodeHost`) expires: the
 * environment's `*_EXPIRES_AT` for a credential from .env, else the date stored at connect time.
 * Null when unknown, and for GitHub (tokens minted per run) and managed identities (no secret).
 * `gitlabSays`: GitLab's own answer, for a GITLAB_TOKEN without GITLAB_TOKEN_EXPIRES_AT.
 */
export function credentialExpiry(env: Record<string, string | undefined>, kind: string, stored: StoredExpiry, gitlabSays?: string | null): CredentialExpiry | null {
  const found = (host: ExpiringHost, what: string, source: "env" | "database", on: string | null | undefined): CredentialExpiry | null =>
    on ? { host, name: HOST_NAME[host], what, expiresOn: on, source } : null;
  if (env.GUSTWORK_HOSTED === "1") return null;
  if (kind === "gitlab") return env.GITLAB_TOKEN ? found("gitlab", "access token", "env", safeDate(env[EXPIRY_ENV.gitlab]) ?? safeDate(gitlabSays)) : found("gitlab", "access token", "database", stored.gitlab?.tokenExpiresAt);
  if (kind === "bitbucket" || kind === "bitbucket-dc") return env.BITBUCKET_TOKEN ? found("bitbucket", "access token", "env", safeDate(env[EXPIRY_ENV.bitbucket])) : found("bitbucket", "access token", "database", stored.bitbucket?.tokenExpiresAt);
  if (kind !== "azure-devops") return null;
  const fromEnv = Boolean(env.AZURE_DEVOPS_ORG && (env.AZURE_DEVOPS_TOKEN || env.AZURE_DEVOPS_CLIENT_ID || env.AZURE_DEVOPS_MANAGED_IDENTITY));
  if (fromEnv) {
    // The order authFromEnv in @gustwork/forge-azure-devops signs in with: service principal, managed identity, token.
    if (env.AZURE_DEVOPS_CLIENT_ID && env.AZURE_DEVOPS_CLIENT_SECRET && env.AZURE_DEVOPS_TENANT_ID) return found("azure-devops", "client secret", "env", safeDate(env[EXPIRY_ENV["azure-devops"]]));
    if (env.AZURE_DEVOPS_MANAGED_IDENTITY && !/^(0|false|no|off)$/i.test(env.AZURE_DEVOPS_MANAGED_IDENTITY)) return null;
    return found("azure-devops", "personal access token", "env", safeDate(env[EXPIRY_ENV["azure-devops"]]));
  }
  const az = stored.azureDevOps;
  if (!az || az.authKind === "managed-identity") return null;
  return found("azure-devops", az.authKind === "pat" ? "personal access token" : "client secret", "database", az.secretExpiresAt);
}

/** The sentence owners read, in the inbox, email, Slack and the admin banner. */
export function expiryMessage(c: CredentialExpiry, now: Date = new Date()): string {
  const days = daysLeft(c.expiresOn, now);
  const how = c.source === "env" ? `Create a new one and set it, with ${EXPIRY_ENV[c.host]}, in the server's settings.` : `Create a new one on ${c.name} and reconnect ${c.name} under Admin → Setup.`;
  return `Gustwork's ${c.name} ${c.what} ${expiryPhrase(days)} (${c.expiresOn}). ${days < 0 ? "Every" : "After that every"} run, review and webhook on ${c.name} fails. ${how}`;
}
