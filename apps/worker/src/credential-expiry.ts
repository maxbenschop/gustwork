import { azureDevOpsInEnv, bitbucketKind, chooseCodeHost, connectedCodeHosts, credentialExpiry, firstStoredHost, currentExpiryAlert, daysLeft, EXPIRY_ENV, expiryMessage, reachedExpiryAlerts, type CredentialExpiry, type DeliveryChannel } from "@gustwork/core";
import { azureDevOpsConnections, bitbucketConnections, credentialExpiryAlerts, githubApps, gitlabConnections, recordedCodeHost, users, workspaces, type Db } from "@gustwork/db";
import { notify } from "@gustwork/notify";
import { and, asc, eq } from "drizzle-orm";

type Env = Record<string, string | undefined>;

/**
 * When the install's code host credential expires (credentialExpiry in @gustwork/core), with the
 * host picked the way the worker picks it. `askGitLab`: GitLab's own answer, for a GITLAB_TOKEN
 * without GITLAB_TOKEN_EXPIRES_AT.
 */
export async function currentCredentialExpiry(db: Db, env: Env = process.env, askGitLab?: () => Promise<string | null>): Promise<CredentialExpiry | null> {
  return (await credentialExpiries(db, env, askGitLab, true))[0] ?? null;
}

/** The expiry of every connected code host's credential (gustwork#212), the default host's first. */
export async function credentialExpiries(db: Db, env: Env = process.env, askGitLab?: () => Promise<string | null>, defaultOnly = false): Promise<CredentialExpiry[]> {
  if (env.GUSTWORK_HOSTED === "1") return [];
  const [gitlab] = env.GITLAB_TOKEN ? [] : await db.select().from(gitlabConnections).orderBy(asc(gitlabConnections.createdAt)).limit(1);
  const [bitbucket] = env.BITBUCKET_TOKEN ? [] : await db.select().from(bitbucketConnections).orderBy(asc(bitbucketConnections.createdAt)).limit(1);
  const [azure] = azureDevOpsInEnv(env) ? [] : await db.select().from(azureDevOpsConnections).orderBy(asc(azureDevOpsConnections.createdAt)).limit(1);
  const [app] = env.GITHUB_APP_ID ? [] : await db.select({ createdAt: githubApps.createdAt }).from(githubApps).orderBy(asc(githubApps.createdAt)).limit(1);
  const bb = bitbucket ? bitbucketKind(bitbucket.webUrl) : null;
  const first = firstStoredHost([["github", app?.createdAt], ["gitlab", gitlab?.createdAt], [bb ?? "bitbucket", bitbucket?.createdAt], ["azure-devops", azure?.createdAt]]);
  const stored = { gitlab: Boolean(gitlab), azureDevOps: Boolean(azure), bitbucket: bb, github: Boolean(app), first, recorded: await recordedCodeHost(db) };
  const kinds = defaultOnly ? [chooseCodeHost(env, stored)] : connectedCodeHosts(env, stored);
  const out: CredentialExpiry[] = [];
  for (const kind of kinds) {
    const gitlabSays = kind === "gitlab" && env.GITLAB_TOKEN && !env[EXPIRY_ENV.gitlab] ? await askGitLab?.().catch(() => null) : null;
    const expiry = credentialExpiry(env, kind, { gitlab, bitbucket, azureDevOps: azure }, gitlabSays);
    if (expiry) out.push(expiry);
  }
  return out;
}

export interface ExpiryAlertDeps {
  channels: Record<DeliveryChannel, boolean>;
  /** Sends the items with a send due now, as the worker does after any notify(). */
  deliver?: (ids: string[]) => Promise<void>;
  now?: Date;
}

/**
 * Tells the install's owners when its code host credential is 30, 14 and 3 days from expiring
 * (gustwork#209). Runs with the hourly doctor. Each level is sent once per credential, even with
 * several workers (the credential_expiry_alerts key); a credential first seen 10 days out sends
 * the 14-day alert and records the 30-day one, so it never arrives late. Returns the level sent.
 */
export async function sendCredentialExpiryAlerts(db: Db, expiry: CredentialExpiry | null, deps: ExpiryAlertDeps): Promise<number | null> {
  if (!expiry) return null;
  const now = deps.now ?? new Date();
  const days = daysLeft(expiry.expiresOn, now);
  const level = currentExpiryAlert(days);
  if (level === null) return null;
  // An inbox item belongs to a workspace (it is hidden from people who can't open it; owners open
  // every one). Without a workspace no run can fail yet: wait, and alert once there is one.
  const [ws] = await db.select({ id: workspaces.id }).from(workspaces).orderBy(asc(workspaces.createdAt)).limit(1);
  if (!ws) return null;
  const key = { host: expiry.host, expiresOn: expiry.expiresOn };
  const text = expiryMessage(expiry, now);
  // The level's marker and its inbox items commit together: if notify() fails, the marker rolls
  // back and the next hourly run tries again. The key still stops two workers both sending it.
  const sent = await db.transaction(async (tx) => {
    const [fresh] = await tx.insert(credentialExpiryAlerts).values({ ...key, days: level }).onConflictDoNothing().returning();
    // The levels already passed count as sent: a 30-day alert after the 14-day one would only confuse.
    const passed = reachedExpiryAlerts(days).filter((d) => d !== level);
    if (passed.length) await tx.insert(credentialExpiryAlerts).values(passed.map((d) => ({ ...key, days: d }))).onConflictDoNothing();
    if (!fresh) return null;
    const owners = await tx.select({ id: users.id }).from(users).where(and(eq(users.role, "owner"), eq(users.status, "active")));
    if (!owners.length) return [];
    return notify(tx as unknown as Db, { to: owners.map((o) => o.id), event: "credential_expiring", workspaceId: ws.id, sessionId: null, runId: null, title: `${expiry.name} ${expiry.what}`, latest: text, href: "/admin/setup#github", now }, deps.channels);
  });
  if (!sent) return null;
  console.log(`[code host] ${text}`);
  // Email and Slack go out after the commit, so they never announce an alert that rolled back.
  if (sent.length && deps.deliver) await deps.deliver(sent);
  return level;
}
