import type { Sandbox, SandboxProvider } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { PUSH_REBUILD_MIN_MS, snapshotName, snapshotOwner, snapshotWorker, targetKey, WarmSandboxes, type WarmTarget } from "../src/warm";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const ORG_GONE = "33333333-3333-4333-8333-333333333333";
/** This worker, another that runs, and one that stopped. */
const [ME, OTHER, GONE] = ["0a1b2c3d", "11112222", "deadbeef"];

const target: WarmTarget = {
  organizationId: ORG_A,
  environmentId: null,
  environmentName: "default",
  image: "base:1",
  repo: "acme/api",
  base: "main",
  poolSize: 2,
  snapshotIntervalMinutes: 30,
};

interface Options {
  failBuild?: boolean;
  failAccess?: () => boolean;
  failHead?: () => boolean;
  listed?: { image: string; name: string }[];
  /** Why no sandbox can start from this image. */
  failStart?: (image: string | undefined) => string | undefined;
  failList?: () => string | undefined;
  /** Images a sandbox still uses. */
  inUse?: Set<string>;
  /** Like Docker: `listSnapshots` returns every snapshot, whatever it was asked for. */
  listsAll?: boolean;
}

function setup(opts: Options = {}) {
  let n = 0;
  let snaps = 0;
  let now = 1_000_000;
  let head = "c1";
  const created: { id: string; image?: string; labels?: Record<string, string> }[] = [];
  /** Snapshots the provider holds: reference → the name it was taken under. */
  const held = new Map<string, string>((opts.listed ?? []).map((s) => [s.image, s.name]));
  const removed: string[] = [];
  /** Names `listSnapshots` returned, over all calls. */
  const described: string[] = [];
  const logs: string[] = [];
  const released: number[] = [];
  const provider: SandboxProvider = {
    async create({ image, labels }) {
      const why = opts.failStart?.(image);
      if (why) throw new Error(why);
      const id = `sb-${++n}`;
      created.push({ id, image, labels });
      const sandbox: Sandbox = {
        id,
        async exec(cmd) {
          if (cmd === "git rev-parse HEAD") return { exitCode: 0, stdout: `${head}\n`, stderr: "" };
          if (cmd.includes("git clone") && opts.failBuild) return { exitCode: 128, stdout: "", stderr: "repository not found" };
          if (cmd.startsWith("test -f")) return { exitCode: 1, stdout: "", stderr: "" };
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        readFile: async () => "",
        writeFile: async () => {},
        destroy: async () => {},
      };
      return sandbox;
    },
    snapshot: async (_sandbox, name) => {
      const image = `sha256:snap${++snaps}`;
      held.set(image, name);
      return image;
    },
    removeSnapshot: async (image) => !opts.inUse?.has(image) && (removed.push(image), held.delete(image), true),
    // Like a registry, unless told otherwise: only describes the snapshots it was asked about.
    listSnapshots: async (only) => {
      const why = opts.failList?.();
      if (why) throw new Error(why);
      const wanted = [...held].filter(([, name]) => opts.listsAll || !only || only(name));
      described.push(...wanted.map(([, name]) => name));
      return wanted.map(([image, name]) => ({ image, name }));
    },
  };
  const warm = new WarmSandboxes({
    provider,
    worker: ME,
    access: () => {
      if (opts.failAccess?.()) throw new Error("GitHub isn't connected. An owner can connect it under Admin → Setup.");
      return { origin: { url: "http://git.gustwork.internal/acme/api.git" }, env: {}, release: () => void released.push(1) };
    },
    // Not async, like a worker whose forge throws before it returns a promise.
    branchHead: (() => {
      if (opts.failHead?.()) throw new Error("GitHub isn't connected.");
      return Promise.resolve(head);
    }) as (repo: string, branch: string) => Promise<string>,
    now: () => now,
    log: (m) => logs.push(m),
  });
  return {
    warm,
    created,
    held,
    removed,
    described,
    logs,
    released,
    advance: (ms: number) => void (now += ms),
    push: (sha: string) => void (head = sha),
  };
}

/** Lets background replenishing and snapshot checks run. */
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("WarmSandboxes", () => {
  it("builds a snapshot for a target and moves its pool onto it", async () => {
    const s = setup();
    await s.warm.sync(ORG_A, [target]);
    await flush();
    await s.warm.settled();
    await flush();
    const state = s.warm.describe(target);
    expect(state?.snapshot?.image).toBe("sha256:snap1");
    expect(state?.snapshot?.commit).toBe("c1");
    expect(state?.image).toBe("sha256:snap1");
    expect(state?.idle).toBe(2);
    expect(s.released).toHaveLength(1);

    const sb = await s.warm.claim(target, { labels: { blueprint: "plan" } });
    expect(sb.warm).toBe(true);
    expect(s.created.find((c) => c.id === sb.id)?.image).toBe("sha256:snap1");
  });

  it("rebuilds on schedule, and retires the old snapshot", async () => {
    const s = setup();
    await s.warm.sync(ORG_A, [target]);
    await flush();
    await s.warm.settled();
    s.advance(29 * 60_000);
    await s.warm.sync(ORG_A, [target]);
    await flush();
    await s.warm.settled();
    expect(s.warm.describe(target)?.snapshot?.image).toBe("sha256:snap1");

    s.advance(60_000);
    await s.warm.sync(ORG_A, [target]);
    await flush();
    await s.warm.settled();
    expect(s.warm.describe(target)?.snapshot?.image).toBe("sha256:snap2");
    expect(s.removed).toContain("sha256:snap1");
  });

  it("rebuilds soon after a push to the base branch", async () => {
    const s = setup();
    await s.warm.sync(ORG_A, [target]);
    await flush();
    await s.warm.settled();
    s.push("c2");
    s.advance(PUSH_REBUILD_MIN_MS - 1);
    await s.warm.sync(ORG_A, [target]);
    await flush();
    await s.warm.settled();
    expect(s.warm.describe(target)?.snapshot?.commit).toBe("c1");

    s.advance(1);
    await s.warm.sync(ORG_A, [target]);
    await flush();
    await s.warm.settled();
    expect(s.warm.describe(target)?.snapshot?.commit).toBe("c2");
  });

  it("keeps the environment image, with a log line, when a build fails, and waits an interval to retry", async () => {
    const s = setup({ failBuild: true });
    await s.warm.sync(ORG_A, [target]);
    await flush();
    await s.warm.settled();
    expect(s.warm.describe(target)?.image).toBe("base:1");
    expect(s.logs.some((l) => l.includes("failed") && l.includes("repository not found"))).toBe(true);
    expect(s.released).toHaveLength(1);
    s.advance(10 * 60_000);
    await s.warm.sync(ORG_A, [target]);
    await flush();
    await s.warm.settled();
    expect(s.released).toHaveLength(1);
  });

  it("logs a build whose access throws, without an unhandled rejection, and later builds still run", async () => {
    let fail = true;
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => void unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const s = setup({ failAccess: () => fail });
      await s.warm.sync(ORG_A, [target]);
      await flush();
      await s.warm.settled();
      await flush();
      expect(s.warm.describe(target)?.image).toBe("base:1");
      expect(s.logs.filter((l) => l.startsWith("[snapshot]") && l.includes("failed") && l.includes("GitHub isn't connected"))).toHaveLength(1);
      expect(s.released).toHaveLength(0);

      fail = false;
      s.advance(30 * 60_000);
      await s.warm.sync(ORG_A, [target]);
      await flush();
      await s.warm.settled();
      await flush();
      expect(s.warm.describe(target)?.snapshot?.image).toBe("sha256:snap1");
      expect(s.released).toHaveLength(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("treats a branch-head check that throws as no news, without an unhandled rejection", async () => {
    let fail = false;
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => void unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const s = setup({ failHead: () => fail });
      await s.warm.sync(ORG_A, [target]);
      await flush();
      await s.warm.settled();
      fail = true;
      s.advance(PUSH_REBUILD_MIN_MS);
      await s.warm.sync(ORG_A, [target]);
      await flush();
      await s.warm.settled();
      await flush();
      expect(s.warm.describe(target)?.snapshot?.image).toBe("sha256:snap1");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does not snapshot when the interval is 0, and drops pools for repos without recent runs", async () => {
    const s = setup();
    const noSnap = { ...target, snapshotIntervalMinutes: 0 };
    await s.warm.sync(ORG_A, [noSnap]);
    await flush();
    await s.warm.settled();
    expect(s.warm.describe(noSnap)).toMatchObject({ image: "base:1", idle: 2, snapshot: undefined });
    await s.warm.sync(ORG_A, []);
    expect(s.warm.describe(noSnap)).toBeUndefined();
  });

  it("follows a new pool size", async () => {
    const s = setup();
    const noSnap = { ...target, snapshotIntervalMinutes: 0 };
    await s.warm.sync(ORG_A, [noSnap]);
    await flush();
    await s.warm.sync(ORG_A, [{ ...noSnap, poolSize: 4 }]);
    await flush();
    expect(s.warm.describe(noSnap)).toMatchObject({ size: 4, idle: 4 });
  });

  it("cold-starts a blueprint that pins another image", async () => {
    const s = setup();
    const noSnap = { ...target, snapshotIntervalMinutes: 0 };
    await s.warm.sync(ORG_A, [noSnap]);
    await flush();
    const sb = await s.warm.claim(noSnap, { image: "custom:9" });
    expect(sb.warm).toBeFalsy();
    expect(s.created.at(-1)?.image).toBe("custom:9");
  });

  describe("two organizations with the same repository", () => {
    const a = target;
    const b: WarmTarget = { ...target, organizationId: ORG_B };

    async function both() {
      const s = setup();
      await s.warm.sync(ORG_A, [a]);
      await s.warm.sync(ORG_B, [b]);
      await flush();
      await s.warm.settled();
      await flush();
      return s;
    }

    it("keys pools and snapshots by organization first", () => {
      expect(targetKey(a)).toBe(`${ORG_A}|default|acme/api|main`);
      expect(targetKey(a)).not.toBe(targetKey(b));
      expect(snapshotName(a, ME)).toBe(`o-${ORG_A}-w${ME}-default-acme-api-main`);
      expect(snapshotOwner(snapshotName(b, ME))).toBe(ORG_B);
      expect(snapshotOwner("conformance-1234")).toBeUndefined();
    });

    it("keys pools and snapshots by the workspace's directories and clone kind too", () => {
      const payments = { ...a, clone: { partial: true, paths: ["services/payments"] } };
      const search = { ...a, clone: { partial: true, paths: ["services/search"] } };
      // The default clone keeps the key and name from before directories existed.
      expect(targetKey({ ...a, clone: { partial: true, paths: [] } })).toBe(targetKey(a));
      expect(targetKey(payments)).toBe(`${ORG_A}|default|acme/api|main|paths=services/payments`);
      expect(targetKey(payments)).not.toBe(targetKey(search));
      expect(targetKey({ ...a, clone: { partial: false } })).toBe(`${ORG_A}|default|acme/api|main|full`);
      expect(snapshotName(payments, ME)).toMatch(new RegExp(`^o-${ORG_A}-w${ME}-default-acme-api-main\\.\\.p[0-9a-f]{10}$`));
      expect(snapshotName(payments, ME)).not.toBe(snapshotName(search, ME));
      expect(snapshotOwner(snapshotName(payments, ME))).toBe(ORG_A);
    });

    it("keys a repository on a code host other than the default by its host too (gustwork#212)", () => {
      const onGitLab = { ...a, host: "gitlab" };
      expect(targetKey(onGitLab)).toBe(`${ORG_A}|default|gitlab:acme/api|main`);
      expect(targetKey(onGitLab)).not.toBe(targetKey(a));
      expect(snapshotName(onGitLab, ME)).toBe(`o-${ORG_A}-w${ME}-default-acme-api-main..hgitlab`);
      expect(snapshotName({ ...onGitLab, clone: { partial: false } }, ME)).toBe(`o-${ORG_A}-w${ME}-default-acme-api-main..full..hgitlab`);
      expect(snapshotOwner(snapshotName(onGitLab, ME))).toBe(ORG_A);
    });

    it("names the worker in a snapshot, and reads it back (gustwork#374)", () => {
      expect(snapshotWorker(snapshotName(a, ME))).toBe(ME);
      expect(snapshotName(a, ME)).not.toBe(snapshotName(a, OTHER));
      // From before names said so, also with an environment that starts with a w.
      expect(snapshotWorker(`o-${ORG_A}-default-acme-api-main`)).toBeUndefined();
      expect(snapshotWorker(`o-${ORG_A}-web-acme-api-main`)).toBeUndefined();
      expect(snapshotWorker("conformance-1234")).toBeUndefined();
    });

    it("never gives a clone tag and a base branch that ends like one the same snapshot name", () => {
      // "-" also separates the base, and a branch can be called main-full; ".." cannot be in a branch name.
      expect(snapshotName({ ...a, clone: { partial: false } }, ME)).toBe(`o-${ORG_A}-w${ME}-default-acme-api-main..full`);
      expect(snapshotName({ ...a, base: "main-full" }, ME)).toBe(`o-${ORG_A}-w${ME}-default-acme-api-main-full`);
      expect(snapshotName({ ...a, clone: { partial: false, paths: ["services/payments"] } }, ME)).toMatch(/-main\.\.full-p[0-9a-f]{10}$/);
    });

    it("builds a snapshot with the target's clone options, and readies its sandbox as the access says (gustwork#401)", async () => {
      const builds: unknown[] = [];
      const prepare = async (_sandbox: unknown, env: Record<string, string>) => env;
      const provider = { name: "fake", create: async () => ({ id: "s", warm: false, exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }), destroy: async () => {} }), snapshot: async () => "snap" };
      const warm = new WarmSandboxes({
        provider: provider as never,
        worker: ME,
        access: () => ({ origin: { url: "http://git/acme/api.git" }, env: {}, prepare, release() {} }),
        build: async (input) => (builds.push([input.clone, input.prepare]), { image: "snap", commit: "c1", builtAt: 0 }),
        now: () => 0,
        log: () => {},
      });
      await warm.sync(ORG_A, [{ ...a, poolSize: 0, clone: { partial: true, paths: ["services/payments"] } }]);
      await new Promise((r) => setTimeout(r, 0));
      await warm.settled();
      expect(builds).toEqual([[{ partial: true, paths: ["services/payments"] }, prepare]]);
      await warm.close();
    });

    it("never share a pool or a snapshot", async () => {
      const s = await both();
      const snapA = s.warm.describe(a)!.snapshot!.image;
      const snapB = s.warm.describe(b)!.snapshot!.image;
      expect(snapA).not.toBe(snapB);
      expect(s.held.get(snapA)).toBe(snapshotName(a, ME));
      expect(s.held.get(snapB)).toBe(snapshotName(b, ME));

      // Every sandbox, idle, building or claimed, says whose it is; a snapshot only starts sandboxes of its own organization.
      expect(s.created.every((c) => c.labels?.organization === ORG_A || c.labels?.organization === ORG_B)).toBe(true);
      expect(s.created.filter((c) => c.image === snapA).every((c) => c.labels?.organization === ORG_A)).toBe(true);
      expect(s.created.filter((c) => c.image === snapB).every((c) => c.labels?.organization === ORG_B)).toBe(true);

      const forA = await s.warm.claim(a, { labels: { run: "r1" } });
      const madeA = s.created.find((c) => c.id === forA.id)!;
      expect(madeA).toMatchObject({ image: snapA, labels: { organization: ORG_A, pool: targetKey(a) } });
      const forB = await s.warm.claim(b, { labels: { run: "r2" } });
      expect(s.created.find((c) => c.id === forB.id)).toMatchObject({ image: snapB, labels: { organization: ORG_B, pool: targetKey(b) } });
    });

    it("cold-starts for one organization rather than take the other's idle sandbox", async () => {
      const s = setup();
      const noSnap = (t: WarmTarget): WarmTarget => ({ ...t, poolSize: 1, snapshotIntervalMinutes: 0 });
      await s.warm.sync(ORG_A, []);
      await s.warm.sync(ORG_B, [noSnap(b)]);
      await flush();
      expect(s.warm.describe(noSnap(b))?.idle).toBe(1);
      // A has no pool (size 0): its claim is cold, and B's idle sandbox stays where it is.
      const forA = await s.warm.claim({ ...noSnap(a), poolSize: 0 });
      expect(forA.warm).toBeFalsy();
      expect(s.created.find((c) => c.id === forA.id)?.labels).toMatchObject({ organization: ORG_A });
      expect(s.warm.describe(noSnap(b))?.idle).toBe(1);
    });

    it("refuses another organization's snapshot as an environment or blueprint image", async () => {
      const s = await both();
      const snapA = s.warm.describe(a)!.snapshot!.image;
      const before = s.created.length;
      await expect(s.warm.claim(b, { image: snapA })).rejects.toThrow(/snapshot reference; environments and blueprints cannot name one/);
      await expect(s.warm.claim({ ...b, image: snapA })).rejects.toThrow(/snapshot reference/);
      // Its own snapshot cannot be named either: a snapshot only comes from the pool.
      await expect(s.warm.claim(a, { image: snapA })).rejects.toThrow(/snapshot reference/);
      expect(s.created.length).toBe(before);
    });

    it("starts no pool and no build for a target whose image is another organization's snapshot", async () => {
      const s = await both();
      const snapA = s.warm.describe(a)!.snapshot!.image;
      const snapB = s.warm.describe(b)!.snapshot!.image;
      const before = s.created.length;
      // B saves an environment whose image is A's snapshot, with a pool and snapshots on.
      const theft: WarmTarget = { ...b, environmentId: "env-2", environmentName: "theft", image: snapA };
      for (let tick = 0; tick < 3; tick++) {
        await s.warm.sync(ORG_B, [b, theft]);
        await flush();
        await s.warm.settled();
        await flush();
      }
      expect(s.created.length).toBe(before);
      expect(s.warm.describe(theft)).toBeUndefined();
      expect(s.created.filter((c) => c.image === snapA).every((c) => c.labels?.organization === ORG_A)).toBe(true);
      expect(s.logs.filter((l) => l.includes("no pool") && l.includes("snapshot reference"))).toHaveLength(1);
      // B's honest target is untouched, and the run itself is still refused.
      expect(s.warm.describe(b)).toMatchObject({ idle: 2, snapshot: { image: snapB } });
      await expect(s.warm.claim(theft)).rejects.toThrow(/snapshot reference/);
      expect(s.created.length).toBe(before);
    });

    it("drops a pool whose environment is changed to name a snapshot", async () => {
      const s = await both();
      const snapA = s.warm.describe(a)!.snapshot!.image;
      const snapB = s.warm.describe(b)!.snapshot!.image;
      const before = s.created.length;
      await s.warm.sync(ORG_B, [{ ...b, image: snapA }]);
      await flush();
      await s.warm.settled();
      expect(s.warm.describe(b)).toBeUndefined();
      expect(s.created.length).toBe(before);
      expect(s.removed).toContain(snapB);
      expect(s.removed).not.toContain(snapA);
    });

    it("skips a target by the provider's rule too, before this worker has seen the snapshot", async () => {
      const s = setup();
      const provider = (s.warm as unknown as { deps: { provider: SandboxProvider } }).deps.provider;
      provider.isSnapshot = (image) => image.startsWith("snapshot:");
      await s.warm.sync(ORG_A, [{ ...a, image: `snapshot:o-${ORG_B}-default-acme-api-main-abc123.ext4` }]);
      await flush();
      await s.warm.settled();
      expect(s.created).toEqual([]);
      expect(s.logs.some((l) => l.includes("no pool"))).toBe(true);
    });

    it("asks the provider whether an image is a snapshot", async () => {
      const s = setup();
      const provider = (s.warm as unknown as { deps: { provider: SandboxProvider } }).deps.provider;
      provider.isSnapshot = (image) => image.startsWith("snapshot:");
      await expect(s.warm.claim({ ...a, poolSize: 0, snapshotIntervalMinutes: 0 }, { image: "snapshot:o-x.ext4" })).rejects.toThrow(/snapshot reference/);
    });

    it("syncing one organization leaves the other's pools alone", async () => {
      const s = await both();
      const snapB = s.warm.describe(b)!.snapshot!.image;
      await s.warm.sync(ORG_A, []);
      expect(s.warm.describe(a)).toBeUndefined();
      expect(s.warm.describe(b)).toMatchObject({ idle: 2, snapshot: { image: snapB } });
      expect(s.removed).not.toContain(snapB);
      await expect(s.warm.sync(ORG_A, [b])).rejects.toThrow(/does not belong to organization/);
    });

    it("removes a deleted organization's pools and snapshots, also those left by an earlier worker", async () => {
      const left = { image: "sha256:left", name: `o-${ORG_GONE}-default-acme-api-main` };
      const other = { image: "sha256:other", name: "conformance-1" };
      const s = setup({ listed: [left, other] });
      await s.warm.sync(ORG_A, [a]);
      await s.warm.sync(ORG_B, [b]);
      await flush();
      await s.warm.settled();
      await flush();
      const snapA = s.warm.describe(a)!.snapshot!.image;
      const snapB = s.warm.describe(b)!.snapshot!.image;

      await s.warm.retain([ORG_A], { stored: true });
      expect(s.warm.describe(b)).toBeUndefined();
      expect(s.removed).toEqual(expect.arrayContaining([snapB, "sha256:left"]));
      expect(s.removed).not.toContain(snapA);
      expect(s.removed).not.toContain("sha256:other");
      // The provider was only asked to describe what belongs to an organization that is gone.
      expect([...s.described].sort()).toEqual([snapshotName(b, ME), left.name].sort());
      expect(s.warm.describe(a)).toMatchObject({ idle: 2, snapshot: { image: snapA } });
    });
  });

  describe("what a worker that stopped left behind (gustwork#374)", () => {
    const name = (organizationId: string, worker: string) => snapshotName({ ...target, organizationId }, worker);
    const only = (...workers: (string | undefined)[]) => (worker: string | undefined) => workers.includes(worker);

    async function built(opts: Options = {}) {
      const s = setup(opts);
      await s.warm.sync(ORG_A, [target]);
      await flush();
      await s.warm.settled();
      await flush();
      return { ...s, snapshot: s.warm.describe(target)!.snapshot!.image };
    }

    it.each([
      ["describes the snapshots it is asked about", false],
      ["lists them all", true],
    ])("is removed by the next one, from a provider that %s: only that worker's snapshots, and only of organizations it knows", async (_, listsAll) => {
      const s = await built({
        listsAll,
        listed: [
          { image: "gone:1", name: name(ORG_A, GONE) },
          { image: "gone:2", name: name(ORG_A, GONE) },
          { image: "other", name: name(ORG_A, OTHER) },
          // Perhaps another install's, on the same Docker host.
          { image: "elsewhere", name: name(ORG_GONE, GONE) },
          { image: "unnamed", name: `o-${ORG_A}-default-acme-api-main` },
          { image: "mine", name: "my-own-image" },
        ],
      });
      s.described.length = 0;
      await s.warm.retain([ORG_A], { gone: only(GONE) });
      expect(s.removed).toEqual(["gone:1", "gone:2"]);
      expect(s.described).toHaveLength(listsAll ? 7 : 2);
      expect(s.logs.filter((l) => l.includes("removing"))).toEqual(Array(2).fill(`[snapshot] removing ${name(ORG_A, GONE)}: the worker that made it is gone`));
      expect(s.warm.describe(target)).toMatchObject({ idle: 2, snapshot: { image: s.snapshot } });

      // Once nobody can have made them but a worker that is gone, those that name none go too.
      await s.warm.retain([ORG_A], { gone: only(GONE, undefined) });
      expect(s.removed).toEqual(["gone:1", "gone:2", "unnamed"]);
      expect([...s.held.keys()].sort()).toEqual(["elsewhere", "mine", "other", s.snapshot].sort());
    });

    it("stays while a sandbox uses it, and is tried again without saying so each time", async () => {
      const inUse = new Set(["gone:1"]);
      const s = setup({ listed: [{ image: "gone:1", name: name(ORG_A, GONE) }], inUse });
      await s.warm.retain([ORG_A], { gone: only(GONE) });
      await s.warm.retain([ORG_A], { gone: only(GONE) });
      expect(s.removed).toEqual([]);
      inUse.clear();
      await s.warm.retain([ORG_A], { gone: only(GONE) });
      expect(s.removed).toEqual(["gone:1"]);
      expect(s.logs.filter((l) => l.includes("removing"))).toHaveLength(1);
    });

    it("says once why the snapshots can't be listed, and again when that changes", async () => {
      let why: string | undefined = "Cannot connect to the Docker daemon";
      const s = setup({ failList: () => why });
      const sweep = () => s.warm.retain([ORG_A], { gone: only(GONE) });
      await sweep();
      await sweep();
      why = undefined;
      await sweep();
      why = "Cannot connect to the Docker daemon";
      await sweep();
      expect(s.logs).toEqual(Array(2).fill("[snapshot] could not list snapshots: Cannot connect to the Docker daemon"));
    });

    it("can be told apart: every sandbox of a pool, and the one a snapshot is built in, says whose worker it is", async () => {
      const s = await built();
      await s.warm.claim(target, { labels: { run: "r1" } });
      expect(s.created.length).toBeGreaterThan(3);
      expect(s.created.filter((c) => c.labels?.worker !== ME)).toEqual([]);
    });
  });

  describe("a snapshot that can't be started from any more (gustwork#374)", () => {
    const cold = { ...target, poolSize: 0 };

    async function removedByHand(failStart: (image: string | undefined) => string | undefined) {
      let broken = false;
      const s = setup({ failStart: (image) => (broken ? failStart(image) : undefined) });
      await s.warm.sync(ORG_A, [cold]);
      await flush();
      await s.warm.settled();
      broken = true;
      return { ...s, snapshot: s.warm.describe(cold)!.snapshot!.image };
    }

    it("costs a run its head start, not its sandbox, and is dropped until the next build", async () => {
      const s = await removedByHand((image) => (image?.startsWith("sha256:") ? `No such image: ${image}` : undefined));
      const sandbox = await s.warm.claim(cold, { labels: { run: "r1" } });
      expect(s.created.find((c) => c.id === sandbox.id)).toMatchObject({ image: "base:1", labels: { run: "r1", organization: ORG_A } });
      expect(s.warm.describe(cold)).toMatchObject({ image: "base:1", snapshot: undefined });
      expect(s.logs.at(-1)).toBe(`[snapshot] default acme/api@main can't be started from, so it is dropped until the next build: No such image: ${s.snapshot}`);

      // On schedule, not at once: whatever removed it could do so again.
      await s.warm.sync(ORG_A, [cold]);
      await flush();
      await s.warm.settled();
      expect(s.warm.describe(cold)?.snapshot).toBeUndefined();
      expect(s.removed).toEqual([s.snapshot]);
      s.advance(30 * 60_000);
      await s.warm.sync(ORG_A, [cold]);
      await flush();
      await s.warm.settled();
      expect(s.warm.describe(cold)?.snapshot?.image).toBe("sha256:snap2");
    });

    it("is kept when nothing can be started at all, and the run fails with the first reason", async () => {
      const s = await removedByHand((image) => `no room for ${image}`);
      await expect(s.warm.claim(cold)).rejects.toThrow(`no room for ${s.snapshot}`);
      expect(s.warm.describe(cold)).toMatchObject({ image: s.snapshot, snapshot: { image: s.snapshot } });
      expect(s.removed).toEqual([]);
    });

    it("is not blamed for an image the blueprint names itself", async () => {
      const s = await removedByHand((image) => (image === "custom:9" ? "no such image" : undefined));
      await expect(s.warm.claim(cold, { image: "custom:9" })).rejects.toThrow("no such image");
      expect(s.warm.describe(cold)?.snapshot?.image).toBe(s.snapshot);
    });
  });
});
