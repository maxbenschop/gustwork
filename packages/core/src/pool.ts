import type { Sandbox, SandboxProvider } from "./ports";

export interface SandboxPoolOptions {
  /** Starts the idle sandboxes. They must not carry anything specific to one run (no proxy lease, no credentials). */
  provider: SandboxProvider;
  /** The image idle sandboxes start from: the environment's image, or its latest repo snapshot. */
  image: string;
  /** How many idle sandboxes to keep ready. 0 turns the pool off: every claim is a cold start. */
  size: number;
  labels?: Record<string, string>;
  log?: (message: string) => void;
  /** Idle sandboxes older than this are replaced (default 6 hours), so a dead worker's leftovers can be told apart by age. */
  maxIdleMs?: number;
  now?: () => number;
}

/** Idle sandboxes are labelled `pooled=<ms since epoch they started>`. */
export const POOLED_LABEL = "pooled";
export const DEFAULT_MAX_IDLE_MS = 6 * 3_600_000;

/**
 * Keeps a few sandboxes started and idle so a run can claim one instead of
 * waiting for a container to boot and a repo to clone. A claimed sandbox
 * leaves the pool for good: the pool never hands it out again, and the run
 * destroys it. Each claim starts a replacement in the background. When the
 * pool is empty, a claim falls back to a cold start.
 */
export class SandboxPool {
  private idleSandboxes: { sandbox: Sandbox; image: string; startedAt: number }[] = [];
  private starting = 0;
  private closed = false;
  private filling: Promise<void> = Promise.resolve();
  private opts: SandboxPoolOptions;

  constructor(opts: SandboxPoolOptions) {
    this.opts = { ...opts };
  }

  get image() {
    return this.opts.image;
  }

  get size() {
    return this.opts.size;
  }

  /** Idle sandboxes ready to claim right now. */
  get idle() {
    return this.idleSandboxes.length;
  }

  /**
   * Hands out a ready sandbox, or starts one when none is ready. A claim for
   * another image than the pool's (a blueprint that pins its own) is always cold.
   */
  async claim(opts: { image?: string; labels?: Record<string, string> } = {}): Promise<Sandbox> {
    if (this.closed) throw new Error("sandbox pool is closed");
    const image = opts.image ?? this.opts.image;
    if (image === this.opts.image) {
      let entry: { sandbox: Sandbox } | undefined;
      while ((entry = this.idleSandboxes.shift())) {
        void this.replenish();
        // An idle container can die (a Docker restart, the OOM killer): check before handing it out.
        const alive = await entry.sandbox.exec("true", { timeoutMs: 5_000 }).then((r) => r.exitCode === 0, () => false);
        if (alive) return warm(entry.sandbox);
        this.log(`idle sandbox ${entry.sandbox.id.slice(0, 12)} is gone, discarding it`);
        void entry.sandbox.destroy().catch(() => {});
      }
      if (this.opts.size > 0) this.log(`pool for ${this.opts.image} is empty, cold-starting a sandbox`);
      void this.replenish();
    }
    return this.opts.provider.create({ image, labels: { ...this.opts.labels, ...opts.labels } });
  }

