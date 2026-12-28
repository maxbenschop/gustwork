import { readFileSync } from "node:fs";
import { azureDevOpsConnections, bitbucketConnections, CURRENT_ORGANIZATION, githubApps, gitlabConnections, openSecret, organizations, recordedCodeHost, schemaStatus, secretsStatus, systemReports, type Db, type SystemCheck } from "@gustwork/db";
import { runDoctor, systemContext, type DoctorContext, type GitHubAccess } from "@gustwork/doctor";
import { azureDevOpsInEnv, bitbucketKind, chooseCodeHost, connectedCodeHosts, EXPIRY_ENV, firstStoredHost, isBitbucket, type CodeHostKind } from "@gustwork/core";
import { resolveBitbucket } from "@gustwork/forge-bitbucket";
import { checkAzureDevOps, resolveAzureDevOps, storedAzureDevOps } from "@gustwork/forge-azure-devops";
import { resolveGitHub } from "@gustwork/forge-github";
import { resolveGitLab } from "@gustwork/forge-gitlab";
import { asc, desc, eq, notInArray, sql } from "drizzle-orm";

/** How many reports to keep for Admin → System. */
const KEEP = 20;

type Env = Record<string, string | undefined>;

/**
 * What the doctor checks read from the database and the environment, resolved the way the
 * worker and the web app resolve them: GitHub from .env, else the App stored by the setup
 * checklist, else a personal token; the public address from setup, else GUSTWORK_URL.
 */
