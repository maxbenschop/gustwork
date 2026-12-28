import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { drainMsOf, shutdownHandler, type ShutdownDeps } from "../src/shutdown";

/* Stopping a worker (HALL-151: split out of index.ts): drain, stop runs, stop the queue, close what is open, in that order. */

function setup(opts: { drainMs?: number; active?: number; failClose?: string } = {}) {
  const steps: string[] = [];
  const active = new Set<string>(Array.from({ length: opts.active ?? 0 }, (_, i) => `run-${i}`));
  const timer = setInterval(() => steps.push("tick"), 5);
  const logs: string[] = [];
  const deps: ShutdownDeps = {
    drainMs: opts.drainMs ?? 0,
    durable: { active, stopAll: () => void steps.push("stop runs") },
    boss: {
      getQueues: async () => [{ name: "q1" }, { name: "q2" }],
      offWork: async (name) => void steps.push(`off ${name}`),
      stop: async () => void steps.push("stop queue"),
    },
    timers: [timer],
    close: ["worker row", "pools", "attach", "egress", "probes"].map((name) => ({
      name,
      run: async () => {
        steps.push(`close ${name}`);
        if (name === opts.failClose) throw new Error(`${name} broke`);
      },
    })),
    log: { info: (m) => void logs.push(m), warn: (m) => void logs.push(m) },
    pollMs: 5,
  };
  return { handler: shutdownHandler(deps), steps, active, logs };
}

describe("shutdown", () => {
  it("without a drain: stops runs, then the queue, then closes everything in order", async () => {
    const { handler, steps } = setup({ active: 2 });
    expect(handler.stopping()).toBe(false);
    await handler.shutdown();
    expect(handler.stopping()).toBe(true);
    const settled = steps.filter((s) => s !== "tick");
    expect(settled).toEqual(["stop runs", "stop queue", "close worker row", "close pools", "close attach", "close egress", "close probes"]);
    // The timers are cleared: nothing ticks after shutdown.
    const ticks = steps.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(steps.length).toBe(ticks);
  });

  it("with a drain and runs in flight: stops taking work on every queue and waits for them", async () => {
    const { handler, steps, active, logs } = setup({ drainMs: 5_000, active: 1 });
    const done = handler.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    expect(steps.filter((s) => s.startsWith("off "))).toEqual(["off q1", "off q2"]);
    expect(steps).not.toContain("stop runs");
    active.clear();
    await done;
    expect(logs).toContain("drained: every run finished");
    expect(steps).toContain("stop runs");
  });

  it("a second call ends the drain and hands the remaining runs off", async () => {
    const { handler, steps, logs } = setup({ drainMs: 60_000, active: 1 });
    const first = handler.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    await handler.shutdown();
    await first;
    expect(logs).toContain("drain ended: handing the remaining runs off");
    expect(steps).toContain("stop runs");
  });

  it("one thing that won't close is logged, and the rest still close", async () => {
    const { handler, steps, logs } = setup({ failClose: "pools" });
    await handler.shutdown();
    expect(steps.filter((s) => s.startsWith("close "))).toEqual(["close worker row", "close pools", "close attach", "close egress", "close probes"]);
    expect(logs).toContain("could not close pools on shutdown");
  });

  it("surviveRejections: a promise nobody waited for is logged, and doesn't take the worker's other runs with it (gustwork#370)", { timeout: 30_000 }, async () => {
    const script = (first: string) => `import { surviveRejections } from "./src/shutdown.ts"; ${first} Promise.reject(new Error("one run's")); setTimeout(() => console.log("still running"), 20);`;
    const run = (first: string) => promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script(first)], { cwd: new URL("..", import.meta.url) });
    await expect(run("")).rejects.toMatchObject({ code: 1, stdout: "" });
    expect((await run("surviveRejections({ error: (message, { err }) => console.log(message, err.message) });")).stdout).toBe("a promise nobody waited for failed one run's\nstill running\n");
  });

  it("drainMsOf: GUSTWORK_WORKER_DRAIN_SECONDS in milliseconds; unset or nonsense is no drain", () => {
    expect(drainMsOf({})).toBe(0);
    expect(drainMsOf({ GUSTWORK_WORKER_DRAIN_SECONDS: "90" })).toBe(90_000);
    expect(drainMsOf({ GUSTWORK_WORKER_DRAIN_SECONDS: "-5" })).toBe(0);
    expect(drainMsOf({ GUSTWORK_WORKER_DRAIN_SECONDS: "soon" })).toBe(0);
  });
});
