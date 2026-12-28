/**
 * The operator console's settings (docs/hosted.md section 6, docs/operator-console.md). It runs
 * only for hosted Gustwork and only behind our own single sign-on; it refuses to start otherwise.
 */
import { normalizeEmail } from "@gustwork/auth";

export interface ConsoleConfig {
  /** Where operators reach the console, e.g. https://console.gustwork.example. The OIDC redirect URI is under it. */
  url: string;
  oidc: { issuer: string; clientId: string; clientSecret: string };
  /** Who may sign in: exact addresses, and whole domains written "@ourcompany.com". */
  operators: string[];
  port: number;
}

/** The settings, or the reasons the console can't start. */
export function consoleConfig(env: Record<string, string | undefined> = process.env): { ok: true; config: ConsoleConfig } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  if (env.GUSTWORK_HOSTED !== "1") problems.push("GUSTWORK_HOSTED is not 1: the operator console is only for hosted Gustwork. A self-hosted install is run from its own Admin pages.");
  const url = (env.GUSTWORK_CONSOLE_URL ?? "").trim().replace(/\/+$/, "");
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && /(^|\.)localhost$/.test(u.hostname))) problems.push("GUSTWORK_CONSOLE_URL must use https:// (http only on localhost).");
  } catch {
    problems.push("GUSTWORK_CONSOLE_URL is not set: the address operators open the console at, e.g. https://console.gustwork.example.");
  }
  const issuer = (env.GUSTWORK_OPERATOR_OIDC_ISSUER ?? "").trim();
  const clientId = (env.GUSTWORK_OPERATOR_OIDC_CLIENT_ID ?? "").trim();
  const clientSecret = (env.GUSTWORK_OPERATOR_OIDC_CLIENT_SECRET ?? "").trim();
  if (!issuer || !clientId || !clientSecret) problems.push("GUSTWORK_OPERATOR_OIDC_ISSUER, GUSTWORK_OPERATOR_OIDC_CLIENT_ID and GUSTWORK_OPERATOR_OIDC_CLIENT_SECRET must all be set: operators sign in with our own SSO.");
  const operators = (env.GUSTWORK_OPERATORS ?? "")
    .split(",")
    .map((s) => normalizeEmail(s))
    .filter(Boolean);
  if (!operators.length) problems.push("GUSTWORK_OPERATORS is empty: list who may sign in, as email addresses or @domain.");
  if (operators.some((o) => !/^[^@\s]*@[^@\s]+\.[^@\s]+$/.test(o))) problems.push("GUSTWORK_OPERATORS has an entry that is neither an email address nor @domain.");
  if (!env.GUSTWORK_SYSTEM_DATABASE_URL) problems.push("GUSTWORK_SYSTEM_DATABASE_URL is not set: the console lists every organization through the system connection, and reads one organization's data only through DATABASE_URL (gustwork_app) under a support grant.");
  if (problems.length) return { ok: false, problems };
  return { ok: true, config: { url, oidc: { issuer, clientId, clientSecret }, operators, port: Number(env.PORT) || 3100 } };
}

/** Whether `email` (verified by our SSO) may use the console. */
export function isOperator(email: string | null | undefined, operators: readonly string[]): boolean {
  if (!email) return false;
  const e = normalizeEmail(email);
  const domain = e.slice(e.lastIndexOf("@"));
  return operators.some((o) => (o.startsWith("@") ? domain === o : e === o));
}
