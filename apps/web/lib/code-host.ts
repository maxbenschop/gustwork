import "server-only";
import { azureDevOpsInEnv, bitbucketKind, chooseCodeHost, configuredCodeHosts, connectedCodeHosts, credentialExpiry, firstStoredHost, notConnectedMessage, sameCodeHost, codeHostLinks, codeHostTerms, DEFAULT_CODE_HOST_URLS, isBitbucket, mixedHostTerms, workspaceCodeHost, type CodeHostKind, type CodeHostLinks, type CodeHostTerms, type CredentialExpiry, type StoredCodeHosts } from "@gustwork/core";
import { azureDevOpsConnections, bitbucketConnections, githubApps, gitlabConnections, isHosted, onCodeHost, openSecret, recordDefaultCodeHost, recordedCodeHost, workspaces, type HostScope } from "@gustwork/db";
import { resolveAzureDevOps, storedAzureDevOps as decrypted, type AzureDevOpsConnection } from "@gustwork/forge-azure-devops";
import { resolveBitbucket, type BitbucketConnection } from "@gustwork/forge-bitbucket";
import { resolveGitLab, type GitLabConnection } from "@gustwork/forge-gitlab";
import { and, asc, eq, isNull, not, sql } from "drizzle-orm";
import { cache } from "react";
import { organization } from "./auth";
import { db } from "./db";
import { githubConnection, githubWeb, storedGitHubApp } from "./github";
import { UserError } from "./result";

/*
 * The install's code hosts (docs/code-hosts.md): GitHub, GitLab or Bitbucket with an access token, or Azure DevOps.
 * An install has a default host and may connect more (gustwork#212); each workspace is on one
 * (`workspaces.code_host`, null for the default). Pages ask here for what a change is called
 * ("pull request" or "merge request") and where things live on the web, for the workspace's host,
 * and never build a GitHub address themselves.
 */

/** The GitLab connection saved from the setup checklist, secrets still encrypted. */
export const storedGitLab = cache(async () => {
  const org = await organization();
  const [row] = await db.select().from(gitlabConnections).where(eq(gitlabConnections.organizationId, org.id));
  return row ?? null;
});

/** The Bitbucket connection saved from the setup checklist, secrets still encrypted. */
export const storedBitbucket = cache(async () => {
  const org = await organization();
  const [row] = await db.select().from(bitbucketConnections).where(eq(bitbucketConnections.organizationId, org.id));
  return row ?? null;
});

/** The Azure DevOps connection saved from the setup checklist, secrets still encrypted. */
export const storedAzureDevOps = cache(async () => {
  const org = await organization();
  const [row] = await db.select().from(azureDevOpsConnections).where(eq(azureDevOpsConnections.organizationId, org.id));
  return row ?? null;
});

const g = globalThis as unknown as { __gustworkGitLab?: Map<string, GitLabConnection>; __gustworkBitbucket?: Map<string, BitbucketConnection>; __gustworkAzureDevOps?: Map<string, AzureDevOpsConnection> };
const clients = (g.__gustworkGitLab ??= new Map());
const bbClients = (g.__gustworkBitbucket ??= new Map());
const azureClients = (g.__gustworkAzureDevOps ??= new Map());

/** What setup stored, for choosing hosts the way the worker does. */
const storedHosts = cache(async (): Promise<StoredCodeHosts> => {
  const [bitbucket, gitlab, azure, app, recorded] = await Promise.all([
    process.env.BITBUCKET_TOKEN ? null : storedBitbucket(),
    process.env.GITLAB_TOKEN ? null : storedGitLab(),
    azureDevOpsInEnv(process.env) ? null : storedAzureDevOps(),
    process.env.GITHUB_APP_ID ? null : storedGitHubApp(),
    recordedCodeHost(db),
  ]);
  const bb = bitbucket ? bitbucketKind(bitbucket.webUrl) : null;
  const first = firstStoredHost([["github", app?.createdAt], ["gitlab", gitlab?.createdAt], [bb ?? "bitbucket", bitbucket?.createdAt], ["azure-devops", azure?.createdAt]]);
  return { gitlab: Boolean(gitlab), azureDevOps: Boolean(azure), bitbucket: bb, github: Boolean(app), first, recorded };
});

