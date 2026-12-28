import { cloneKey, cloneTag, type CloneOptions } from "./checkout";
import { SandboxPool } from "./pool";
import type { Origin, Sandbox, SandboxProvider } from "./ports";
import type { SandboxFile } from "./sandbox-files";
import { buildSnapshot, type Snapshot, type SnapshotInput } from "./snapshot";

/** A repository one organization's runs need ready sandboxes for, in one environment. */
export interface WarmTarget {
  /** Whose repository, pool and snapshot this is. Nothing warm is shared between organizations. */
  organizationId: string;
  environmentId: string | null;
  /** The environment's name, for snapshot image tags. */
  environmentName: string;
  /** The environment's own image, which snapshots build on. */
  image: string;
  repo: string;
  /**
   * The code host `repo` is on, when it is not the install's default (gustwork#212): the same path on
   * two hosts is two repositories, with a pool and a snapshot each. Absent: the default host.
   */
  host?: string;
  base: string;
  /**
   * How the workspace clones (gustwork#206). Two workspaces on one repository with different
   * directories get a pool and a snapshot each: a snapshot holds exactly one checkout.
   */
  clone?: CloneOptions;
  poolSize: number;
  /** 0 turns snapshots off: idle sandboxes then start from `image` and clone when claimed. */
  snapshotIntervalMinutes: number;
}

/** Git and network access for one snapshot build, revoked by `release`. */
export interface BuildAccess {
  origin: Origin;
  env: Record<string, string>;
  /** Readies the sandbox for the setup script (SnapshotInput.prepare). */
  prepare?: SnapshotInput["prepare"];
  /** The environment's config files, for the setup script (SnapshotInput.files). */
  files?: readonly SandboxFile[];
  release(): void;
}

export interface WarmSandboxesDeps {
  /** Starts sandboxes with nothing run-specific in them: the worker adds each run's proxy lease when it claims one. */
  provider: SandboxProvider;
  /** This worker, in 8 hex digits: on its sandboxes and in its snapshots' names, so others can tell what it leaves behind once it is gone. */
  worker: string;
  access(target: WarmTarget): BuildAccess;
  /** The base branch's current commit, to rebuild a snapshot soon after a push. */
  branchHead?(repo: string, branch: string, target: WarmTarget): Promise<string>;
  /** Builds a snapshot; `buildSnapshot` unless a test or the conformance suite brings its own. */
  build?(input: SnapshotInput, now: () => number): Promise<Snapshot>;
  now(): number;
  log(message: string): void;
}

/** A push to the base branch triggers a rebuild, but at most this often per repository. */
export const PUSH_REBUILD_MIN_MS = 5 * 60_000;

interface Entry {
  target: WarmTarget;
  pool: SandboxPool;
  snapshot?: Snapshot;
  /** When the last build started, successful or not: failed builds wait a full interval before retrying. */
  lastAttempt?: number;
  building?: Promise<void>;
  /** Set while deciding whether a build is due, so two checks cannot both start one. */
  checking?: boolean;
}

/** The organization comes first: two organizations with the same repository never share a pool or a snapshot. */
export const targetKey = (t: Pick<WarmTarget, "organizationId" | "environmentId" | "repo" | "host" | "base" | "clone">) =>
  [t.organizationId, t.environmentId ?? "default", t.host ? `${t.host}:${t.repo}` : t.repo, t.base, cloneKey(t.clone)].filter(Boolean).join("|");

/**
 * A snapshot's name: `o-<organization id>-w<worker>-<environment>-<repo>-<base>`, then `..` and a tag for a clone that
 * is not the default one (`full`, `p<hash of the directories>`). Providers keep the name, so a snapshot says whose it is
 * and which worker made it.
 * A git branch name cannot contain `..`, so the tag is never mistaken for part of the base: base `main` without
 * partial clone is `…-main..full`, and base `main-full` with the default clone is `…-main-full`. A repository on a
 * code host other than the install's default ends in `..h<host>` (`…-main..hgitlab`).
 */
export const snapshotName = (t: Pick<WarmTarget, "organizationId" | "environmentName" | "repo" | "host" | "base" | "clone">, worker: string) =>
  [`o-${t.organizationId}-w${worker}-${t.environmentName}-${t.repo.replace("/", "-")}-${t.base}`, cloneTag(t.clone), t.host ? `h${t.host}` : ""].filter(Boolean).join("..");

/** The organization a snapshot name was built for; undefined for a name that is not a repo snapshot's. */
export const snapshotOwner = (name: string): string | undefined => /^o-([0-9a-f-]{36})-/.exec(name)?.[1];

