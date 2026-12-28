import { describe, expect, it, vi } from "vitest";
import { metered, SandboxPool, withEnv, type Sandbox, type SandboxProvider } from "../src/index";

function fakeProvider(opts: { fail?: boolean } = {}) {
  let n = 0;
  const created: { id: string; image?: string; labels?: Record<string, string> }[] = [];
  const destroyed = new Set<string>();
  const dead = new Set<string>();
  const envs: Record<string, string>[] = [];
  const provider: SandboxProvider = {
    async create({ image, labels }) {
      if (opts.fail) throw new Error("docker is down");
      const id = `sb-${++n}`;
      created.push({ id, image, labels });
      const sandbox: Sandbox = {
        id,
        async exec(_cmd, o) {
          envs.push(o?.env ?? {});
          return dead.has(id) ? { exitCode: 137, stdout: "", stderr: "gone" } : { exitCode: 0, stdout: "", stderr: "" };
        },
        readFile: async () => "",
        writeFile: async () => {},
        destroy: async () => void destroyed.add(id),
      };
      return sandbox;
    },
  };
  return { provider, created, destroyed, dead, envs };
}

describe("SandboxPool", () => {
  it("keeps `size` sandboxes idle and hands one out warm", async () => {
    const f = fakeProvider();
    const pool = new SandboxPool({ provider: f.provider, image: "img:1", size: 2, now: () => 123 });
    await pool.replenish();
    expect(pool.idle).toBe(2);
    expect(f.created.every((c) => c.image === "img:1" && c.labels?.pooled === "123")).toBe(true);

    const sb = await pool.claim();
    expect(sb.warm).toBe(true);
    expect(["sb-1", "sb-2"]).toContain(sb.id);
  });

  it("replenishes in the background after a claim", async () => {
    const f = fakeProvider();
    const pool = new SandboxPool({ provider: f.provider, image: "img:1", size: 2 });
    await pool.replenish();
    await pool.claim();
    await pool.replenish();
    expect(pool.idle).toBe(2);
    expect(f.created).toHaveLength(3);
  });

  it("never hands the same sandbox to two runs", async () => {
    const f = fakeProvider();
    const pool = new SandboxPool({ provider: f.provider, image: "img:1", size: 2 });
    await pool.replenish();
    const claimed = await Promise.all(Array.from({ length: 6 }, () => pool.claim()));
    expect(new Set(claimed.map((s) => s.id)).size).toBe(6);
  });

  it("falls back to a cold start, with a log line, when the pool is empty", async () => {
    const f = fakeProvider();
    const logs: string[] = [];
    const pool = new SandboxPool({ provider: f.provider, image: "img:1", size: 2, log: (m) => logs.push(m) });
    const sb = await pool.claim({ labels: { blueprint: "plan" } });
    expect(sb.warm).toBeFalsy();
    expect(f.created[f.created.length - 1]?.labels).toEqual({ blueprint: "plan" });
    expect(logs.some((l) => l.includes("empty, cold-starting"))).toBe(true);
    await pool.replenish();
    expect(pool.idle).toBe(2);
  });

  it("cold-starts a claim for another image, leaving the pool as it is", async () => {
    const f = fakeProvider();
    const pool = new SandboxPool({ provider: f.provider, image: "img:1", size: 1 });
    await pool.replenish();
    const sb = await pool.claim({ image: "custom:2" });
    expect(sb.warm).toBeFalsy();
    expect(f.created.at(-1)?.image).toBe("custom:2");
    expect(pool.idle).toBe(1);
  });

  it("discards an idle sandbox that died and takes the next one", async () => {
    const f = fakeProvider();
    const pool = new SandboxPool({ provider: f.provider, image: "img:1", size: 2 });
    await pool.replenish();
    f.dead.add("sb-1");
    const sb = await pool.claim();
    expect(sb.id).toBe("sb-2");
    expect(f.destroyed.has("sb-1")).toBe(true);
  });

  it("cold-starts and logs when idle sandboxes cannot be started", async () => {
    const logs: string[] = [];
    const broken = fakeProvider({ fail: true });
    const pool = new SandboxPool({ provider: broken.provider, image: "img:1", size: 2, log: (m) => logs.push(m) });
    await pool.replenish();
    expect(pool.idle).toBe(0);
    expect(logs.some((l) => l.includes("docker is down"))).toBe(true);
    await expect(pool.claim()).rejects.toThrow("docker is down");
  });

  it("with size 0 never keeps idle sandboxes", async () => {
    const f = fakeProvider();
    const logs: string[] = [];
    const pool = new SandboxPool({ provider: f.provider, image: "img:1", size: 0, log: (m) => logs.push(m) });
    await pool.replenish();
    const sb = await pool.claim();
    expect(sb.warm).toBeFalsy();
    expect(f.created).toHaveLength(1);
    expect(logs).toEqual([]);
  });

  it("swaps idle sandboxes for ones on a new snapshot", async () => {
    const f = fakeProvider();
    const pool = new SandboxPool({ provider: f.provider, image: "img:1", size: 2 });
    await pool.replenish();
    await pool.setImage("snap:2");
    expect(f.destroyed).toEqual(new Set(["sb-1", "sb-2"]));
    expect(pool.idle).toBe(2);
    expect(f.created.slice(2).every((c) => c.image === "snap:2")).toBe(true);
  });

  it("refills on the new snapshot when it arrives while a sandbox is still starting", async () => {
    const f = fakeProvider();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: SandboxProvider = {
      create: async (o) => {
        if (o?.image === "img:1") await gate;
        return f.provider.create(o);
      },
    };
    const pool = new SandboxPool({ provider: slow, image: "img:1", size: 1 });
    void pool.replenish();
    const switched = pool.setImage("snap:1");
    release();
    await switched;
    // No `pool.replenish()` here: the pool has to start the replacement itself, not wait for the next claim.
    await vi.waitFor(() => expect(pool.idle).toBe(1));
    expect(f.created.map((c) => c.image)).toEqual(["img:1", "snap:1"]);
    expect(f.destroyed).toEqual(new Set(["sb-1"]));
  });

  it("replaces idle sandboxes that waited longer than maxIdleMs", async () => {
    const f = fakeProvider();
    let now = 0;
    const pool = new SandboxPool({ provider: f.provider, image: "img:1", size: 2, maxIdleMs: 1000, now: () => now });
    await pool.replenish();
    now = 999;
    await pool.recycle();
    expect(f.destroyed.size).toBe(0);
    now = 1000;
    await pool.recycle();
    expect(f.destroyed).toEqual(new Set(["sb-1", "sb-2"]));
    expect(pool.idle).toBe(2);
  });

  it("passes adopt through to the provider's sandbox", async () => {
    const adopted: string[] = [];
    const provider: SandboxProvider = {
      create: async () => ({
        id: "sb-a",
        exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        readFile: async () => "",
        writeFile: async () => {},
        destroy: async () => {},
        adopt: async (runId) => void adopted.push(runId),
      }),
    };
    const pool = new SandboxPool({ provider, image: "img:1", size: 1 });
    await pool.replenish();
    const sb = withEnv(await pool.claim(), { A: "1" });
    await sb.adopt?.("run-1");
    expect(adopted).toEqual(["run-1"]);
  });

  it("shrinks, and destroys everything idle on close", async () => {
    const f = fakeProvider();
    const pool = new SandboxPool({ provider: f.provider, image: "img:1", size: 3 });
    await pool.replenish();
    await pool.setSize(1);
    expect(pool.idle).toBe(1);
    await pool.close();
    expect(pool.idle).toBe(0);
    expect(f.destroyed.size).toBe(3);
    await expect(pool.claim()).rejects.toThrow("closed");
  });
});

