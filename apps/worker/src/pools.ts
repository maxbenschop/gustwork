import {
  capHosts,
  capUnitWarmPools,
  imageProblem,
  imageRegistries,
  safeSubmoduleRepos,
  safeWorkspacePaths,
  submoduleHostPrefixes,
  unitEgressCeiling,
  unitImageProblem,
  type CodeHostKind,
  type Forge,
  type OrgPolicy,
  type SandboxFile,
  type SandboxProvider,
} from "@gustwork/core";
import { environmentFiles, environments, explicitOrganization, isHosted, loadOrgPolicy, loadTeamAccess, readStoredSecret, runs, workspaces, WrongSecretKeyError, type Db } from "@gustwork/db";
import { DEFAULT_ALLOWED_HOSTS, gitOriginUrl, prepareSandbox, proxyEnv, type EgressProxy, type GitGateway } from "@gustwork/egress";
import { asc, eq, gt } from "drizzle-orm";
import type { CodeHosts } from "./code-hosts";
import { liveWorkers, workerKey } from "./live-workers";
import { splitSubmoduleRepos } from "./repo-access";
import { allOrganizations, forEachOrganization, type OrganizationList } from "./scope";
import { WarmSandboxes, type WarmSandboxesDeps, type WarmTarget } from "./warm";

type Env = Record<string, string | undefined>;
type Environment = typeof environments.$inferSelect;

/** What the pool timer and runs need of the warm pools; `WarmSandboxes` in production. */
export type WarmPool = Pick<WarmSandboxes, "sync" | "retain" | "claim" | "close">;

/** How a workspace clones: blobless unless turned off, only its directories when it has any (gustwork#206), and the repositories its submodules may come from (gustwork#208). */
export const cloneOptions = (ws: { paths: string[]; partialClone: boolean; submoduleRepos: string[] }) => ({ partial: ws.partialClone, paths: safeWorkspacePaths(ws.paths), submodules: safeSubmoduleRepos(ws.submoduleRepos) });

/** The gateway's read-only grants for a workspace's submodule repositories: each mints its own token, scoped to that repository. */
export const submoduleGrants = (forge: Forge, repos: readonly string[] | undefined) => safeSubmoduleRepos(repos).map((repo) => ({ repo, remote: () => forge.gitRemote(repo) }));

/**
 * What an environment's sandboxes may reach. One a business unit owns is capped by the
 * organization's egress ceiling (docs/business-units.md): the web app refuses a wider list when
 * it is saved, and this also covers a ceiling tightened afterwards. Without an environment (the
 * organization has none to give the run) it is the built-in list, capped the same way.
 */
export function sandboxHosts(environment: { unitId: string | null; allowedHosts: string[] | null } | null, policy: OrgPolicy): string[] | null {
  if (environment && !environment.unitId) return environment.allowedHosts;
  return capHosts(environment?.allowedHosts ?? DEFAULT_ALLOWED_HOSTS, unitEgressCeiling(policy, DEFAULT_ALLOWED_HOSTS));
}

/** The organization the worker is working for right now (./scope.ts): a run's, or the one a timer is visiting. */
export function currentOrganization(): string {
  const id = explicitOrganization();
  if (!id) throw new Error("no organization in scope: sandboxes, pools and snapshots always belong to one");
  return id;
}

export interface PoolsDeps {
  db: Db;
  workerId: string;
  hosts: CodeHosts;
  egress: { proxy: Pick<EgressProxy, "lease">; host: string; port: number };
  git: Pick<GitGateway, "grant">;
  provider: SandboxProvider;
  /** GUSTWORK_SANDBOX_EGRESS=open: sandboxes reach the internet, and git still only through the proxy. */
  open: boolean;
  /** GUSTWORK_EGRESS_ALLOW: hosts every run may reach on top of its own. */
  globalAllow: string[];
  defaultImage: string;
  env?: Env;
  hosted?: () => boolean;
  organizations?: OrganizationList;
  /** Builds the warm pools; `new WarmSandboxes` unless a test passes its own. */
  makeWarm?: (deps: WarmSandboxesDeps) => WarmPool;
  log?: Pick<Console, "log" | "warn">;
  now?: () => number;
}

