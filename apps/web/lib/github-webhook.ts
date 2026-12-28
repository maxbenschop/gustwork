import "server-only";
import { appSettingsUrl, checkAppWebhook, setAppWebhook, type AppWebhookCheck, type GitHubConnection } from "@gustwork/forge-github";
import { githubConnection } from "./github";

/**
 * Points the App's webhook at `base` with `secret` (HALL-148, "Add webhook" on the setup page).
 * Returns the App's settings page on GitHub, where someone still ticks Active and the events.
 */
export async function addAppWebhook(base: string, secret: string): Promise<string> {
  const conn = await githubConnection();
  if (conn?.kind !== "app" || conn.source !== "database" || !conn.app) throw new Error("Connect the GitHub App from this page first.");
  return setAppWebhook(conn.app, { gustworkUrl: base, secret, web: conn.urls.web ?? "https://github.com" });
}

/** The App's settings page on GitHub, asked of GitHub (it knows whether a person or an organization owns the App). Null when GitHub won't say. */
export async function appSettingsPage(): Promise<string | null> {
  try {
    const conn = await githubConnection();
    if (!conn?.app) return null;
    const me = (await conn.app.request("GET", "/app")) as { slug?: string; owner?: { login?: string; type?: string } | null };
    return me.slug ? appSettingsUrl(conn.urls.web ?? "https://github.com", me.slug, me.owner?.type === "Organization" ? (me.owner.login ?? null) : null) : null;
  } catch {
    return null;
  }
}

const CHECK_TTL_MS = 60_000;
const cached = globalThis as unknown as { __gustworkWebhookCheck?: { at: number; value: AppWebhookCheck | null } };

/**
 * What GitHub says its webhook delivers, asked at most once a minute per process: the poller and
 * the setup and System pages share it. Null when GitHub can't be asked, which counts as nothing delivered.
 */
export async function webhookCheck(conn: GitHubConnection | null): Promise<AppWebhookCheck | null> {
  const hit = cached.__gustworkWebhookCheck;
  if (hit && Date.now() - hit.at < CHECK_TTL_MS) return hit.value;
  let value: AppWebhookCheck | null = null;
  try {
    if (conn?.app) value = await checkAppWebhook(conn.app);
  } catch (err) {
    console.error("[github] could not ask GitHub about the App's webhook", err);
  }
  cached.__gustworkWebhookCheck = { at: Date.now(), value };
  return value;
}

/** Asks GitHub again on the next check: the webhook was just changed ("Add webhook"). */
export function forgetWebhookCheck(): void {
  cached.__gustworkWebhookCheck = undefined;
}

