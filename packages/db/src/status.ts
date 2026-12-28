import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "./schema";

type AnyDb = NodePgDatabase<typeof schema>;

export interface RunStats {
  byStatus: { status: string; blueprint: string; count: number }[];
  queued: number;
  oldestQueuedSeconds: number;
}

/**
 * Run counts for metrics and Admin > System. One cheap grouped query, over whatever organizations
 * `db` can see: the worker's metrics use the system handle (every organization), the System page
 * the request's own.
 *
 * The oldest wait leaves out hand-offs waiting for review capacity (gustwork#214): they wait for people,
 * by design and possibly for days, not for a worker, so they mustn't trip the queue-age alert.
 */
export async function runStats(db: AnyDb): Promise<RunStats> {
  const rows = await db.execute<{ status: string; blueprint: string; count: string; oldest: string | null }>(
    sql`select status, blueprint, count(*)::text as count,
          case when status = 'queued' then extract(epoch from now() - min(created_at) filter (where held_for_review_at is null))::text end as oldest
        from runs group by status, blueprint`,
  );
  const byStatus = rows.rows.map((r) => ({ status: r.status, blueprint: r.blueprint, count: Number(r.count) }));
  const queuedRows = rows.rows.filter((r) => r.status === "queued");
  return {
    byStatus,
    queued: queuedRows.reduce((n, r) => n + Number(r.count), 0),
    oldestQueuedSeconds: Math.max(0, ...queuedRows.map((r) => Number(r.oldest ?? 0))),
  };
}

export interface UnitRunStats {
  /** The business unit; null for the organization's own bucket (teams outside a unit, workspaces without a team). */
  unitId: string | null;
  name: string | null;
  running: number;
  queued: number;
}

/**
 * Runs executing and queued per business unit, for Admin > System (gustwork#216): the buckets the
 * fair queue takes turns between. Every unit is listed, idle ones too, then the organization's own
 * bucket last when it has runs. Queued counts leave out hand-offs waiting for review capacity, as
 * `runStats` does. Over whatever organizations `db` can see; the System page passes the request's own.
 */
export async function unitRunStats(db: AnyDb): Promise<UnitRunStats[]> {
  const rows = await db.execute<{ unit_id: string | null; name: string | null; running: string; queued: string }>(
    sql`with counts as (
          select t.unit_id,
                 count(*) filter (where r.status in ('running', 'taken_over')) as running,
                 count(*) filter (where r.status = 'queued' and r.held_for_review_at is null) as queued
            from runs r
            join workspaces w on w.id = r.workspace_id
            left join teams t on t.id = w.team_id
           where r.status in ('running', 'taken_over', 'queued')
           group by t.unit_id
        )
        select u.id as unit_id, u.name, coalesce(c.running, 0)::text as running, coalesce(c.queued, 0)::text as queued
          from business_units u left join counts c on c.unit_id = u.id
        union all
        select null, null, c.running::text, c.queued::text from counts c where c.unit_id is null
        order by 2 nulls last`,
  );
  return rows.rows.map((r) => ({ unitId: r.unit_id, name: r.name, running: Number(r.running), queued: Number(r.queued) }));
}
