import { errorFields } from "@gustwork/telemetry";
import { waitUntilIdle } from "./durable";

export interface ShutdownDeps {
  /** GUSTWORK_WORKER_DRAIN_SECONDS, in milliseconds. */
  drainMs: number;
  durable: { readonly active: { readonly size: number }; stopAll(): void };
  boss: { getQueues(): Promise<{ name: string }[]>; offWork(name: string, options: { wait: boolean }): Promise<void>; stop(options: { graceful: boolean; timeout: number }): Promise<void> };
  /** Every interval the worker started. */
  timers: NodeJS.Timeout[];
  /** Run in order once the queue has stopped, each one's failure logged and the rest still run. */
  close: { name: string; run: () => unknown }[];
  log: { info(message: string, fields?: Record<string, unknown>): void; warn(message: string, fields?: Record<string, unknown>): void };
  /** Polling while draining; a test passes a short one. */
  pollMs?: number;
}

/**
 * Node ends a process when a promise fails that nobody waits for, and with this one every run in it. What
 * failed belonged to one run at most (gustwork#370), so it is logged and the rest goes on. An error that is
 * thrown outside any promise still ends the process: nobody knows what it left half done.
 */
export function surviveRejections(log: { error(message: string, fields?: Record<string, unknown>): void }) {
  process.on("unhandledRejection", (err) => log.error("a promise nobody waited for failed", errorFields(err)));
}

/** GUSTWORK_WORKER_DRAIN_SECONDS (default 0) as milliseconds; anything that isn't a positive number is 0. */
export const drainMsOf = (env: Record<string, string | undefined>) => Math.max(0, Number(env.GUSTWORK_WORKER_DRAIN_SECONDS ?? "0") || 0) * 1000;

/**
 * Shutdown (docs/architecture.md). A worker told to stop lets its runs finish for up to `drainMs` first:
 * it takes no new work, keeps heartbeating, and its sandboxes stay reachable. What is still running after
 * that is stopped and handed to the next worker. A second call ends the wait. Resolves once everything
 * is closed; the entry point then exits.
 */
export function shutdownHandler({ drainMs, durable, boss, timers, close, log, pollMs }: ShutdownDeps) {
  const hurry = new AbortController();
  let stopping = false;
  let done: Promise<void> | undefined;

  async function stop() {
    if (drainMs > 0 && durable.active.size > 0) {
      log.info("draining: no new work, waiting for runs to finish", { runs: durable.active.size, seconds: drainMs / 1000 });
      // Stops fetching on every queue without waiting for the jobs in flight; they finish as usual.
      await Promise.allSettled((await boss.getQueues()).map((q) => boss.offWork(q.name, { wait: false })));
      const idle = await waitUntilIdle(durable.active, drainMs, { signal: hurry.signal, pollMs });
      log.info(idle ? "drained: every run finished" : "drain ended: handing the remaining runs off", { runs: durable.active.size });
    }
    timers.forEach(clearInterval);
    // Stop every run now rather than wait hours for it: each destroys its sandbox and is resumed by the next reaper.
    durable.stopAll();
    await boss.stop({ graceful: true, timeout: 30_000 });
    for (const c of close) {
      try {
        await c.run();
      } catch (err) {
        log.warn(`could not close ${c.name} on shutdown`, { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  return {
    /** The first call stops the worker; a second one, while draining, hands the remaining runs off now. */
    shutdown(): Promise<void> {
      if (stopping) {
        hurry.abort();
        return done!;
      }
      stopping = true;
      done = stop();
      return done;
    },
    stopping: () => stopping,
  };
}
