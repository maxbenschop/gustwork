import { readFileSync } from "node:fs";
import {
  azureDevOpsInEnv,
  bitbucketKind,
  chooseCodeHost,
  codeHostTerms,
  configuredCodeHosts,
  connectedCodeHosts,
  defaultHostToRecord,
  firstStoredHost,
  isBitbucket,
  notConnectedMessage,
  sameCodeHost,
  workspaceCodeHost,
  type CodeHost,
  type CodeHostKind,
  type Forge,
  type ForgeInsights,
  type IssueTracker,
} from "@gustwork/core";
import { azureDevOpsConnections, bitbucketConnections, explicitOrganization, githubApps, gitlabConnections, isHosted, mintableInstallations, openSecret, recordDefaultCodeHost, recordedCodeHost, type Db } from "@gustwork/db";
import { AzureDevOpsCodeHost, AzureDevOpsForge, resolveAzureDevOps, storedAzureDevOps, type AzureDevOpsConnection } from "@gustwork/forge-azure-devops";
import { bitbucketCodeHost, bitbucketForge, resolveBitbucket, type BitbucketConnection } from "@gustwork/forge-bitbucket";
import { GitHubCodeHost, GitHubForge, resolveGitHub, type AuthOptions, type GitHubApp, type GitHubAuth, type GitHubConnection, type InstallationScope } from "@gustwork/forge-github";
import { GitLabCodeHost, GitLabForge, resolveGitLab, type GitLabConnection } from "@gustwork/forge-gitlab";
import { asc } from "drizzle-orm";
import { NotConnected } from "./scope";

type Env = Record<string, string | undefined>;

export interface CodeHostsDeps {
  db: Db;
  env?: Env;
  /** Hosted Gustwork: GitHub only, one public App, tokens only from the installations an organization claimed. Defaults to `isHosted()`. */
  hosted?: () => boolean;
  readFile?: (path: string) => string;
  log?: Pick<Console, "log" | "warn">;
  now?: () => number;
}

export type CodeHosts = ReturnType<typeof codeHosts>;

/** How things stand: the default host, every host the install reaches, and each one's connection. */
export interface Connections {
  kind: CodeHostKind;
  kinds: CodeHostKind[];
  gitlab: GitLabConnection | null;
  bitbucket: BitbucketConnection | null;
  azureDevOps: AzureDevOpsConnection | null;
  github: GitHubConnection | null;
}

/** Hosted: how long the installations an organization may mint tokens from are remembered. */
const SCOPE_TTL_MS = 10_000;

/*
 * The code hosts (docs/code-hosts.md). An install has a default host and may connect more
 * (gustwork#212): GitHub, GitLab or Bitbucket (Cloud or Data Center) with an access token from
 * `.env` (`GITLAB_TOKEN`, `BITBUCKET_TOKEN`) or the setup checklist, or Azure DevOps with a service
 * principal, managed identity or personal access token from either. A workspace names its host
 * (`workspaces.code_host`; null is the default). Hosted Gustwork is GitHub only. The rest of the
 * worker asks `forgeFor(hostOf(ws))` and never names a host.
 *
 * Credentials stay in this process (docs/security.md): sandboxes reach a host only through the git gateway.
 */