export function doctorContext(db: Db, env: Env = process.env): DoctorContext {
  const storedApp = async () => (await db.select().from(githubApps).orderBy(asc(githubApps.createdAt)).limit(1))[0];
  const hosted = env.GUSTWORK_HOSTED === "1";
  const storedGitLab = async () => (hosted || env.GITLAB_TOKEN ? undefined : (await db.select().from(gitlabConnections).orderBy(asc(gitlabConnections.createdAt)).limit(1))[0]);
  const storedBitbucket = async () => (hosted || env.BITBUCKET_TOKEN ? undefined : (await db.select().from(bitbucketConnections).orderBy(asc(bitbucketConnections.createdAt)).limit(1))[0]);
  const storedAzure = async () => (hosted || azureDevOpsInEnv(env) ? undefined : (await db.select().from(azureDevOpsConnections).orderBy(asc(azureDevOpsConnections.createdAt)).limit(1))[0]);
  /** Which hosts (the default first), and the stored rows they were chosen from. */
  const host = async () => {
    const [gitlab, bitbucket, azure, app] = await Promise.all([storedGitLab(), storedBitbucket(), storedAzure(), env.GITHUB_APP_ID ? undefined : storedApp()]);
    const bb = bitbucket ? bitbucketKind(bitbucket.webUrl) : null;
    const first = firstStoredHost([["github", app?.createdAt], ["gitlab", gitlab?.createdAt], [bb ?? "bitbucket", bitbucket?.createdAt], ["azure-devops", azure?.createdAt]]);
    const recorded = hosted ? null : await recordedCodeHost(db);
    const stored = { gitlab: Boolean(gitlab), azureDevOps: Boolean(azure), bitbucket: bb, github: Boolean(app), first, recorded };
    return { kind: chooseCodeHost(env, stored, hosted), kinds: connectedCodeHosts(env, stored, hosted), gitlab, bitbucket, azure };
  };
  /** Whether one host's webhook deliveries can be verified: a secret in .env, or one stored with its connection. */
  const webhookSecretFor = async (kind: CodeHostKind): Promise<boolean> => {
    const { gitlab, bitbucket, azure } = await host();
    if (kind === "gitlab") return Boolean(env.GITLAB_WEBHOOK_SECRET) || Boolean(gitlab?.webhookSecretEnc);
    if (isBitbucket(kind)) return Boolean(env.BITBUCKET_WEBHOOK_SECRET) || Boolean(bitbucket?.webhookSecretEnc);
    if (kind === "azure-devops") return Boolean(env.AZURE_DEVOPS_WEBHOOK_SECRET) || Boolean(azure?.webhookSecretEnc);
    return Boolean(env.GITHUB_WEBHOOK_SECRET) || (!env.GITHUB_APP_ID && Boolean((await storedApp())?.webhookSecretEnc));
  };
  /** How one host is reached, for its check. */
  const access = async (kind: CodeHostKind): Promise<GitHubAccess | null> => {
    const { gitlab, bitbucket, azure } = await host();
    if (isBitbucket(kind)) {
      const token = env.BITBUCKET_TOKEN || (bitbucket ? await openSecret(db, bitbucket.organizationId, bitbucket.tokenEnc) : "");
      const conn = resolveBitbucket(env, bitbucket ? { webUrl: bitbucket.webUrl, token, workspace: bitbucket.scopePath } : null);
      return conn ? { kind: conn.kind, source: conn.source, web: conn.web, token, workspace: conn.workspace, expiresAt: conn.source === "env" ? env[EXPIRY_ENV.bitbucket] : bitbucket?.tokenExpiresAt } : null;
    }
    if (kind === "azure-devops") {
      const conn = resolveAzureDevOps(env, azure ? await storedAzureDevOps(azure, (org, sealed) => openSecret(db, org, sealed)) : null);
      const expiresAt = conn?.source === "env" ? env[EXPIRY_ENV["azure-devops"]] : azure?.secretExpiresAt;
      return conn ? { kind: "azure-devops", source: conn.source, web: conn.web, organization: conn.organization, check: () => checkAzureDevOps(conn.client), expiresAt } : null;
    }
    if (kind === "gitlab") {
      const conn = resolveGitLab(env, gitlab ? { webUrl: gitlab.webUrl, token: await openSecret(db, gitlab.organizationId, gitlab.tokenEnc) } : null);
      return conn ? { kind: "gitlab", source: conn.source, web: conn.web, token: env.GITLAB_TOKEN || (await openSecret(db, gitlab!.organizationId, gitlab!.tokenEnc)), expiresAt: conn.source === "env" ? env[EXPIRY_ENV.gitlab] : gitlab?.tokenExpiresAt } : null;
    }
    const row = env.GITHUB_APP_ID ? undefined : await storedApp();
    const stored = row ? { appId: row.appId, privateKey: await openSecret(db, row.organizationId, row.privateKeyEnc), webUrl: row.webUrl, apiUrl: row.apiUrl } : null;
    const conn = resolveGitHub(env, (p) => readFileSync(p, "utf8"), stored);
    if (!conn) return null;
    const api = conn.urls.api || "https://api.github.com";
    if (conn.kind === "app") return { kind: "app", source: conn.source === "database" ? "database" : "env", api, jwt: () => conn.app!.jwt() };
    return { kind: "token", api, token: env.GITHUB_TOKEN! };
  };
  return {
    ...systemContext(
      {
        query: async <T>(text: string) => (await db.execute(sql.raw(text))).rows as T[],
        decrypt: (payload, organizationId) => openSecret(db, organizationId, payload),
        secrets: () => secretsStatus(db),
        schema: () => schemaStatus({ query: async (text) => ({ rows: (await db.execute(sql.raw(text))).rows }) }),
        github: async () => access((await host()).kind),
        // Every other connected host (gustwork#212). One whose settings can't be used is reported, not thrown.
        otherCodeHosts: async () => {
          const { kinds } = await host();
          const out: ({ kind: string; error: string } | GitHubAccess)[] = [];
          for (const kind of kinds.slice(1)) {
            try {
              const a = await access(kind);
              if (a) out.push(a);
            } catch (err) {
              out.push({ kind, error: err instanceof Error ? err.message : String(err) });
            }
          }
          return out;
        },
        webhookSecret: async () => webhookSecretFor((await host()).kind),
        // Every connected host's (gustwork#212): each webhook route checks its own secret.
        webhookSecrets: async () => {
          const { kinds } = await host();
          return Promise.all(kinds.map(async (kind) => ({ kind, ok: await webhookSecretFor(kind) })));
        },
        publicUrl: async () => {
          // The organization `db` is scoped to: on a self-hosted install, its only one. Hosted: GUSTWORK_URL.
          const [org] = await db.select({ baseUrl: organizations.baseUrl }).from(organizations).where(eq(organizations.id, CURRENT_ORGANIZATION));
          // Hosted never requests an address an organization typed in (docs/hosted.md section 3).
          return ((env.GUSTWORK_HOSTED === "1" ? "" : org?.baseUrl) || env.GUSTWORK_URL || "").replace(/\/+$/, "") || null;
        },
      },
      env,
    ),
    // This runs where the worker runs (the worker itself, or `gustwork doctor`): its sandbox settings count.
    worker: true,
  };
}

/** Runs the `gustwork doctor` checks from this process and saves the report (unless the database is what's broken). */
export async function checkSystem(db: Db, env: Env = process.env): Promise<SystemCheck[]> {
  const checks = await runDoctor(doctorContext(db, env));
  try {
    await db.insert(systemReports).values({ checks });
    const recent = db.select({ id: systemReports.id }).from(systemReports).orderBy(desc(systemReports.createdAt)).limit(KEEP);
    await db.delete(systemReports).where(notInArray(systemReports.id, recent));
  } catch {
    // The report says why: the database or migrations check failed.
  }
  return checks;
}