/** The worker that made a repo snapshot; undefined for one from before its name said so. */
export const snapshotWorker = (name: string): string | undefined => /^o-[0-9a-f-]{36}-w([0-9a-f]{8})-/.exec(name)?.[1];

const snapshotRefusal = (image: string) => `"${image}" is a snapshot reference; environments and blueprints cannot name one`;

/**
 * The worker's warm pools: one SandboxPool per organization, environment and
 * repository, each starting its sandboxes from that repository's latest snapshot
 * once one is built. `sync` is called on a timer, once per organization, with
 * the repositories that had runs lately; `retain` then drops what belongs to
 * organizations that no longer exist, and what workers that are gone left behind.
 *
 * A snapshot holds one organization's code. Its reference lives only in that
 * organization's pool entry and goes from there to the provider. An environment
 * or blueprint image that is a snapshot reference is refused wherever a target
 * comes in: `claim` throws, `sync` skips the target, and no build starts from it.
 */
export class WarmSandboxes {
  private entries = new Map<string, Entry>();
  /** Old snapshot images still used by a running sandbox; removed once they are not. */
  private retired = new Set<string>();
  /** Snapshot builds run one at a time: they clone and install dependencies, which is heavy. */
  private buildQueue: Promise<void> = Promise.resolve();
  /** Targets `sync` skipped for naming a snapshot, so the pool timer says it once. */
  private skipped = new Set<string>();
  /** Why the provider's snapshots could not be listed the last time, so the pool timer says it once. */
  private unlisted?: string;

  constructor(private deps: WarmSandboxesDeps) {}

  /** A sandbox for one run: warm from the target's pool when one is idle, otherwise a cold start. */
  async claim(target: WarmTarget, opts: { image?: string; labels?: Record<string, string> } = {}): Promise<Sandbox> {
    if (opts.image !== undefined) this.assertNotSnapshot(opts.image);
    const entry = this.ensure(target);
    if (entry.target.organizationId !== target.organizationId) throw new Error(`the pool ${targetKey(entry.target)} does not belong to organization ${target.organizationId}`);
    // A blueprint pinning the environment's own image still gets the pool (and its snapshot).
    const image = opts.image === undefined || opts.image === target.image ? undefined : opts.image;
    const labels = { ...opts.labels, organization: target.organizationId };
    const { snapshot } = entry;
    try {
      return await entry.pool.claim({ image, labels });
    } catch (err) {
      if (image !== undefined || !snapshot) throw err;
      // Somebody may have removed the snapshot, such as a person who cleaned up images: the run then clones for itself.
      const sandbox = await entry.pool.claim({ image: target.image, labels }).catch(() => {
        throw err;
      });
      this.deps.log(`[snapshot] ${target.environmentName} ${target.repo}@${target.base} can't be started from, so it is dropped until the next build: ${err instanceof Error ? err.message : String(err)}`);
      if (entry.snapshot === snapshot) {
        this.retired.add(snapshot.image);
        entry.snapshot = undefined;
        void entry.pool.setImage(entry.target.image);
      }
      return sandbox;
    }
  }

  /**
   * Keeps pools for exactly these targets of one organization, at their configured sizes, and
   * rebuilds snapshots that are due. Other organizations' pools are left as they are.
   * A target whose image is a snapshot reference gets no pool and no snapshot: it is skipped
   * and logged, and a pool it had under another image is dropped.
   */
  async sync(organizationId: string, targets: WarmTarget[]) {
    const foreign = targets.find((t) => t.organizationId !== organizationId);
    if (foreign) throw new Error(`target ${targetKey(foreign)} does not belong to organization ${organizationId}`);
    const allowed: WarmTarget[] = [];
    const skippedNow = new Set<string>();
    for (const target of targets) {
      if (!this.isSnapshot(target.image)) {
        allowed.push(target);
        continue;
      }
      const key = `${targetKey(target)}|${target.image}`;
      skippedNow.add(key);
      if (!this.skipped.has(key)) this.deps.log(`[pool ${organizationId.slice(0, 8)} ${target.environmentName} ${target.repo}] no pool: ${snapshotRefusal(target.image)}`);
    }
    for (const key of this.skipped) if (key.startsWith(`${organizationId}|`)) this.skipped.delete(key);
    for (const key of skippedNow) this.skipped.add(key);
    const wanted = new Set(allowed.map(targetKey));
    for (const [key, entry] of this.entries) {
      if (entry.target.organizationId !== organizationId || wanted.has(key)) continue;
      await this.drop(key, entry);
    }
    for (const target of allowed) this.ensure(target);
    await Promise.all([...this.entries.values()].filter((e) => e.target.organizationId === organizationId).map((e) => e.pool.recycle()));
    await this.removeRetired();
  }