/** Which code host this install uses by default, resolved like the worker does. */
export const codeHostKind = cache(async (): Promise<CodeHostKind> => {
  if (isHosted()) return "github";
  try {
    return chooseCodeHost(process.env, await storedHosts());
  } catch {
    // An unknown GUSTWORK_CODE_HOST: the worker says so at start. Pages fall back to GitHub's words.
    return "github";
  }
});

/** Every code host this install reaches, the default first (gustwork#212). One entry on a single-host install. */
export const codeHostKinds = cache(async (): Promise<CodeHostKind[]> => {
  if (isHosted()) return ["github"];
  try {
    return connectedCodeHosts(process.env, await storedHosts());
  } catch {
    return [await codeHostKind()];
  }
});

/**
 * Before a connection to `kind` is stored beside the hosts already in use (gustwork#212): the
 * workspaces that name no host are pinned to the current default, so nothing they do moves to the
 * new host, whatever later becomes the default. Returns the workspaces now on `kind`, for adding its
 * webhooks. Whether the default's credentials resolve right now doesn't matter: a workspace that
 * names no host is on the default whatever state its connection is in. On a fresh install there
 * is no workspace to pin, and `kind` becomes the default.
 */
export async function beforeConnecting(kind: CodeHostKind, organizationId: string): Promise<HostScope> {
  const current = await codeHostKind();
  const same = current === kind || (isBitbucket(current) && isBitbucket(kind));
  if (same) return { kind, fallback: kind };
  // Record the current default when something configures it, so the host stored next can't take its
  // place (`chooseCodeHost` prefers the recorded one), even when the current one lives only in .env.
  const configured = configuredCodeHosts(process.env, await storedHosts()).some((k) => k === current || (isBitbucket(k) && isBitbucket(current)));
  if (configured) await recordDefaultCodeHost(db, current, null);
  await db
    .update(workspaces)
    .set({ codeHost: current })
    .where(and(eq(workspaces.organizationId, organizationId), isNull(workspaces.codeHost)));
  return { kind, fallback: current };
}

/** Whether the install reaches `kind`; either Bitbucket answers for both, as they share one connection. */
const reaches = async (kind: CodeHostKind) => (await codeHostKinds()).some((k) => k === kind || (isBitbucket(k) && isBitbucket(kind)));

/** The code host a workspace is on: its own, else the install's default. */
export const workspaceHostKind = async (ws: { codeHost: string | null }): Promise<CodeHostKind> => workspaceCodeHost(ws.codeHost, await codeHostKind());

/**
 * Why no work can start in `ws`: nothing connects its code host, in the environment or from Admin → Setup
 * (gustwork#340). Null when something does. Credentials that are there but can't be used from here (a key
 * file only the worker can read, say) don't count as missing: the worker resolves them and says what is wrong.
 */
export async function notConnected(ws: { codeHost: string | null }): Promise<string | null> {
  const [kind, stored] = await Promise.all([workspaceHostKind(ws), storedHosts()]);
  return configuredCodeHosts(process.env, stored).some((k) => sameCodeHost(k, kind)) ? null : notConnectedMessage(kind);
}

/** Refuses to start work in a workspace whose code host isn't connected. Call it before writing anything. */
export async function assertConnected(ws: { codeHost: string | null }): Promise<void> {
  const problem = await notConnected(ws);
  if (problem) throw new UserError(problem);
}

/**
 * Among `others`, the workspaces on the same code host as `ws`. One change across repositories
 * (gustwork#213) stays on one host: its pull requests are linked, and its repositories read, through
 * that host's connection.
 */