  /** Starts sandboxes until `size` are idle or starting. Resolves once those have started (or failed to). */
  replenish(): Promise<void> {
    const missing = this.opts.size - this.idleSandboxes.length - this.starting;
    if (this.closed || missing <= 0) return this.filling;
    const image = this.opts.image;
    const starts = Array.from({ length: missing }, async () => {
      this.starting++;
      try {
        const startedAt = this.now();
        const sandbox = await this.opts.provider.create({ image, labels: { ...this.opts.labels, [POOLED_LABEL]: String(startedAt) } });
        // The pool moved on (closed, new snapshot, smaller size) while this one started.
        if (this.closed || image !== this.opts.image || this.idleSandboxes.length >= this.opts.size) {
          await sandbox.destroy().catch(() => {});
        } else {
          this.idleSandboxes.push({ sandbox, image, startedAt });
        }
      } catch (err) {
        this.log(`could not start an idle sandbox: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.starting--;
      }
      // `setImage` counted this start as one on its way, then it was thrown away for being on the
      // old image: start its replacement, or the pool stays short until the next claim.
      if (image !== this.opts.image) void this.replenish();
    });
    this.filling = Promise.all([this.filling, ...starts]).then(() => {});
    return this.filling;
  }

  /** Replaces idle sandboxes that have waited longer than `maxIdleMs`. */
  async recycle() {
    const cutoff = this.now() - (this.opts.maxIdleMs ?? DEFAULT_MAX_IDLE_MS);
    const old = this.idleSandboxes.filter((e) => e.startedAt <= cutoff);
    if (!old.length) return;
    this.idleSandboxes = this.idleSandboxes.filter((e) => e.startedAt > cutoff);
    await Promise.all(old.map((e) => e.sandbox.destroy().catch(() => {})));
    await this.replenish();
  }

  /** Switches to a new image (a fresh repo snapshot): idle sandboxes on the old one are destroyed and replaced. */
  async setImage(image: string) {
    if (image === this.opts.image) return;
    this.opts.image = image;
    await this.drainIdle();
    await this.replenish();
  }

  async setSize(size: number) {
    this.opts.size = Math.max(0, size);
    const extra = this.idleSandboxes.splice(this.opts.size);
    await Promise.all(extra.map((e) => e.sandbox.destroy().catch(() => {})));
    await this.replenish();
  }

  /** Destroys every idle sandbox and stops replenishing. Claimed sandboxes belong to their runs and are left alone. */
  async close() {
    this.closed = true;
    await this.drainIdle();
    await this.filling;
  }

  private async drainIdle() {
    const idle = this.idleSandboxes.splice(0);
    await Promise.all(idle.map((e) => e.sandbox.destroy().catch(() => {})));
  }

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  private log(message: string) {
    this.opts.log?.(message);
  }
}

/** Marks a sandbox as claimed from a pool, without touching how it works. */
function warm(sandbox: Sandbox): Sandbox {
  return {
    id: sandbox.id,
    warm: true,
    adopt: sandbox.adopt?.bind(sandbox),
    exec: (cmd, opts) => sandbox.exec(cmd, opts),
    spawn: sandbox.spawn?.bind(sandbox),
    readFile: (path) => sandbox.readFile(path),
    writeFile: (path, content) => sandbox.writeFile(path, content),
    destroy: () => sandbox.destroy(),
  };
}

/**
 * Gives every command in a sandbox some environment variables, for values a
 * pooled sandbox cannot get when it starts because they belong to one run
 * (the run's egress proxy lease). A command's own `env` wins over these.
 */
export function withEnv(sandbox: Sandbox, env: Record<string, string>): Sandbox {
  return {
    id: sandbox.id,
    warm: sandbox.warm,
    adopt: sandbox.adopt?.bind(sandbox),
    exec: (cmd, opts = {}) => sandbox.exec(cmd, { ...opts, env: { ...env, ...opts.env } }),
    // A person's shell gets the same environment as the agent's commands.
    spawn: sandbox.spawn && ((cmd, opts = {}) => sandbox.spawn!(cmd, { ...opts, env: { ...env, ...opts.env } })),
    readFile: (path) => sandbox.readFile(path),
    writeFile: (path, content) => sandbox.writeFile(path, content),
    destroy: () => sandbox.destroy(),
  };
}

/**
 * Times a sandbox from now until it is destroyed, for its cost. `stop` ends the
 * clock early (when the run ends and the sandbox may outlive it); the time is
 * reported once, whichever comes first.
 */
export function metered(sandbox: Sandbox, report: (ms: number) => void, now: () => number = Date.now): { sandbox: Sandbox; stop: () => void } {
  const started = now();
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    report(Math.max(0, now() - started));
  };
  return {
    stop,
    sandbox: {
      id: sandbox.id,
      warm: sandbox.warm,
      adopt: sandbox.adopt?.bind(sandbox),
      exec: (cmd, opts) => sandbox.exec(cmd, opts),
      spawn: sandbox.spawn?.bind(sandbox),
      readFile: (path) => sandbox.readFile(path),
      writeFile: (path, content) => sandbox.writeFile(path, content),
      destroy: async () => {
        stop();
        await sandbox.destroy();
      },
    },
  };
}