export function codeHosts({ db, env = process.env, hosted = isHosted, readFile = (p) => readFileSync(p, "utf8"), log = console, now = Date.now }: CodeHostsDeps) {
  let hostKind: CodeHostKind = "github";
  /** Every host the install reaches, the default first (`connectedCodeHosts`). */
  let hostKinds: CodeHostKind[] = ["github"];
  let ghConn: GitHubConnection | null = null;
  const appCache = new Map<string, GitHubApp>();
  let glConn: GitLabConnection | null = null;
  const glCache = new Map<string, GitLabConnection>();
  let bbConn: BitbucketConnection | null = null;
  const bbCache = new Map<string, BitbucketConnection>();
  let azConn: AzureDevOpsConnection | null = null;
  const azCache = new Map<string, AzureDevOpsConnection>();
  /** Connections that couldn't be resolved, by host, so the refresh says it once rather than every minute. */
  const hostProblems = new Map<CodeHostKind, string>();

  /**
   * Hosted: the installations the organization being worked for (`withOrganization`) may mint tokens
   * from. Outside any organization: none. Remembered for a few seconds per organization, since a
   * long-lived forge asks before every request; letting go of an installation takes effect within that.
   */
  const scopes = new Map<string, { at: number; ids: Promise<number[]> }>();
  const installationScope: InstallationScope = () => {
    const org = explicitOrganization();
    if (!org) return Promise.resolve([]);
    const hit = scopes.get(org);
    if (hit && now() - hit.at < SCOPE_TTL_MS) return hit.ids;
    const ids = mintableInstallations(db);
    ids.catch(() => scopes.get(org)?.ids === ids && scopes.delete(org));
    if (scopes.size > 1000) scopes.clear();
    scopes.set(org, { at: now(), ids });
    return ids;
  };

  /**
   * Re-resolves how to reach GitHub: GITHUB_APP_ID in .env, else the App stored in the
   * database by the setup checklist, else GITHUB_TOKEN. Runs on start, before every run and
   * every minute, so an App created from the setup checklist works without a restart.
   */
  async function refreshGitHub(): Promise<GitHubConnection | null> {
    const [row] = env.GITHUB_APP_ID ? [] : await db.select().from(githubApps).orderBy(asc(githubApps.createdAt)).limit(1);
    const stored = row ? { appId: row.appId, privateKey: await openSecret(db, row.organizationId, row.privateKeyEnc), webUrl: row.webUrl, apiUrl: row.apiUrl } : null;
    const resolved = resolveGitHub(env, readFile, stored, appCache);
    // Hosted (HALL-50): one public App for every organization. Every token, cached or new, comes only
    // from the installations the organization being worked for has claimed.
    const conn = resolved && hosted() ? { ...resolved, auth: (opts?: AuthOptions) => resolved.auth({ ...opts, installations: installationScope }) } : resolved;
    // Keep the same object while nothing changed, so long-lived forges keep their caches.
    if (!conn) ghConn = null;
    else if (!ghConn || ghConn.app !== conn.app || ghConn.kind !== conn.kind || ghConn.urls.api !== conn.urls.api) ghConn = conn;
    return ghConn;
  }

  /**
   * Re-reads which code hosts this install uses and how to reach each. Runs on start, before every run
   * and every minute. One host's broken settings leave the others working; only the default host's throw.
   */
  async function refresh(): Promise<void> {
    const isHostedNow = hosted();
    const [row] = isHostedNow || env.GITLAB_TOKEN ? [] : await db.select().from(gitlabConnections).orderBy(asc(gitlabConnections.createdAt)).limit(1);
    const [bbRow] = isHostedNow || env.BITBUCKET_TOKEN ? [] : await db.select().from(bitbucketConnections).orderBy(asc(bitbucketConnections.createdAt)).limit(1);
    const [azRow] = isHostedNow || azureDevOpsInEnv(env) ? [] : await db.select().from(azureDevOpsConnections).orderBy(asc(azureDevOpsConnections.createdAt)).limit(1);
    const [ghRow] = isHostedNow || env.GITHUB_APP_ID ? [] : await db.select({ createdAt: githubApps.createdAt }).from(githubApps).orderBy(asc(githubApps.createdAt)).limit(1);
    const bitbucket = bbRow ? bitbucketKind(bbRow.webUrl) : null;
    const first = firstStoredHost([["github", ghRow?.createdAt], ["gitlab", row?.createdAt], [bitbucket ?? "bitbucket", bbRow?.createdAt], ["azure-devops", azRow?.createdAt]]);
    const recorded = isHostedNow ? null : await recordedCodeHost(db);
    const stored = { gitlab: Boolean(row), azureDevOps: Boolean(azRow), bitbucket, github: Boolean(ghRow), first, recorded };
    hostKind = chooseCodeHost(env, stored, isHostedNow);
    hostKinds = connectedCodeHosts(env, stored, isHostedNow);
    // The default stays put once in use, however another host is added (gustwork#212): record it, and
    // with several hosts pin the workspaces that name none to it.
    if (!isHostedNow) {
      const record = defaultHostToRecord(env, stored);
      const configured = configuredCodeHosts(env, stored).some((k) => sameCodeHost(k, hostKind));
      const pinned = await recordDefaultCodeHost(db, record, configured && hostKinds.length > 1 ? hostKind : null);
      if (record) log.log(`[code host] the default code host is ${codeHostTerms(hostKind).name}`);
      if (pinned) log.log(`[code host] ${pinned} workspace${pinned === 1 ? "" : "s"} kept on ${codeHostTerms(hostKind).name}, the default code host`);
    }
    /** Resolves one host's connection; a host other than the default that fails is left out and said once. */
    const resolve = async <T>(kind: CodeHostKind, run: () => T | Promise<T>): Promise<T | null> => {
      if (!hostKinds.some((k) => k === kind || (isBitbucket(k) && isBitbucket(kind)))) return null;
      try {
        const conn = await run();
        hostProblems.delete(kind);
        return conn;
      } catch (err) {
        if (kind === hostKind || (isBitbucket(kind) && isBitbucket(hostKind))) throw err;
        const message = err instanceof Error ? err.message : String(err);
        if (hostProblems.get(kind) !== message) log.warn(`[code host] ${codeHostTerms(kind).name} can't be used: ${message}`);
        hostProblems.set(kind, message);
        return null;
      }
    };
    glConn = await resolve("gitlab", async () => resolveGitLab(env, row ? { webUrl: row.webUrl, token: await openSecret(db, row.organizationId, row.tokenEnc) } : null, glCache));
    bbConn = await resolve("bitbucket", async () => resolveBitbucket(env, bbRow ? { webUrl: bbRow.webUrl, workspace: bbRow.scopePath, token: await openSecret(db, bbRow.organizationId, bbRow.tokenEnc) } : null, bbCache));
    azConn = await resolve("azure-devops", async () => resolveAzureDevOps(env, azRow ? await storedAzureDevOps(azRow, (org, sealed) => openSecret(db, org, sealed)) : null, azCache));
    if (hostKinds.includes("github")) await resolve("github", refreshGitHub);
    else ghConn = null;
  }

  const connections = (): Connections => ({ kind: hostKind, kinds: hostKinds, gitlab: glConn, bitbucket: bbConn, azureDevOps: azConn, github: ghConn });

  /** Whether a code host is connected (any, when none is named): without one no run can start, so there is nothing to keep warm. */
  function connected(kind?: CodeHostKind): boolean {
    if (!kind) return hostKinds.some((k) => connected(k));
    if (kind === "gitlab") return !!glConn;
    if (isBitbucket(kind)) return !!bbConn;
    if (kind === "azure-devops") return !!azConn;
    return !!ghConn;
  }

  /** The current GitHub connection; throws a message that says how to fix it when GitHub isn't connected. */
  function gh(): GitHubConnection {
    if (!ghConn) throw new NotConnected(notConnectedMessage("github"));
    return ghConn;
  }
  function bb(): BitbucketConnection {
    if (!bbConn) throw new NotConnected(notConnectedMessage("bitbucket"));
    return bbConn;
  }
  function gl(): GitLabConnection {
    if (!glConn) throw new NotConnected(notConnectedMessage("gitlab"));
    return glConn;
  }
  function az(): AzureDevOpsConnection {
    if (!azConn) throw new NotConnected(notConnectedMessage("azure-devops"));
    return azConn;
  }

  /** Credentials that follow the current GitHub connection, for clients built once at start. */
  const github = { auth: (opts?: AuthOptions): GitHubAuth => gh().auth(opts) };
  /** Where the current connection's GitHub lives: github.com, or GitHub Enterprise Server. */
  const githubUrls = () => ghConn?.urls ?? { api: env.GITHUB_API_URL || undefined, web: env.GITHUB_URL || undefined };

  /** The code host a workspace is on: its own (`workspaces.code_host`), else the install's default. */
  const hostOf = (ws: { codeHost: string | null }): CodeHostKind => workspaceCodeHost(ws.codeHost, hostKind);

  /**
   * A forge for one code host. `opts` narrow a GitHub App's tokens; GitLab's, Bitbucket's and Azure
   * DevOps' credentials can't be narrowed. A Bitbucket workspace uses the Bitbucket connection, Cloud or Data Center.
   */
  const forgeFor = (kind: CodeHostKind, opts?: AuthOptions): Forge & ForgeInsights & IssueTracker => {
    if (kind === "gitlab") return new GitLabForge(gl().client);
    if (isBitbucket(kind)) return bitbucketForge(bb().client);
    if (kind === "azure-devops") return new AzureDevOpsForge(az().client);
    return new GitHubForge(github.auth(opts), githubUrls());
  };

  /** Where people open a code host (the default one unless named): for links in what agents and people read. */
  const hostWeb = (kind: CodeHostKind = hostKind) =>
    (kind === "gitlab" ? gl().web : isBitbucket(kind) ? bb().web : kind === "azure-devops" ? az().web : (githubUrls().web ?? "https://github.com")).replace(/\/+$/, "");

  /** One forge for stack syncing, kept while the connection stays the same so GitHub's ETag cache makes unchanged PRs free to re-check. */
  let syncForgeFor: { conn: GitHubConnection; forge: GitHubForge } | null = null;
  const syncForge = (kind: CodeHostKind = hostKind): Forge => {
    if (kind !== "github") return forgeFor(kind);
    const conn = gh();
    if (syncForgeFor?.conn !== conn) syncForgeFor = { conn, forge: new GitHubForge(conn.auth(), conn.urls) };
    return syncForgeFor.forge;
  };

  /** One indexer host while the GitHub connection stays the same: its ETag cache makes checking unchanged repositories free. Its tokens re-mint as they expire. */
  let codeHostFor: { conn: GitHubConnection; host: GitHubCodeHost } | null = null;
  /**
   * Where the code search indexer reads one code host's repositories (the default unless named). `repos`, the ones
   * workspaces are on, tell what to list on Bitbucket Cloud when its connection names no workspace.
   */
  const codeHost = (kind: CodeHostKind = hostKind, repos: readonly string[] = []): CodeHost => {
    if (kind === "gitlab") return new GitLabCodeHost(gl().client);
    if (isBitbucket(kind)) return bitbucketCodeHost(bb(), repos);
    if (kind === "azure-devops") return new AzureDevOpsCodeHost(az().client);
    const conn = gh();
    if (codeHostFor?.conn !== conn) {
      const app = conn.app;
      codeHostFor = { conn, host: new GitHubCodeHost({ auth: conn.auth({ readOnly: true }), reachableRepos: app ? () => app.reachableRepos(hosted() ? installationScope : undefined) : undefined, ...conn.urls }) };
    }
    return codeHostFor.host;
  };

  /** One line per host on start: which is connected, which is the default, and what to do about one that isn't. */
  function describe(): void {
    const now = connections();
    for (const kind of now.kinds) {
      const which = kind === now.kind && now.kinds.length > 1 ? " (default)" : "";
      if (kind === "gitlab") log.log(now.gitlab ? `[gitlab] connected to ${now.gitlab.web}${which} (${now.gitlab.source === "env" ? "GITLAB_TOKEN" : "Admin → Setup"})` : "[gitlab] not connected yet; runs fail until an owner connects GitLab under Admin → Setup.");
      else if (isBitbucket(kind)) log.log(now.bitbucket ? `[bitbucket] connected to ${now.bitbucket.web}${which} (${now.bitbucket.source === "env" ? "BITBUCKET_TOKEN" : "Admin → Setup"})` : "[bitbucket] not connected yet; runs fail until an owner connects Bitbucket under Admin → Setup.");
      else if (kind === "azure-devops")
        log.log(now.azureDevOps ? `[azure-devops] connected to ${now.azureDevOps.web}/${now.azureDevOps.organization}${which} with a ${now.azureDevOps.client.authKind} (${now.azureDevOps.source === "env" ? ".env" : "Admin → Setup"})` : "[azure-devops] not connected yet; runs fail until an owner connects Azure DevOps under Admin → Setup.");
      else if (now.github?.kind === "token") log.warn("[github] using GITHUB_TOKEN, a long-lived personal token. Connect the GitHub App (Admin → Setup) before real use.");
      else if (!now.github) log.warn("[github] not connected yet; runs fail until an owner connects GitHub under Admin → Setup.");
      else if (which) log.log(`[github] connected${which}`);
    }
  }

  /** Reads the connections, says how they stand, and re-reads them every minute. Never throws: a broken connection is said and retried. */
  async function start(everyMs = 60_000): Promise<NodeJS.Timeout> {
    await refresh().catch((err) => log.warn("[code host]", err));
    describe();
    return setInterval(() => void refresh().catch((err) => log.warn("[code host] could not re-read the connection:", err)), everyMs).unref();
  }

  return {
    start,
    refresh,
    refreshGitHub,
    connections,
    connected,
    /** The install's default code host. */
    kind: () => hostKind,
    /** Every code host the install reaches, the default first. */
    kinds: () => hostKinds,
    hostOf,
    forgeFor,
    hostWeb,
    syncForge,
    codeHost,
    github,
    githubUrls,
    installationScope,
  };
}