export async function onHostOf<W extends { codeHost: string | null }>(ws: { codeHost: string | null }, others: W[]): Promise<W[]> {
  const fallback = await codeHostKind();
  const mine = workspaceCodeHost(ws.codeHost, fallback);
  return others.filter((w) => workspaceCodeHost(w.codeHost, fallback) === mine);
}

/**
 * For webhook routes, where nobody is signed in: the workspaces a delivery from `kind` may be about
 * (`onCodeHost` in @gustwork/db). Reads the connections directly, as the other `*ForWebhook` helpers
 * do (one organization per install); hosted Gustwork is GitHub only.
 */
export async function webhookHostScope(kind: CodeHostKind): Promise<HostScope> {
  if (isHosted()) return { kind, fallback: "github" };
  const one = async <T extends typeof gitlabConnections | typeof bitbucketConnections | typeof azureDevOpsConnections | typeof githubApps>(table: T) =>
    (await db.select({ webUrl: table.webUrl, createdAt: table.createdAt }).from(table as typeof gitlabConnections).orderBy(asc(table.createdAt)).limit(1))[0];
  const [gitlab, bitbucket, azure, app, recorded] = await Promise.all([
    process.env.GITLAB_TOKEN ? undefined : one(gitlabConnections),
    process.env.BITBUCKET_TOKEN ? undefined : one(bitbucketConnections),
    azureDevOpsInEnv(process.env) ? undefined : one(azureDevOpsConnections),
    process.env.GITHUB_APP_ID ? undefined : one(githubApps),
    recordedCodeHost(db),
  ]);
  const bb = bitbucket ? bitbucketKind(bitbucket.webUrl) : null;
  const first = firstStoredHost([["github", app?.createdAt], ["gitlab", gitlab?.createdAt], [bb ?? "bitbucket", bitbucket?.createdAt], ["azure-devops", azure?.createdAt]]);
  try {
    return { kind, fallback: chooseCodeHost(process.env, { gitlab: Boolean(gitlab), azureDevOps: Boolean(azure), bitbucket: bb, github: Boolean(app), first, recorded }) };
  } catch {
    return { kind, fallback: "github" };
  }
}

/** How this install reaches GitLab: GITLAB_TOKEN in .env, else the connection saved from setup. Null: not connected. */
export const gitlabConnection = cache(async (): Promise<GitLabConnection | null> => {
  if (!(await reaches("gitlab"))) return null;
  const row = process.env.GITLAB_TOKEN ? null : await storedGitLab();
  try {
    return resolveGitLab(process.env, row ? { webUrl: row.webUrl, token: await openSecret(db, row.organizationId, row.tokenEnc) } : null, clients);
  } catch {
    return null;
  }
});

/** How this install reaches Bitbucket: BITBUCKET_TOKEN in .env, else the connection saved from setup. Null: not connected. */
export const bitbucketConnection = cache(async (): Promise<BitbucketConnection | null> => {
  if (!(await reaches("bitbucket"))) return null;
  const row = process.env.BITBUCKET_TOKEN ? null : await storedBitbucket();
  try {
    return resolveBitbucket(process.env, row ? { webUrl: row.webUrl, workspace: row.scopePath, token: await openSecret(db, row.organizationId, row.tokenEnc) } : null, bbClients);
  } catch {
    return null;
  }
});

/** How this install reaches Azure DevOps: AZURE_DEVOPS_* in .env, else the connection saved from setup. Null: not connected. */
export const azureDevOpsConnection = cache(async (): Promise<AzureDevOpsConnection | null> => {
  if (!(await reaches("azure-devops"))) return null;
  const row = azureDevOpsInEnv(process.env) ? null : await storedAzureDevOps();
  try {
    return resolveAzureDevOps(process.env, row ? await decrypted(row, (org, sealed) => openSecret(db, org, sealed)) : null, azureClients);
  } catch {
    return null;
  }
});

export interface CodeHostInfo {
  kind: CodeHostKind;
  /** Where people open it, without a trailing slash. */
  web: string;
  terms: CodeHostTerms;
  links: CodeHostLinks;
  connected: boolean;
}

