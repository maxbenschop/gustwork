import { sandboxWorkers, scopedDb, type BasePool } from "@gustwork/db";
import { CloudCredentials } from "@gustwork/gateway";
import { eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import { forever, startTimers, type TimersDeps } from "../src/timers";
import { scopedTestDb } from "./scoped-db";

/* The worker's timers (HALL-151: split out of index.ts). */

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("forever", () => {
  it("runs now and then on every tick, never two at once", async () => {
    let running = 0;
    let most = 0;
    let calls = 0;
    const timer = forever(
      "slow",
      async () => {
        calls++;
        running++;
        most = Math.max(most, running);
        await wait(30);
        running--;
      },
      5,
    );
    await wait(100);
    clearInterval(timer);
    expect(calls).toBeGreaterThan(1);
    expect(most).toBe(1);
  });

  it("a failure is logged with the timer's name, and the next tick runs", async () => {
    const logged: unknown[][] = [];
    let calls = 0;
    const timer = forever(
      "flaky",
      async () => {
        calls++;
        throw new Error("boom");
      },
      5,
      (...a) => void logged.push(a),
    );
    await wait(40);
    clearInterval(timer);
    expect(calls).toBeGreaterThan(1);
    expect(logged[0]![0]).toBe("[flaky]");
  });

  it("a tick whose query is never answered fails after a while, so the timer goes on (gustwork#370)", async () => {
    vi.useFakeTimers();
    try {
      // A server that vanished: its connections stay open, and nothing comes back.
      const silent: BasePool = { connect: async () => ({ query: () => new Promise(() => {}), release: () => {} }) };
      const logged: unknown[][] = [];
      let calls = 0;
      const timer = forever("silent", async () => (calls++, void (await scopedDb(silent, () => null).execute(sql`select 1`))), 1_000, (...a) => void logged.push(a));
      await vi.advanceTimersByTimeAsync(59_000);
      expect([calls, logged.length]).toEqual([1, 0]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect([calls, logged.length]).toEqual([2, 1]);
      clearInterval(timer);
    } finally {
      vi.useRealTimers();
    }
  });
});

const { db, system, orgId, close } = await scopedTestDb();
afterAll(close);

describe("startTimers", () => {
  function deps(overrides: Partial<TimersDeps> = {}): TimersDeps & { calls: string[] } {
    const calls: string[] = [];
    const tick = (name: string) => async () => void calls.push(name);
    return {
      calls,
      db,
      system: () => system,
      env: {},
      hosted: false,
      workerId: "w-test",
      concurrency: 3,
      provider: { capabilities: () => ({ provider: "docker", isolation: "container", isolationDetail: "x", snapshots: true, terminal: true, capacity: "x" }) },
      durable: { heartbeat: tick("heartbeat"), reap: tick("reap") },
      deliveryTick: tick("notify"),
      syncPools: tick("pool"),
      wakeRunQueue: tick("queue"),
      releaseWaitingHandoffs: tick("review-cap"),
      reportFixes: tick("fix-report"),
      streamCredentials: new CloudCredentials({ allowEnvironment: false }),
      hostname: "test",
      organizations: async () => [orgId],
      log: { log: () => {}, warn: () => {}, error: () => {} },
      ...overrides,
    };
  }

  it("starts every timer at once, and reports this worker's sandboxes", async () => {
    const d = deps();
    const timers = startTimers(d);
    await wait(100);
    timers.forEach(clearInterval);
    expect(new Set(d.calls)).toEqual(new Set(["heartbeat", "reap", "notify", "pool", "queue", "review-cap", "fix-report"]));
    const [row] = await system.select().from(sandboxWorkers).where(eq(sandboxWorkers.workerId, "w-test"));
    expect(row).toMatchObject({ workerId: "w-test", concurrency: 3 });
  });

  it("warns when GUSTWORK_AUDIT_RETENTION_DAYS asks for less than the minimum", async () => {
    const warned: string[] = [];
    const timers = startTimers(deps({ env: { GUSTWORK_AUDIT_RETENTION_DAYS: "7" }, log: { log: () => {}, warn: (m: string) => void warned.push(m), error: () => {} } }));
    timers.forEach(clearInterval);
    await wait(50);
    expect(warned.some((w) => w.startsWith("[audit] GUSTWORK_AUDIT_RETENTION_DAYS can't be below"))).toBe(true);
  });
});
