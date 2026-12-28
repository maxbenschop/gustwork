/**
 * Hosted usage metering (docs/hosted.md section 4, HALL-52). `usage_events` is the record of what
 * is billed, and the customer's Usage page reads the same rows. Metering is off on a self-hosted
 * install: run sandbox time is still kept on the run (for cost), but no usage event is written.
 */
import type { BillingProvider, DailyUsage } from "@gustwork/core";
import { and, count, eq, gte, lt, sql, sum } from "drizzle-orm";
import type { Db } from "./index";
import { billingReports, codeFiles, docPages, runs, usageEvents, users, type UsageKind } from "./schema";
import { isHosted } from "./tenancy";

/**
 * Adds one run attempt's sandbox time to the run and, on hosted, meters it, in one transaction so
 * the bill and the run never disagree. Scoped handle: the event belongs to the run's organization.
 * The whole attempt counts on the day it ends (now): splitting it at midnight would back-date part
 * of it into a day the billing provider may already have, where it would go unbilled.
 */
export async function recordSandboxTime(db: Db, runId: string, ms: number, opts: { meter?: boolean } = {}): Promise<void> {
  const whole = Math.round(ms);
  if (!(whole > 0)) return;
  await db.transaction(async (tx) => {
    const [run] = await tx
      .update(runs)
      .set({ sandboxMs: sql`${runs.sandboxMs} + ${whole}` })
      .where(eq(runs.id, runId))
      .returning({ organizationId: runs.organizationId });
    if (!run || !(opts.meter ?? isHosted())) return;
    await tx.insert(usageEvents).values({ organizationId: run.organizationId, kind: "sandbox_seconds", quantity: (whole / 1000).toFixed(3), runId });
  });
}

export interface UsageTotals {
  sandboxSeconds: number;
  /** The latest daily sample in the range; null when none was taken. */
  storageBytes: number | null;
  seats: number | null;
}

/** The scoped organization's metered usage from `from` (inclusive) to `to` (exclusive). */
export async function usageTotals(db: Db, from: Date, to: Date): Promise<UsageTotals> {
  const inRange = and(gte(usageEvents.createdAt, from), lt(usageEvents.createdAt, to));
  const [sandbox] = await db.select({ total: sum(usageEvents.quantity) }).from(usageEvents).where(and(eq(usageEvents.kind, "sandbox_seconds"), inRange));
  const latest = async (kind: UsageKind) => {
    const [row] = await db
      .select({ q: usageEvents.quantity })
      .from(usageEvents)
      .where(and(eq(usageEvents.kind, kind), gte(usageEvents.sampledOn, day(from)), lt(usageEvents.sampledOn, day(to))))
      .orderBy(sql`${usageEvents.sampledOn} desc`)
      .limit(1);
    return row ? Number(row.q) : null;
  };
  return { sandboxSeconds: Number(sandbox?.total ?? 0), storageBytes: await latest("storage_bytes"), seats: await latest("seats") };
}

/** YYYY-MM-DD in UTC. */
export const day = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Bytes the scoped organization stores that count towards its plan: code and docs indexes, plus
 * `snapshotBytes` the worker measured on its sandbox hosts.
 */
export async function storageBytes(db: Db, snapshotBytes = 0): Promise<number> {
  const [code] = await db.select({ n: sql<string>`coalesce(sum(octet_length(${codeFiles.content})), 0)` }).from(codeFiles);
  const [docs] = await db.select({ n: sql<string>`coalesce(sum(octet_length(${docPages.content})), 0)` }).from(docPages);
  return Number(code?.n ?? 0) + Number(docs?.n ?? 0) + snapshotBytes;
}

/** Takes the scoped organization's daily samples of storage and seats for `on`; a second call that day changes nothing. */
export async function sampleUsage(db: Db, on: Date, opts: { snapshotBytes?: number } = {}): Promise<void> {
  const [seats] = await db.select({ n: count() }).from(users).where(eq(users.status, "active"));
  const sampledOn = day(on);
  const bytes = await storageBytes(db, opts.snapshotBytes);
  await db
    .insert(usageEvents)
    .values([
      { kind: "seats", quantity: String(seats?.n ?? 0), sampledOn },
      { kind: "storage_bytes", quantity: String(bytes), sampledOn },
    ])
    .onConflictDoNothing();
}