/**
 * Everything a page needs to name and link to a code host: the install's default, or `which` (a
 * workspace's: pass the workspace, or its kind). A page about one workspace passes it, so a GitLab
 * workspace says "merge request" on an install whose default is GitHub.
 */
export const codeHost = async (which?: Which): Promise<CodeHostInfo> => hostInfo(await kindOf(which));

/** A workspace (its own host), a kind, or nothing for the install's default. */
type Which = CodeHostKind | { codeHost: string | null } | null | undefined;
const kindOf = async (which: Which): Promise<CodeHostKind> => (which == null ? codeHostKind() : typeof which === "string" ? which : workspaceHostKind(which));

/** Every code host the install reaches, the default first: for a choice of host and for labels on mixed lists. */
export const codeHosts = cache(async (): Promise<CodeHostInfo[]> => Promise.all((await codeHostKinds()).map((k) => hostInfo(k))));

const hostInfo = cache(async (kind: CodeHostKind): Promise<CodeHostInfo> => {
  if (isBitbucket(kind)) {
    const bitbucket = await bitbucketConnection();
    const web = bitbucket?.web ?? (process.env.BITBUCKET_URL?.trim().replace(/\/+$/, "") || DEFAULT_CODE_HOST_URLS[kind]);
    return { kind, web, terms: codeHostTerms(kind), links: codeHostLinks(kind, web), connected: Boolean(bitbucket) };
  }
  const gitlab = kind === "gitlab" ? await gitlabConnection() : null;
  const azure = kind === "azure-devops" ? await azureDevOpsConnection() : null;
  const web = kind === "gitlab" ? (gitlab?.web ?? DEFAULT_CODE_HOST_URLS.gitlab) : kind === "azure-devops" ? (azure?.web ?? DEFAULT_CODE_HOST_URLS["azure-devops"]) : await githubWeb();
  const connected = kind === "gitlab" ? Boolean(gitlab) : kind === "azure-devops" ? Boolean(azure) : Boolean(await githubConnection());
  return { kind, web, terms: codeHostTerms(kind), links: codeHostLinks(kind, web), connected };
});

/**
 * When the code host's long-lived credential expires, from the date stored at connect time or the
 * environment's `*_EXPIRES_AT` (gustwork#209). Null when unknown or when nothing expires (GitHub, a managed identity).
 */
export const codeHostCredentialExpiry = cache(async (): Promise<CredentialExpiry | null> => {
  if (isHosted()) return null;
  // With several hosts (gustwork#212), the credential that runs out first.
  let soonest: CredentialExpiry | null = null;
  for (const kind of await codeHostKinds()) {
    if (kind === "github") continue;
    const expiry = credentialExpiry(process.env, kind, {
      gitlab: kind === "gitlab" && !process.env.GITLAB_TOKEN ? await storedGitLab() : null,
      bitbucket: isBitbucket(kind) && !process.env.BITBUCKET_TOKEN ? await storedBitbucket() : null,
      azureDevOps: kind === "azure-devops" && !azureDevOpsInEnv(process.env) ? await storedAzureDevOps() : null,
    });
    if (expiry && (!soonest || expiry.expiresOn < soonest.expiresOn)) soonest = expiry;
  }
  return soonest;
});

/**
 * The words for a list that mixes workspaces (Insights, the review inbox, My work, search): the
 * default host's on a single-host install, "PRs and MRs" once GitHub and GitLab are both connected (gustwork#212).
 */
export const listTerms = cache(async (): Promise<CodeHostTerms> => mixedHostTerms(await codeHostKinds()));

/**
 * Each workspace's code host, for lists that mix workspaces (gustwork#212): a row takes its own
 * host's sigil ("#" or "!") and, when the install has several, names it.
 */
