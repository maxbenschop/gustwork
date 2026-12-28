import "server-only";
import { readFileSync } from "node:fs";
import { githubApps, isHosted, mintableInstallations, openSecret } from "@gustwork/db";
import { installedRepositories, resolveGitHub, type GitHubApp, type GitHubConnection, type InstallationScope, type InstalledRepo } from "@gustwork/forge-github";
import { asc, eq } from "drizzle-orm";
import { cache } from "react";
import { organization } from "./auth";
import { db } from "./db";

/** The App created from the setup checklist, secrets still encrypted. */
export const storedGitHubApp = cache(async () => {
  const org = await organization();
  const [row] = await db.select().from(githubApps).where(eq(githubApps.organizationId, org.id));
  return row ?? null;
});

const g = globalThis as unknown as { __gustworkGitHubApps?: Map<string, GitHubApp> };
const appCache = (g.__gustworkGitHubApps ??= new Map());

/**
 * How this install reaches GitHub, resolved like the worker does: GITHUB_APP_ID in
 * .env, else the App stored by the setup checklist, else GITHUB_TOKEN. Null: not connected.
 */
export const githubConnection = cache(async (): Promise<GitHubConnection | null> => {
  const row = process.env.GITHUB_APP_ID ? null : await storedGitHubApp();
  const stored = row ? { appId: row.appId, privateKey: await openSecret(db, row.organizationId, row.privateKeyEnc), webUrl: row.webUrl, apiUrl: row.apiUrl } : null;
  let conn: GitHubConnection | null;
  try {
    conn = resolveGitHub(process.env, (p) => readFileSync(p, "utf8"), stored, appCache);
  } catch {
    return null;
  }
  // Hosted: one public App for everyone. Tokens come only from this organization's own installations.
  if (conn && isHosted()) {
    const base = conn;
    return { ...base, auth: (opts) => base.auth({ ...opts, installations: installationScope }) };
  }
  return conn;
});

/** Hosted (HALL-50): the installations this request's organization may mint tokens from, read fresh each time. */
export const installationScope: InstallationScope = () => mintableInstallations(db);

/**
 * Hosted: refuses `repo` unless one of this organization's own claimed installations covers it
 * (GitHub says which installation does). Self-hosted: no check here (the install's App is its own).
 */
export async function assertRepoReachable(repo: string): Promise<void> {
  if (!isHosted()) return;
  const conn = await githubConnection();
  if (!conn?.app) throw new Error("GitHub isn't connected on this server. Ask the operator to set the hosted GitHub App (GITHUB_APP_ID).");
  await conn.app.installationIn(repo, installationScope);
}

export async function githubMode(): Promise<"app" | "token" | "none"> {
  return (await githubConnection())?.kind ?? "none";
}

/** Where people open repositories, branches and pull requests: GitHub, or GitHub Enterprise via GITHUB_URL. */
export function githubWebUrl(env: Record<string, string | undefined> = process.env): string {
  return (env.GITHUB_URL || "https://github.com").replace(/\/+$/, "");
}

/** Like githubWebUrl, but follows an App stored by the setup checklist on GitHub Enterprise Server. */
export async function githubWeb(): Promise<string> {
  const conn = await githubConnection();
  return (conn?.urls.web || githubWebUrl()).replace(/\/+$/, "");
}

/**
 * The secret GitHub signs webhook deliveries with: GITHUB_WEBHOOK_SECRET, else the one GitHub
 * issued with the App created from the setup checklist. Null: webhooks aren't set up. Needs no
 * signed-in person, so it reads the App directly (one organization per install).
 */
export async function githubWebhookSecret(): Promise<string | null> {
  if (process.env.GITHUB_WEBHOOK_SECRET) return process.env.GITHUB_WEBHOOK_SECRET;
  if (process.env.GITHUB_APP_ID) return null;
  const [row] = await db.select({ secret: githubApps.webhookSecretEnc, organizationId: githubApps.organizationId }).from(githubApps).orderBy(asc(githubApps.createdAt)).limit(1);
  return row?.secret ? openSecret(db, row.organizationId, row.secret) : null;
}

/** Repositories the App is installed on, or why they couldn't be listed. Calls GitHub: use on the setup page only. */
export const installedRepos = cache(async (): Promise<{ repos: InstalledRepo[] | null; error: string | null }> => {
  const conn = await githubConnection();
  if (!conn?.app) return { repos: null, error: null };
  try {
    return { repos: await installedRepositories(conn.app, 500, isHosted() ? installationScope : undefined), error: null };
  } catch (err) {
    return { repos: null, error: `Couldn't list the App's repositories: ${err instanceof Error ? err.message : String(err)}` };
  }
});