/**
 * Every organization's usage on `on` (a UTC day), for the billing provider. System handle: it reads
 * across organizations.
 */
export async function dailyUsage(system: Db, on: Date): Promise<DailyUsage[]> {
  const start = new Date(`${day(on)}T00:00:00Z`);
  const end = new Date(start.getTime() + 86_400_000);
  const rows = (await system.execute(sql`
    select organization_id,
           coalesce(sum(quantity) filter (where kind = 'sandbox_seconds' and created_at >= ${start.toISOString()}::timestamptz and created_at < ${end.toISOString()}::timestamptz), 0) as sandbox,
           max(quantity) filter (where kind = 'storage_bytes' and sampled_on = ${day(start)}::date) as storage,
           max(quantity) filter (where kind = 'seats' and sampled_on = ${day(start)}::date) as seats
      from usage_events
     where (created_at >= ${start.toISOString()}::timestamptz and created_at < ${end.toISOString()}::timestamptz) or sampled_on = ${day(start)}::date
     group by organization_id
     order by organization_id`)) as unknown as { rows: { organization_id: string; sandbox: string; storage: string | null; seats: string | null }[] };
  return rows.rows.map((r) => ({
    organizationId: r.organization_id,
    day: day(start),
    sandboxSeconds: Number(r.sandbox),
    storageBytes: r.storage === null ? null : Number(r.storage),
    seats: r.seats === null ? null : Number(r.seats),
  }));
}

/**
 * Sends each organization's usage on `on` to the billing provider, once: a day already in
 * billing_reports is skipped, so the daily job can run on every worker and again after a failure.
 * One organization's failure doesn't stop the others. System handle.
 */
export async function reportDailyUsage(system: Db, provider: BillingProvider, on: Date, log: (msg: string) => void = console.warn): Promise<{ sent: number; failed: number }> {
  const usage = await dailyUsage(system, on);
  const done = new Set(
    (await system.select({ org: billingReports.organizationId }).from(billingReports).where(eq(billingReports.day, day(on)))).map((r) => r.org),
  );
  let sent = 0;
  let failed = 0;
  for (const u of usage) {
    if (done.has(u.organizationId)) continue;
    try {
      // Claim the day first, so two workers don't both send it; give it back if sending fails.
      const [claimed] = await system
        .insert(billingReports)
        .values({ organizationId: u.organizationId, day: u.day, totals: { sandboxSeconds: u.sandboxSeconds, storageBytes: u.storageBytes ?? 0, seats: u.seats ?? 0 }, provider: provider.name })
        .onConflictDoNothing()
        .returning({ org: billingReports.organizationId });
      if (!claimed) continue;
      try {
        await provider.reportDailyUsage(u, { idempotencyKey: `${u.organizationId}:${u.day}` });
        sent++;
      } catch (err) {
        await system.delete(billingReports).where(and(eq(billingReports.organizationId, u.organizationId), eq(billingReports.day, u.day)));
        throw err;
      }
    } catch (err) {
      failed++;
      log(`[billing] could not report ${u.day} for organization ${u.organizationId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { sent, failed };
}

/** How many days back the daily job looks for usage that was never sent. */
export const BILLING_CATCH_UP_DAYS = 7;

/**
 * Sends every organization's usage for each day of the last `days` days before `now` (yesterday
 * back to `days` ago, oldest first) that isn't in billing_reports yet. A day whose report failed,
 * or whose job never ran (a deploy, an outage), goes out on a later day's run. System handle.
 */
export async function reportUnsentUsage(
  system: Db,
  provider: BillingProvider,
  now: Date,
  opts: { days?: number; log?: (msg: string) => void } = {},
): Promise<{ sent: number; failed: number }> {
  const days = opts.days ?? BILLING_CATCH_UP_DAYS;
  const today = new Date(`${day(now)}T00:00:00Z`).getTime();
  let sent = 0;
  let failed = 0;
  for (let back = days; back >= 1; back--) {
    const r = await reportDailyUsage(system, provider, new Date(today - back * 86_400_000), opts.log);
    sent += r.sent;
    failed += r.failed;
  }
  return { sent, failed };
}