  /**
   * Drops everything that belongs to an organization not in `organizationIds` (one that was
   * deleted): its pools and its snapshots. With `stored`, also the snapshots the provider still
   * holds under such an organization's name, which covers those built before this worker
   * started. Only ask for that when every install that shares the provider's storage (a Docker
   * daemon, a data directory, a registry repository) has its organizations in the list: hosted.
   *
   * With `gone`, also the stored snapshots of the listed organizations whose worker is gone: only
   * that worker knew them, so nothing starts from them any more (gustwork#374). It is asked about
   * `undefined` for a snapshot that doesn't say who made it, one from before names did.
   */
  async retain(organizationIds: string[], opts: { stored?: boolean; gone?: (worker: string | undefined) => boolean } = {}) {
    const keep = new Set(organizationIds);
    for (const [key, entry] of this.entries) {
      if (!keep.has(entry.target.organizationId)) await this.drop(key, entry);
    }
    const { provider } = this.deps;
    if ((opts.stored || opts.gone) && provider.listSnapshots && provider.removeSnapshot) {
      /** Why nothing needs the snapshot of this name any more; undefined when something may. */
      const leftover = (name: string): string | undefined => {
        const owner = snapshotOwner(name);
        if (owner === undefined) return undefined;
        if (!keep.has(owner)) return opts.stored ? `organization ${owner} no longer exists` : undefined;
        return opts.gone?.(snapshotWorker(name)) ? "the worker that made it is gone" : undefined;
      };
      // Only the leftovers: a provider that pays per snapshot it describes (a registry) skips the rest.
      const held = await provider.listSnapshots((name) => leftover(name) !== undefined).then(
        (list) => ((this.unlisted = undefined), list),
        (err: unknown) => {
          const why = err instanceof Error ? err.message : String(err);
          if (why !== this.unlisted) this.deps.log(`[snapshot] could not list snapshots: ${why}`);
          this.unlisted = why;
          return [];
        },
      );
      for (const s of held) {
        const why = leftover(s.name);
        // One that is still in use stays on the list, and was reported when it got there.
        if (!why || this.retired.has(s.image)) continue;
        this.deps.log(`[snapshot] removing ${s.name}: ${why}`);
        this.retired.add(s.image);
      }
    }
    await this.removeRetired();
  }

  private async drop(key: string, entry: Entry) {
    this.entries.delete(key);
    if (entry.snapshot) this.retired.add(entry.snapshot.image);
    await entry.pool.close();
  }

  /** A reference to a snapshot: by the provider's own rule, and any snapshot this worker built. */
  private isSnapshot(image: string): boolean {
    if (this.deps.provider.isSnapshot?.(image)) return true;
    if (this.retired.has(image)) return true;
    for (const e of this.entries.values()) if (e.snapshot?.image === image) return true;
    return false;
  }

  private assertNotSnapshot(image: string) {
    if (this.isSnapshot(image)) throw new Error(snapshotRefusal(image));
  }

  /** Destroys every idle sandbox. Runs that claimed one keep it until they finish. */
  async close() {
    const entries = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(entries.map((e) => e.pool.close()));
  }

  /** Waits for snapshot builds in progress; for tests. */
  async settled() {
    await Promise.all([...this.entries.values()].map((e) => e.building));
  }

  /** For tests and logs. */
  describe(target: WarmTarget) {
    const e = this.entries.get(targetKey(target));
    return e && { image: e.pool.image, size: e.pool.size, idle: e.pool.idle, snapshot: e.snapshot };
  }

  /** The one way a target gets a pool, a snapshot build or a sandbox, so the snapshot check is here. */
  private ensure(target: WarmTarget): Entry {
    this.assertNotSnapshot(target.image);
    const key = targetKey(target);
    let entry = this.entries.get(key);
    if (!entry) {
      const pool = new SandboxPool({
        provider: this.deps.provider,
        image: target.image,
        size: target.poolSize,
        labels: { pool: key, organization: target.organizationId, worker: this.deps.worker },
        log: (m) => this.deps.log(`[pool ${target.organizationId.slice(0, 8)} ${target.environmentName} ${target.repo}] ${m}`),
        now: this.deps.now,
      });
      entry = { target, pool };
      this.entries.set(key, entry);
      void pool.replenish();
    } else {
      const prev = entry.target;
      entry.target = target;
      // The environment now uses another image: snapshots of the old one are stale.
      if (prev.image !== target.image) {
        if (entry.snapshot) this.retired.add(entry.snapshot.image);
        entry.snapshot = undefined;
        entry.lastAttempt = undefined;
        void entry.pool.setImage(target.image);
      }
      if (target.snapshotIntervalMinutes <= 0 && entry.snapshot) {
        this.retired.add(entry.snapshot.image);
        entry.snapshot = undefined;
        void entry.pool.setImage(target.image);
      }
      if (prev.poolSize !== target.poolSize) void entry.pool.setSize(target.poolSize);
    }
    void this.maybeSnapshot(entry);
    return entry;
  }

