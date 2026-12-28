import pg from "pg";
import { env } from "./env";

/**
 * Read-only looks at the install's database. The suite drives Gustwork through the browser; it
 * reads the database for what the report needs (cost, CI rounds, each run's events) and to wait
 * on runs that take minutes without hammering a page.
 */

let pool: pg.Pool | undefined;
const db = () => (pool ??= new pg.Pool({ connectionString: env.databaseUrl, max: 2 }));
export const closeDb = async () => {
  await pool?.end();
  pool = undefined;
};

export type RunStatus = "queued" | "running" | "taken_over" | "succeeded" | "failed" | "needs_human" | "cancelled";
export const ENDED: RunStatus[] = ["succeeded", "failed", "needs_human", "cancelled"];

export interface RunRow {
  id: string;
  blueprint: string;
  status: RunStatus;
  sessionId: string | null;
  branch: string | null;
  prUrl: string | null;
  error: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export interface RunEvent {
  at: Date;
  event: { type: string; [key: string]: unknown };
}

export interface ModelUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** Null when the model has no price, so no cost can be estimated. */
  costUsd: number | null;
}

const RUN = `id, blueprint, status, session_id as "sessionId", branch, pr_url as "prUrl", error, created_at as "createdAt", started_at as "startedAt", finished_at as "finishedAt"`;

/** Every run of this install, for cleaning up the sandboxes they may have left. */
export const allRunIds = async () => (await db().query<{ id: string }>("select id from runs")).rows.map((r) => r.id);

export async function runById(id: string): Promise<RunRow | undefined> {
  return (await db().query<RunRow>(`select ${RUN} from runs where id = $1`, [id])).rows[0];
}

/** Every run of a session, oldest first. */
export async function runsOfSession(sessionId: string): Promise<RunRow[]> {
  return (await db().query<RunRow>(`select ${RUN} from runs where session_id = $1 order by created_at, id`, [sessionId])).rows;
}

export async function eventsOf(runId: string): Promise<RunEvent[]> {
  return (await db().query<RunEvent>(`select created_at as at, event from run_events where run_id = $1 order by id`, [runId])).rows;
}

export async function usageOf(runId: string): Promise<ModelUsage> {
  const [row] = (
    await db().query<{ calls: string; input: string; output: string; cost: number | null; unpriced: string }>(
      `select count(*) as calls,
              coalesce(sum(input_tokens + cache_read_tokens + cache_write_tokens), 0) as input,
              coalesce(sum(output_tokens), 0) as output,
              sum(cost_usd) as cost,
              count(*) filter (where cost_usd is null and status between 200 and 299) as unpriced
         from model_calls where run_id = $1`,
      [runId],
    )
  ).rows;
  const calls = Number(row?.calls ?? 0);
  return { calls, inputTokens: Number(row?.input ?? 0), outputTokens: Number(row?.output ?? 0), costUsd: calls === 0 ? 0 : Number(row?.unpriced) > 0 ? null : (row?.cost ?? 0) };
}

/** Sessions whose title contains `text`, newest first: how the suite finds a session that started outside the browser. */
export async function sessionsTitled(text: string): Promise<{ id: string; workspaceId: string; title: string }[]> {
  return (await db().query<{ id: string; workspaceId: string; title: string }>(`select id, workspace_id as "workspaceId", title from sessions where title ilike '%' || $1 || '%' order by created_at desc`, [text])).rows;
}

export class RunWaitError extends Error {
  constructor(
    message: string,
    readonly run?: RunRow,
  ) {
    super(message);
  }
}

/**
 * Waits for a run to exist and reach one of `statuses`. Fails as soon as the run ends some other
 * way, with the run's own error, instead of sitting out the timeout.
 */
export async function waitForRun(what: string, find: () => Promise<RunRow | undefined>, statuses: RunStatus[], minutes: number): Promise<RunRow> {
  const deadline = Date.now() + minutes * 60_000;
  let last: RunRow | undefined;
  for (;;) {
    last = await find();
    if (last && statuses.includes(last.status)) return last;
    if (last && ENDED.includes(last.status)) {
      throw new RunWaitError(`${what}: the run ended as ${last.status}, expected ${statuses.join(" or ")}.${last.error ? `\n${last.error.slice(0, 1500)}` : ""}`, last);
    }
    if (Date.now() > deadline) throw new RunWaitError(`${what}: still ${last ? last.status : "not started"} after ${minutes} min, expected ${statuses.join(" or ")}.`, last);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

/** Waits for something a run does on the way (an event), failing early if the run ends first. */
export async function waitForEvent(what: string, runId: string, match: (e: RunEvent["event"]) => boolean, minutes: number): Promise<RunEvent> {
  const deadline = Date.now() + minutes * 60_000;
  for (;;) {
    const found = (await eventsOf(runId)).find((e) => match(e.event));
    if (found) return found;
    const run = await runById(runId);
    if (run && ENDED.includes(run.status)) throw new RunWaitError(`${what}: the run ended as ${run.status} first.${run.error ? `\n${run.error.slice(0, 1500)}` : ""}`, run);
    if (Date.now() > deadline) throw new RunWaitError(`${what}: not seen after ${minutes} min.`, run);
    await new Promise((r) => setTimeout(r, 3000));
  }
}
