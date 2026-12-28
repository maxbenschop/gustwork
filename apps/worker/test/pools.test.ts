import type { CodeHostKind, Forge } from "@gustwork/core";
import { encryptSecret, environmentFiles, environments, explicitOrganization, organizations, runs, sandboxWorkers, scopedDb, workspaces } from "@gustwork/db";
import { migratedPglite, pglitePool, pgliteSystemDb } from "@gustwork/db/testing";
import { prepareSandbox } from "@gustwork/egress";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeHosts } from "../src/code-hosts";
import { cloneOptions, sandboxHosts, warmPools, type PoolsDeps } from "../src/pools";
import { NotConnected } from "../src/scope";
import type { WarmSandboxes, WarmSandboxesDeps, WarmTarget } from "../src/warm";

/*
 * The worker's warm-pool wiring (HALL-151: split out of index.ts, where the start-up crash of
 * gustwork#170 was): which repositories get pools, and that nothing is built or leased while no code
 * host is connected. Against PGlite with the real migrations, scoped like the worker's handle.
 */
const pg = await migratedPglite();
const system = pgliteSystemDb(pg);
const [org] = await system.insert(organizations).values({ name: "Acme" }).returning();
const orgId = org!.id;
const db = scopedDb(pglitePool(pg, { role: null }), async () => explicitOrganization() ?? orgId);
afterAll(async () => {
  await pg.close();
});

/** Code hosts that are all connected, or none. */
function fakeHosts(state: { connected: boolean }): CodeHosts {
  const forge = { gitRemote: async (repo: string) => ({ url: `https://github.com/${repo}.git`, headers: {} }), branchHead: async () => "c1" } as unknown as Forge;
  return {
    kind: () => "github",
    connected: () => state.connected,
    forgeFor: () => {
      if (!state.connected) throw new NotConnected("GitHub isn't connected. An owner can connect it under Admin → Setup.");
      return forge;
    },
    hostWeb: () => "https://github.com",
    hostOf: (ws: { codeHost: string | null }) => (ws.codeHost ?? "github") as CodeHostKind,
  } as unknown as CodeHosts;
}

function setup(opts: { connected?: boolean; env?: Record<string, string>; hosted?: boolean; open?: boolean } = {}) {
  const state = { connected: opts.connected ?? false };
  const synced: { org: string; targets: WarmTarget[] }[] = [];
  const retained: string[][] = [];
  const sweeps: Parameters<WarmSandboxes["retain"]>[1][] = [];
  const leases: { allow: string[]; released: boolean }[] = [];
  const grants: { repo: string; revoked: boolean }[] = [];
  const lines: string[] = [];
  let warmDeps: WarmSandboxesDeps | undefined;
  const deps: PoolsDeps = {
    db,
    workerId: "gustwork-worker-1:7:0a1b2c3d",
    hosts: fakeHosts(state),
    egress: {
      proxy: {
        lease: ({ allow }: { allow: string[] }) => {
          const lease = { allow, released: false };
          leases.push(lease);
          return { token: "t", url: (h: string, p: number) => `http://t@${h}:${p}`, release: () => void (lease.released = true) };
        },
      } as never,
      host: "proxy.local",
      port: 3128,
    },
    git: {
      grant: (_token: string, g: { repo: string }) => {
        const grant = { repo: g.repo, revoked: false };
        grants.push(grant);
        return () => void (grant.revoked = true);
      },
    } as never,
    provider: { create: async () => { throw new Error("no sandboxes in this test"); } },
    open: opts.open ?? false,
    globalAllow: ["extra.example.com"],
    defaultImage: "gustwork-sandbox:local",
    env: opts.env ?? {},
    hosted: () => opts.hosted ?? false,
    organizations: async () => [orgId],
    makeWarm: (d) => {
      warmDeps = d;
      return {
        sync: async (org: string, targets: WarmTarget[]) => void synced.push({ org, targets }),
        retain: async (ids, opts) => void (retained.push(ids), sweeps.push(opts)),
        claim: async (): Promise<never> => { throw new Error("not in this test"); },
        close: async () => {},
      };
    },
    log: { log: (m: string) => void lines.push(m), warn: (m: string) => void lines.push(m) },
  };
  const pools = warmPools(deps);
  return { pools, state, synced, retained, sweeps, leases, grants, lines, warmDeps: () => warmDeps! };
}