export const workspaceHosts = cache(async (): Promise<(workspaceId: string) => CodeHostKind> => {
  const [fallback, rows] = await Promise.all([codeHostKind(), db.select({ id: workspaces.id, codeHost: workspaces.codeHost }).from(workspaces)]);
  const byId = new Map(rows.map((w) => [w.id, workspaceCodeHost(w.codeHost, fallback)] as const));
  return (workspaceId) => byId.get(workspaceId) ?? fallback;
});

/**
 * The code host another workspace already uses `repo` on, when that isn't `kind` (gustwork#212).
 * Pull requests are tracked per repository path and number for now, so the same path on two hosts
 * would mix up their changes: a new workspace on the second host is refused until they are
 * tracked per host. Null when the path is free or only on `kind`.
 */
export async function repoOnOtherHost(repo: string, kind: CodeHostKind): Promise<CodeHostKind | null> {
  const fallback = await codeHostKind();
  const [other] = await db
    .select({ codeHost: workspaces.codeHost })
    .from(workspaces)
    .where(and(sql`lower(${workspaces.repo}) = ${repo.toLowerCase()}`, not(onCodeHost({ kind, fallback }))))
    .limit(1);
  return other ? workspaceCodeHost(other.codeHost, fallback) : null;
}

/** The words for a code host, the install's default unless given: `(await hostTerms(ws)).change` is "pull request" or "merge request". */
export const hostTerms = async (which?: Which): Promise<CodeHostTerms> => codeHostTerms(await kindOf(which));

/**
 * The secret GitLab sends with webhook deliveries: GITLAB_WEBHOOK_SECRET, else the one made when
 * GitLab was connected under Admin → Setup. Null: webhooks aren't set up. Needs no signed-in
 * person, so it reads the connection directly (one organization per install).
 */
export async function gitlabWebhook(): Promise<{ secret: string; organizationId: string | null } | null> {
  if (isHosted()) return null;
  const [row] = await db.select({ secret: gitlabConnections.webhookSecretEnc, organizationId: gitlabConnections.organizationId, tokenEnc: gitlabConnections.tokenEnc, webUrl: gitlabConnections.webUrl }).from(gitlabConnections).orderBy(asc(gitlabConnections.createdAt)).limit(1);
  if (process.env.GITLAB_WEBHOOK_SECRET) return { secret: process.env.GITLAB_WEBHOOK_SECRET, organizationId: row?.organizationId ?? null };
  return row ? { secret: await openSecret(db, row.organizationId, row.secret), organizationId: row.organizationId } : null;
}

/** The GitLab connection for a webhook delivery, where nobody is signed in. */
export async function gitlabForWebhook(): Promise<GitLabConnection | null> {
  if (isHosted()) return null;
  const [row] = process.env.GITLAB_TOKEN ? [] : await db.select().from(gitlabConnections).orderBy(asc(gitlabConnections.createdAt)).limit(1);
  try {
    return resolveGitLab(process.env, row ? { webUrl: row.webUrl, token: await openSecret(db, row.organizationId, row.tokenEnc) } : null, clients);
  } catch {
    return null;
  }
}

/**
 * The secret Bitbucket signs webhook deliveries with: BITBUCKET_WEBHOOK_SECRET, else the one made
 * when Bitbucket was connected under Admin → Setup. Null: webhooks aren't set up. Needs no
 * signed-in person, so it reads the connection directly (one organization per install).
 */
export async function bitbucketWebhook(): Promise<{ secret: string; organizationId: string | null } | null> {
  if (isHosted()) return null;
  const [row] = await db.select({ secret: bitbucketConnections.webhookSecretEnc, organizationId: bitbucketConnections.organizationId }).from(bitbucketConnections).orderBy(asc(bitbucketConnections.createdAt)).limit(1);
  if (process.env.BITBUCKET_WEBHOOK_SECRET) return { secret: process.env.BITBUCKET_WEBHOOK_SECRET, organizationId: row?.organizationId ?? null };
  return row ? { secret: await openSecret(db, row.organizationId, row.secret), organizationId: row.organizationId } : null;
}