export type Pools = ReturnType<typeof warmPools>;

const WARM_LOOKBACK_MS = 7 * 24 * 3_600_000;

/*
 * Warm pools and repo snapshots (docs/architecture.md): for each repository with
 * runs in the last week, keep idle sandboxes started from a snapshot with the
 * repo cloned and `.gustwork/setup.sh` run. GUSTWORK_SANDBOX_POOL=off turns it off.
 *
 * One provider for every sandbox. Nothing run-specific goes into a sandbox
 * when it starts, so idle ones can wait in a pool: each run's proxy lease is
 * added to every command once the run claims its sandbox.
 */
export function warmPools(deps: PoolsDeps) {
  const { db, hosts, egress, git, open, globalAllow, defaultImage, env = process.env, hosted = isHosted, organizations = allOrganizations, log = console, now = Date.now } = deps;
  const enabled = (env.GUSTWORK_SANDBOX_POOL ?? "on") !== "off";
  const defaultPoolSize = Number(env.GUSTWORK_POOL_SIZE ?? "2");
  const defaultSnapshotMinutes = Number(env.GUSTWORK_SNAPSHOT_INTERVAL_MINUTES ?? "30");
  /** Hosted: an image's registry must be on the operator's list (GUSTWORK_IMAGE_REGISTRIES). The operator's own default image is exempt. */
  const allowedRegistries = imageRegistries(env.GUSTWORK_IMAGE_REGISTRIES);
  /** Allowed hosts per environment, refreshed with the warm targets, for snapshot builds. */
  const environmentHostsById = new Map<string, string[] | null>();
  /** The same for sandboxes without an environment, per organization: each has its own egress ceiling. */
  const noEnvironmentHosts = new Map<string, string[] | null>();
  /**
   * Config files per environment (registry mirrors, docs/air-gapped.md), decrypted, for snapshot builds:
   * the repo's setup script installs dependencies and needs them. Refreshed like the hosts above.
   */
  const environmentFilesById = new Map<string, SandboxFile[]>();
  /** Pools are off while no code host is connected (snapshot builds clone through it); kept so the pool timer says it once. */
  let paused = false;
  /** Pool targets already reported as refused, so the pool timer says it once. */
  const refusedTargets = new Set<string>();

  /** The lease's proxy URL is the sandbox's only git credential: it is worthless once the run ends. */
  const sandboxOrigin = (repo: string, proxyUrl: string, host: CodeHostKind) => ({
    url: gitOriginUrl(repo),
    gitConfig: { "http.proxy": proxyUrl, "http.proxyAuthMethod": "basic" },
    // A submodule's address on the workspace's code host is rewritten to the gateway (gustwork#208).
    insteadOf: submoduleHostPrefixes(host, hosts.connected(host) ? hosts.hostWeb(host) : ""),
  });

  const warm = (deps.makeWarm ?? ((d) => new WarmSandboxes(d)))({
    provider: deps.provider,
    worker: workerKey(deps.workerId),
    access: (target) => {
      // First: it throws while the code host isn't connected, and then no lease is taken that nothing would release.
      const host = (target.host as CodeHostKind | undefined) ?? hosts.kind();
      const forge = hosts.forgeFor(host);
      const environmentHosts = target.environmentId ? environmentHostsById.get(target.environmentId) : noEnvironmentHosts.get(target.organizationId);
      const lease = egress.proxy.lease({ allow: open ? [] : [...(environmentHosts ?? DEFAULT_ALLOWED_HOSTS), ...globalAllow] });
      const proxyUrl = lease.url(egress.host, egress.port);
      const revoke = git.grant(lease.token, { repo: target.repo, remote: () => forge.gitRemote(target.repo), readOnly: submoduleGrants(forge, target.clone?.submodules) });
      return {
        origin: sandboxOrigin(target.repo, proxyUrl, host),
        env: open ? {} : proxyEnv(proxyUrl, [egress.host]),
        prepare: open ? undefined : prepareSandbox,
        files: target.environmentId ? environmentFilesById.get(target.environmentId) : undefined,
        release: () => (revoke(), lease.release()),
      };
    },
    branchHead: async (repo, branch, target) => hosts.forgeFor((target.host as CodeHostKind | undefined) ?? hosts.kind()).branchHead!({ repo, branch }),
    now,
    log: (m) => log.log(m),
  });

  /**
   * Why `image` may not start a sandbox, or null. On hosted it must come from the operator's registries
   * (docs/hosted.md section 3, "Environment images"). An environment a business unit owns (`unitId`) must
   * also use an Approved sandbox image (gustwork#190), checked here as well as when it is saved, so
   * tightening the policy applies to queued runs and warm pools.
   */
  const imageRefusal = (image: string, unitId: string | null = null, policy: OrgPolicy | null = null): string | null =>
    unitImageProblem(policy, unitId, image) ?? (hosted() && image !== defaultImage ? imageProblem(image, allowedRegistries, env.GUSTWORK_K8S_SNAPSHOT_REPOSITORY) : null);

  /**
   * The config files of the current organization's environments, decrypted. A file that can't be
   * decrypted throws, naming the environment and the path: a run without its registry settings
   * would fail later and less clearly.
   */
  async function environmentConfigFiles(only?: Environment): Promise<Map<string, SandboxFile[]>> {
    const rows = await db
      .select()
      .from(environmentFiles)
      .where(only ? eq(environmentFiles.environmentId, only.id) : undefined)
      .orderBy(asc(environmentFiles.path));
    const out = new Map<string, SandboxFile[]>();
    for (const row of rows) {
      const file = `The config file ${row.path} of ${only ? `the ${only.name} environment` : `environment ${row.environmentId}`}`;
      let content: string;
      try {
        content = await readStoredSecret(db, row.organizationId, row.contentEnc, file);
      } catch (err) {
        if (err instanceof WrongSecretKeyError) throw err;
        throw new Error(`${file} can't be decrypted (${err instanceof Error ? err.message : String(err)}). Save it again in Admin → Environments.`);
      }
      out.set(row.environmentId, [...(out.get(row.environmentId) ?? []), { path: row.path, content }]);
    }
    return out;
  }

  function target(organizationId: string, environment: Environment | undefined, ws: { repo: string; codeHost: string | null; baseBranch: string; paths: string[]; partialClone: boolean; submoduleRepos: string[] }): WarmTarget {
    const host = hosts.hostOf(ws);
    return {
      organizationId,
      environmentId: environment?.id ?? null,
      environmentName: environment?.name ?? "default",
      image: environment?.image ?? defaultImage,
      repo: ws.repo,
      // Only a host other than the default is named, so a single-host install keeps its pools and snapshots.
      ...(host !== hosts.kind() ? { host } : {}),
      base: ws.baseBranch,
      clone: cloneOptions(ws),
      poolSize: enabled ? (environment?.poolSize ?? defaultPoolSize) : 0,
      snapshotIntervalMinutes: enabled ? (environment?.snapshotIntervalMinutes ?? defaultSnapshotMinutes) : 0,
    };
  }

  /** The current organization's repositories (per environment) that had runs lately: the ones worth keeping warm. */
  async function syncOrganization() {
    const organizationId = currentOrganization();
    const rows = await db
      .selectDistinct({ environmentId: runs.environmentId, repo: workspaces.repo, codeHost: workspaces.codeHost, baseBranch: workspaces.baseBranch, paths: workspaces.paths, partialClone: workspaces.partialClone, submoduleRepos: workspaces.submoduleRepos, teamId: workspaces.teamId })
      .from(runs)
      .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
      .where(gt(runs.createdAt, new Date(now() - WARM_LOOKBACK_MS)));
    const [envRows, policy] = await Promise.all([db.select().from(environments), loadOrgPolicy(db)]);
    noEnvironmentHosts.set(organizationId, sandboxHosts(null, policy));
    environmentHostsById.clear();
    for (const e of envRows) environmentHostsById.set(e.id, sandboxHosts(e, policy));
    // A file that can't be read leaves the snapshots without config files; the run itself reports it.
    const files = await environmentConfigFiles().catch((err) => (log.warn(`[pool] ${err instanceof Error ? err.message : String(err)}`), new Map<string, SandboxFile[]>()));
    for (const e of envRows) environmentFilesById.set(e.id, files.get(e.id) ?? []);
    const byId = new Map(envRows.map((e) => [e.id, e]));
    // A snapshot holds only the submodule repositories the workspace's team may use (gustwork#186): the same
    // rule a run applies to its own list, so a run claims a pool only when both came to the same repositories.
    // A workspace without a team is checked as one, the strictest reading; its runs follow the starter's teams.
    const teamRows = rows.some((r) => r.submoduleRepos.length) ? await loadTeamAccess(db) : [];
    const checked = await Promise.all(
      rows.map(async (r) => {
        const { allowed, dropped } = await splitSubmoduleRepos(db, teamRows, r.teamId ? [r.teamId] : [], safeSubmoduleRepos(r.submoduleRepos));
        const key = `${organizationId}|submodules|${r.repo}|${r.teamId}|${dropped.join(",")}`;
        if (dropped.length && !refusedTargets.has(key)) {
          refusedTargets.add(key);
          log.warn(`[pool] snapshots of ${r.repo} in organization ${organizationId} leave out ${dropped.length === 1 ? "submodule repository" : "submodule repositories"} ${dropped.join(", ")}: the workspace's team may not use ${dropped.length === 1 ? "it" : "them"}.`);
        }
        return { ...r, submoduleRepos: allowed };
      }),
    );
    const targets = checked
      .map((r) => target(organizationId, r.environmentId ? byId.get(r.environmentId) : undefined, r))
      .filter((t) => {
        const problem = imageRefusal(t.image, byId.get(t.environmentId ?? "")?.unitId ?? null, policy);
        const key = `${organizationId}|${t.environmentId}|${t.image}`;
        if (problem && !refusedTargets.has(key)) {
          refusedTargets.add(key);
          log.warn(`[pool] no pool for environment ${t.environmentName} of organization ${organizationId}: ${problem}`);
        }
        return !problem;
      });
    // Warm sandboxes per unit (gustwork#216): a unit's environments together keep at most the policy's cap.
    const capped = capUnitWarmPools(targets, (t) => byId.get(t.environmentId ?? "")?.unitId ?? null, policy);
    await warm.sync(organizationId, enabled && !paused ? capped : []);
  }

  /**
   * Every organization's pools, one organization at a time and scoped to it. Then what nothing uses any
   * more is removed, also while pools are off: the snapshots of organizations that no longer exist, and
   * those of workers that stopped.
   */
  async function syncAll() {
    const ids = await organizations();
    if (enabled && !hosts.connected()) {
      if (!paused) log.warn("[pool] no warm pools or snapshots while no code host is connected; they start once an owner connects one under Admin → Setup.");
      paused = true;
    } else if (paused) {
      paused = false;
      log.log("[pool] code host connected; warm pools and snapshots start again.");
    }
    if (enabled) await forEachOrganization("pool", syncOrganization, async () => ids);
    const live = await liveWorkers(db, deps.workerId, now());
    await warm.retain(ids, {
      // Another organization's are removed on hosted only: a self-hosted Docker daemon or data directory may be shared with another install.
      stored: hosted(),
      // One that names no worker is from before they did, so another worker that runs now may have made it.
      gone: (worker) => (worker === undefined ? live.size === 1 : !live.has(worker)),
    });
  }

  return {
    warm,
    enabled,
    paused: () => paused,
    target,
    syncAll,
    syncOrganization,
    imageRefusal,
    sandboxOrigin,
    environmentConfigFiles,
    environmentHostsById,
    noEnvironmentHosts,
    environmentFilesById,
  };
}