describe("warm pools", () => {
  beforeEach(async () => {
    await system.execute(sql`truncate workspaces, environments cascade`);
    const [ws] = await system.insert(workspaces).values({ organizationId: orgId, name: "API", repo: "acme/api", baseBranch: "main" }).returning();
    // A run in the last week makes the repository worth keeping warm; one older than that does not.
    await system.insert(runs).values([
      { organizationId: orgId, workspaceId: ws!.id, blueprint: "research", model: "m", harness: "native", status: "succeeded" },
    ]);
    const [old] = await system.insert(workspaces).values({ organizationId: orgId, name: "Old", repo: "acme/old" }).returning();
    await system.insert(runs).values({ organizationId: orgId, workspaceId: old!.id, blueprint: "research", model: "m", harness: "native", status: "succeeded", createdAt: new Date(Date.now() - 8 * 86_400_000) });
  });

  it("keeps no pools while no code host is connected, says so once, and starts again once one is", async () => {
    const { pools, state, synced, retained, lines } = setup();
    await pools.syncAll();
    await pools.syncAll();
    expect(synced).toEqual([
      { org: orgId, targets: [] },
      { org: orgId, targets: [] },
    ]);
    expect(retained).toEqual([[orgId], [orgId]]);
    expect(lines.filter((l) => l.startsWith("[pool] no warm pools"))).toHaveLength(1);
    expect(pools.paused()).toBe(true);

    state.connected = true;
    await pools.syncAll();
    expect(lines).toContain("[pool] code host connected; warm pools and snapshots start again.");
    expect(synced.at(-1)!.targets.map((t) => t.repo)).toEqual(["acme/api"]);
  });

  it("a snapshot build's access throws before it takes a lease while no code host is connected (gustwork#170)", () => {
    const { warmDeps, leases, grants } = setup();
    const target = { organizationId: orgId, environmentId: null, environmentName: "default", image: "x", repo: "acme/api", base: "main", poolSize: 2, snapshotIntervalMinutes: 30 };
    expect(() => warmDeps().access(target)).toThrow(NotConnected);
    expect(leases).toEqual([]);
    expect(grants).toEqual([]);
  });

  it("access, once connected: a lease on the default hosts and the install's, a git grant, and release undoes both", () => {
    const { warmDeps, leases, grants } = setup({ connected: true });
    const access = warmDeps().access({ organizationId: orgId, environmentId: null, environmentName: "default", image: "x", repo: "acme/api", base: "main", poolSize: 2, snapshotIntervalMinutes: 30 });
    expect(leases[0]!.allow).toContain("extra.example.com");
    expect(access.origin.gitConfig?.["http.proxy"]).toBe("http://t@proxy.local:3128");
    expect(access.env).toMatchObject({ HTTPS_PROXY: "http://t@proxy.local:3128" });
    access.release();
    expect(leases[0]!.released).toBe(true);
    expect(grants[0]).toEqual({ repo: "acme/api", revoked: true });
  });

  it("a snapshot's setup script gets what Java and Go need as a run does, unless sandboxes have a network of their own (gustwork#401, gustwork#402)", () => {
    const target = { organizationId: orgId, environmentId: null, environmentName: "default", image: "x", repo: "acme/api", base: "main", poolSize: 2, snapshotIntervalMinutes: 30 };
    expect(setup({ connected: true }).warmDeps().access(target).prepare).toBe(prepareSandbox);
    expect(setup({ connected: true, open: true }).warmDeps().access(target)).toMatchObject({ env: {}, prepare: undefined });
  });

  it("targets: the environment's image, pool size and snapshot interval, or the install's defaults", async () => {
    const { pools, synced } = setup({ connected: true, env: { GUSTWORK_POOL_SIZE: "3", GUSTWORK_SNAPSHOT_INTERVAL_MINUTES: "10" } });
    await pools.syncAll();
    expect(synced[0]!.targets).toEqual([
      expect.objectContaining({ organizationId: orgId, environmentId: null, environmentName: "default", image: "gustwork-sandbox:local", repo: "acme/api", base: "main", poolSize: 3, snapshotIntervalMinutes: 10 }),
    ]);
    // Only a host other than the default is named on a target.
    expect(synced[0]!.targets[0]).not.toHaveProperty("host");
  });

  it("says which config file can't be decrypted, and why (gustwork#410)", async () => {
    const [node] = await system.insert(environments).values({ organizationId: orgId, name: "Node", image: "node:22" }).returning();
    const save = (contentEnc: string) => system.insert(environmentFiles).values({ organizationId: orgId, environmentId: node!.id, path: "~/.npmrc", contentEnc }).onConflictDoUpdate({ target: [environmentFiles.environmentId, environmentFiles.path], set: { contentEnc } });
    vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 9).toString("base64"));
    await save(encryptSecret("//npm.internal/:_authToken=t"));
    expect((await setup().pools.environmentConfigFiles(node)).get(node!.id)).toEqual([{ path: "~/.npmrc", content: "//npm.internal/:_authToken=t" }]);
    vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64"));
    await expect(setup().pools.environmentConfigFiles(node)).rejects.toThrow(/^The config file ~\/\.npmrc of the Node environment can't be decrypted with this install's GUSTWORK_SECRET_KEY\. Set the old /);
    // Any other reason stays as it is, and the way out.
    await save("k7:AAAA");
    await expect(setup().pools.environmentConfigFiles(node)).rejects.toThrow(/^The config file ~\/\.npmrc of the Node environment can't be decrypted \(Organization .* has no data key 7 .*\)\. Save it again in Admin → Environments\.$/);
    vi.unstubAllEnvs();
  });

  it("GUSTWORK_SANDBOX_POOL=off: no pools and no snapshots, and those from before are still cleaned up", async () => {
    const { pools, synced, retained, sweeps } = setup({ connected: true, env: { GUSTWORK_SANDBOX_POOL: "off" } });
    expect(pools.enabled).toBe(false);
    await pools.syncAll();
    expect(synced).toEqual([]);
    expect(retained).toEqual([[orgId]]);
    expect(sweeps[0]!.gone!("deadbeef")).toBe(true);
    expect(pools.target(orgId, undefined, { repo: "a/b", codeHost: null, baseBranch: "main", paths: [], partialClone: true, submoduleRepos: [] })).toMatchObject({ poolSize: 0, snapshotIntervalMinutes: 0 });
  });

  it("has the snapshots of workers that stopped removed, not those of one that runs (gustwork#374)", async () => {
    const { pools, sweeps, warmDeps } = setup({ connected: true });
    expect(warmDeps().worker).toBe("0a1b2c3d");
    const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
    const reported = { capabilities: { provider: "docker" } as never, concurrency: 1 };
    await system.insert(sandboxWorkers).values([
      { workerId: "gustwork-worker-2:7:11112222", ...reported, seenAt: minutesAgo(9) },
      { workerId: "gustwork-worker-3:7:deadbeef", ...reported, seenAt: minutesAgo(11) },
    ]);
    try {
      await pools.syncAll();
      const { gone, stored } = sweeps[0]!;
      // This one before it reported itself, one that runs, one that has been silent, and one that stopped in good order.
      expect(["0a1b2c3d", "11112222", "deadbeef", "99999999"].map(gone!)).toEqual([false, false, true, true]);
      // One that names no worker may be the other's, which may still run the version from before they did.
      expect(gone!(undefined)).toBe(false);
      expect(stored).toBe(false);

      await system.delete(sandboxWorkers).where(eq(sandboxWorkers.workerId, "gustwork-worker-2:7:11112222"));
      await pools.syncAll();
      expect(["0a1b2c3d", "11112222", undefined].map(sweeps[1]!.gone!)).toEqual([false, true, true]);
    } finally {
      await system.delete(sandboxWorkers);
    }
  });

  it("hosted: an environment image from a registry the operator didn't list gets no pool, said once", async () => {
    const [env] = await system.insert(environments).values({ organizationId: orgId, name: "Custom", image: "evil.example.com/img:1" }).returning();
    await system.update(runs).set({ environmentId: env!.id });
    const { pools, synced, lines } = setup({ connected: true, hosted: true, env: { GUSTWORK_IMAGE_REGISTRIES: "registry.example.com" } });
    await pools.syncAll();
    await pools.syncAll();
    expect(synced.map((s) => s.targets)).toEqual([[], []]);
    expect(lines.filter((l) => l.startsWith("[pool] no pool for environment Custom"))).toHaveLength(1);
    // The operator's own default image is exempt.
    expect(pools.imageRefusal("gustwork-sandbox:local")).toBeNull();
  });
});

describe("pool helpers", () => {
  it("sandboxHosts: an environment's own list, capped by the egress ceiling only when a business unit owns it", () => {
    expect(sandboxHosts({ unitId: null, allowedHosts: ["a.example.com"] }, {} as never)).toEqual(["a.example.com"]);
    expect(sandboxHosts({ unitId: null, allowedHosts: null }, {} as never)).toBeNull();
    const policy = { unitEgress: ["registry.npmjs.org"] } as never;
    expect(sandboxHosts({ unitId: "u", allowedHosts: ["registry.npmjs.org", "a.example.com"] }, policy)).toEqual(["registry.npmjs.org"]);
    // No environment: the built-in list, under the same ceiling.
    expect(sandboxHosts(null, policy)).toEqual(["registry.npmjs.org"]);
  });

  it("cloneOptions: blobless unless turned off, and only safe paths and submodule repositories", () => {
    expect(cloneOptions({ paths: ["apps/web", "../etc"], partialClone: false, submoduleRepos: ["acme/lib", "not a repo"] })).toEqual({ partial: false, paths: ["apps/web"], submodules: ["acme/lib"] });
  });
});