describe("withEnv", () => {
  it("adds run-specific variables to every command, letting the command's own win", async () => {
    const f = fakeProvider();
    const sb = withEnv(await f.provider.create({}), { HTTPS_PROXY: "http://lease@proxy", A: "1" });
    await sb.exec("x", { env: { A: "2" } });
    expect(f.envs.at(-1)).toEqual({ HTTPS_PROXY: "http://lease@proxy", A: "2" });
  });
});

describe("metered", () => {
  const sandbox = (): Sandbox & { destroyed: number } => ({
    id: "sb-1",
    destroyed: 0,
    exec: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
    readFile: async () => "",
    writeFile: async () => {},
    async destroy() {
      this.destroyed++;
    },
  });

  it("reports the time from start to destroy once, even if stopped again after", async () => {
    let t = 1000;
    const times: number[] = [];
    const inner = sandbox();
    const m = metered(inner, (ms) => void times.push(ms), () => t);
    t = 61_000;
    expect((await m.sandbox.exec("true")).stdout).toBe("ok");
    await m.sandbox.destroy();
    t = 99_000;
    m.stop();
    expect(times).toEqual([60_000]);
    expect(inner.destroyed).toBe(1);
  });

  it("stops the clock when the run ends before the sandbox is destroyed", () => {
    let t = 0;
    const times: number[] = [];
    const m = metered(sandbox(), (ms) => void times.push(ms), () => t);
    t = 5_000;
    m.stop();
    m.stop();
    expect(times).toEqual([5_000]);
  });
});
