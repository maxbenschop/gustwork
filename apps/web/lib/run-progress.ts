import "server-only";
import type { StackState } from "@gustwork/core";
import { runEvents, type RunStatus } from "@gustwork/db";
import { and, asc, desc, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { runStage, type RunStage } from "@/lib/run-stage";

/**
 * The stage (Plan, Code, CI, Review) of each running run in `list`, for the stage ticks in
 * its status pill. One query, only for runs that are running: the latest `step.started` or
 * `stack.item` event of each. Runs that aren't running are left out of the map.
 */
export async function runStages(list: { id: string; status: RunStatus; blueprint: string }[]): Promise<Map<string, RunStage>> {
  const running = list.filter((r) => r.status === "running");
  const stages = new Map<string, RunStage>();
  if (!running.length) return stages;
  const latest = await db
    .selectDistinctOn([runEvents.runId], {
      runId: runEvents.runId,
      type: sql<string>`${runEvents.event}->>'type'`,
      kind: sql<string | null>`${runEvents.event}->>'kind'`,
      state: sql<string | null>`${runEvents.event}->>'state'`,
    })
    .from(runEvents)
    .where(and(inArray(runEvents.runId, running.map((r) => r.id)), sql`${runEvents.event}->>'type' in ('step.started', 'stack.item')`))
    .orderBy(asc(runEvents.runId), desc(runEvents.id));
  const byRun = new Map(latest.map((e) => [e.runId, e]));
  for (const r of running) {
    const e = byRun.get(r.id);
    stages.set(
      r.id,
      runStage({
        blueprint: r.blueprint,
        stepKind: e?.type === "step.started" ? e.kind : e?.type === "stack.item" ? "stack" : null,
        stackState: e?.type === "stack.item" ? (e.state as StackState | null) : null,
      }),
    );
  }
  return stages;
}