/** The Bitbucket connection for a webhook delivery, where nobody is signed in. */
export async function bitbucketForWebhook(): Promise<BitbucketConnection | null> {
  if (isHosted()) return null;
  const [row] = process.env.BITBUCKET_TOKEN ? [] : await db.select().from(bitbucketConnections).orderBy(asc(bitbucketConnections.createdAt)).limit(1);
  try {
    return resolveBitbucket(process.env, row ? { webUrl: row.webUrl, workspace: row.scopePath, token: await openSecret(db, row.organizationId, row.tokenEnc) } : null, bbClients);
  } catch {
    return null;
  }
}

/**
 * The password Azure DevOps' service hooks send: AZURE_DEVOPS_WEBHOOK_SECRET, else the one made when
 * Azure DevOps was connected under Admin → Setup. Null: service hooks aren't set up. Needs no
 * signed-in person, so it reads the connection directly (one organization per install).
 */
export async function azureDevOpsWebhook(): Promise<{ secret: string; organizationId: string | null } | null> {
  if (isHosted()) return null;
  const [row] = await db.select({ secret: azureDevOpsConnections.webhookSecretEnc, organizationId: azureDevOpsConnections.organizationId }).from(azureDevOpsConnections).orderBy(asc(azureDevOpsConnections.createdAt)).limit(1);
  if (process.env.AZURE_DEVOPS_WEBHOOK_SECRET) return { secret: process.env.AZURE_DEVOPS_WEBHOOK_SECRET, organizationId: row?.organizationId ?? null };
  return row ? { secret: await openSecret(db, row.organizationId, row.secret), organizationId: row.organizationId } : null;
}

/** The Azure DevOps connection for a service hook delivery, where nobody is signed in. */
export async function azureDevOpsForWebhook(): Promise<AzureDevOpsConnection | null> {
  if (isHosted()) return null;
  const [row] = azureDevOpsInEnv(process.env) ? [] : await db.select().from(azureDevOpsConnections).orderBy(asc(azureDevOpsConnections.createdAt)).limit(1);
  try {
    return resolveAzureDevOps(process.env, row ? await decrypted(row, (org, sealed) => openSecret(db, org, sealed)) : null, azureClients);
  } catch {
    return null;
  }
}

/** What the repository field accepts and says, for the host's own shape of path. */
export function repoField(kind: CodeHostKind): { pattern: string; hint: string } {
  if (kind === "gitlab") return { pattern: "[\\w.\\-]+(/[\\w.\\-]+)+", hint: "Group and project, as in its GitLab address. Subgroups work: acme/backend/payments-api." };
  if (kind === "azure-devops") return { pattern: "[\\w.\\-]+/[\\w.\\-]+/[\\w.\\-]+", hint: "Organization, project and repository, as in its Azure DevOps address: acme/Payments/payments-api." };
  if (kind === "bitbucket") return { pattern: "[\\w.\\-]+/[\\w.\\-]+", hint: "Workspace and repository, as in its Bitbucket address." };
  if (kind === "bitbucket-dc") return { pattern: "~?[\\w.\\-@]+/[\\w.\\-]+", hint: "Project key and repository, as in its Bitbucket address: PAY/payments-api. A personal repository: ~user/payments-api." };
  return { pattern: "[\\w.\\-]+/[\\w.\\-]+", hint: "Owner and name, as on GitHub." };
}

/** Whether the install's code host would accept the webhooks it sends: GitHub's App, or GitLab's, Bitbucket's or Azure DevOps' secret. */
export async function hostWebhookReady(kind: CodeHostKind, github: () => Promise<unknown>): Promise<boolean> {
  if (kind === "gitlab") return Boolean(await gitlabWebhook());
  if (isBitbucket(kind)) return Boolean(await bitbucketWebhook());
  if (kind === "azure-devops") return Boolean(await azureDevOpsWebhook());
  return Boolean(await github());
}