  private async maybeSnapshot(entry: Entry) {
    if (entry.building || entry.checking || entry.target.snapshotIntervalMinutes <= 0 || !this.deps.provider.snapshot) return;
    entry.checking = true;
    try {
      await this.snapshotIfDue(entry);
    } catch (err) {
      // Runs under `void`: a throw here must not become an unhandled rejection, which stops the worker.
      this.deps.log(`[snapshot] ${entry.target.environmentName} ${entry.target.repo}@${entry.target.base} check failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      entry.checking = false;
    }
  }

  private async snapshotIfDue(entry: Entry) {
    const { target } = entry;
    const now = this.deps.now();
    const interval = target.snapshotIntervalMinutes * 60_000;
    const since = entry.lastAttempt === undefined ? Infinity : now - entry.lastAttempt;
    let due = since >= interval;
    if (!due && entry.snapshot && since >= Math.min(interval, PUSH_REBUILD_MIN_MS) && this.deps.branchHead) {
      const branchHead = this.deps.branchHead;
      // Through a promise: a `branchHead` that throws before returning one is a failed check too.
      const head = await Promise.resolve()
        .then(() => branchHead(target.repo, target.base, target))
        .catch(() => undefined);
      due = head !== undefined && head !== entry.snapshot.commit;
    }
    if (!due) return;
    entry.lastAttempt = now;
    // `build` logs its own failures; the catch is a backstop so one build can never reject the queue
    // or leave an unhandled rejection (which would stop the worker).
    const build = this.buildQueue
      .then(() => this.build(entry))
      .catch((err) => this.deps.log(`[snapshot] ${target.environmentName} ${target.repo}@${target.base} failed: ${err instanceof Error ? err.message : String(err)}`));
    this.buildQueue = build;
    entry.building = build.finally(() => (entry.building = undefined));
  }

  private async build(entry: Entry) {
    const { target } = entry;
    // Dropped from the targets while it waited in the queue.
    if (this.entries.get(targetKey(target)) !== entry) return;
    // `ensure` checked when the target came in; a reference can become a known snapshot after that.
    if (this.isSnapshot(target.image)) {
      this.deps.log(`[snapshot] ${target.environmentName} ${target.repo}@${target.base} not built: ${snapshotRefusal(target.image)}`);
      return;
    }
    const started = this.deps.now();
    const label = `${target.environmentName} ${target.repo}@${target.base}`;
    // Inside the `try`: access can fail (no code host connected), and that is one failed build, retried next interval.
    let access: BuildAccess | undefined;
    try {
      access = this.deps.access(target);
      const snapshot = await (this.deps.build ?? buildSnapshot)({
        provider: this.deps.provider,
        image: target.image,
        origin: access.origin,
        base: target.base,
        clone: target.clone,
        env: access.env,
        prepare: access.prepare,
        files: access.files,
        name: snapshotName(target, this.deps.worker),
        labels: { organization: target.organizationId, worker: this.deps.worker },
        log: this.deps.log,
      }, this.deps.now);
      if (this.entries.get(targetKey(target)) !== entry || entry.target.image !== target.image || entry.target.snapshotIntervalMinutes <= 0) {
        this.retired.add(snapshot.image);
        return;
      }
      if (entry.snapshot) this.retired.add(entry.snapshot.image);
      entry.snapshot = snapshot;
      this.deps.log(`[snapshot] ${label} at ${snapshot.commit.slice(0, 12)} built in ${Math.round((this.deps.now() - started) / 1000)}s`);
      await entry.pool.setImage(snapshot.image);
      await this.removeRetired();
    } catch (err) {
      this.deps.log(`[snapshot] ${label} failed, sandboxes keep starting from ${entry.pool.image}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      access?.release();
    }
  }

  private async removeRetired() {
    const remove = this.deps.provider.removeSnapshot?.bind(this.deps.provider);
    if (!remove) return;
    for (const image of this.retired) {
      if (await remove(image).catch(() => false)) this.retired.delete(image);
    }
  }
}
