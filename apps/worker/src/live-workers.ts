import { sandboxWorkers, type Db } from "@gustwork/db";
import { gte } from "drizzle-orm";

/** A worker reports itself every 30 seconds (./timers.ts). One that said nothing for this long is gone; one that stops in good order removes its row. */
export const WORKER_GONE_MS = 10 * 60_000;

/** The part of a worker's id no other worker has: what its sandboxes and snapshots are marked with. */
export const workerKey = (workerId: string) => workerId.slice(workerId.lastIndexOf(":") + 1);

/** The keys of the workers that are running, on any machine. This one always is. */
export async function liveWorkers(db: Db, workerId: string, now: number): Promise<Set<string>> {
  const rows = await db.select({ id: sandboxWorkers.workerId }).from(sandboxWorkers).where(gte(sandboxWorkers.seenAt, new Date(now - WORKER_GONE_MS)));
  return new Set([workerId, ...rows.map((r) => r.id)].map(workerKey));
}
