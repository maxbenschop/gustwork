/**
 * Hosted plan limits (docs/hosted.md section 4, HALL-52). Every function here takes a handle
 * scoped to one organization and answers for it. On a self-hosted install (no GUSTWORK_HOSTED)
 * limits are off: the checks return null, and the worker's queue only applies teams' own limits.
 *
 * - Concurrent runs: enforced by the worker's fair queue (`claimNextRun`), together with each
 *   team's own limit, which applies on self-hosted installs too.
 * - Sandbox hours: no new run starts once they are used up (the web app refuses, the worker
 *   refuses, and a stack pauses after the PR it is on, as with a blocking budget: decision 4).
 * - Seats: inviting and admitting people stops at the limit.
 * - Code search repositories: the indexer queues at most that many.
 * - Storage: measured daily and shown on the Usage page; not enforced yet.
 */
import { and, count, eq, gte, inArray, isNull, sql, sum } from "drizzle-orm";
import type { Db } from "./index";
import { checkOut, runStatement } from "./outage";
import { billingPlans, organizationPlans, runs, usageEvents, users, workspaces } from "./schema";
import { isHosted, type BasePool, basePool } from "./tenancy";

/** A handle or a transaction: the checks only read. */
type Reader = Pick<Db, "select">;

export interface PlanLimits {
  concurrentRuns: number | null;
  sandboxHours: number | null;
  storageGb: number | null;
  codeSearchRepos: number | null;
  seats: number | null;
}

export interface OrganizationPlan {
  planId: string;
  name: string;
  /** What `sandboxHours` counts: each calendar month (UTC), or the whole trial. */
  period: "month" | "trial";
  limits: PlanLimits;
}

/** An organization without an organization_plans row is on this plan. */
export const DEFAULT_PLAN = "trial";

export const LIMIT_KEYS = ["concurrentRuns", "sandboxHours", "storageGb", "codeSearchRepos", "seats"] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];

/** How each limit reads in the operator console and the audit log. */
export const LIMIT_LABELS: Record<LimitKey, string> = {
  concurrentRuns: "Concurrent runs",
  sandboxHours: "Sandbox hours",
  storageGb: "Storage (GB)",
  codeSearchRepos: "Repositories indexed for code search",
  seats: "Seats",
};

/** The scoped organization's plan, with the operator's overrides applied. */
export async function planOf(db: Reader): Promise<OrganizationPlan> {
  const [own] = await db.select().from(organizationPlans).limit(1);
  const planId = own?.planId ?? DEFAULT_PLAN;
  const [plan] = await db.select().from(billingPlans).where(eq(billingPlans.id, planId));
  const limits = Object.fromEntries(LIMIT_KEYS.map((k) => [k, own?.[k] ?? plan?.[k] ?? null])) as unknown as PlanLimits;
  return { planId, name: plan?.name ?? planId, period: plan?.sandboxHoursPeriod ?? "month", limits };
}

/** The start of the period sandbox hours count over: the month (UTC) `now` is in, or null for a trial (all time). */
export function periodStart(period: OrganizationPlan["period"], now = new Date()): Date | null {
  return period === "trial" ? null : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Sandbox seconds the scoped organization has been metered since `from` (null: ever). */
export async function sandboxSecondsSince(db: Reader, from: Date | null): Promise<number> {
  const [row] = await db
    .select({ total: sum(usageEvents.quantity) })
    .from(usageEvents)
    .where(and(eq(usageEvents.kind, "sandbox_seconds"), from ? gte(usageEvents.createdAt, from) : undefined));
  return Number(row?.total ?? 0);
}

const hours = (n: number) => `${n} sandbox hour${n === 1 ? "" : "s"}`;
const IN_PROGRESS = "Runs in progress finish the step they are on.";

/**
 * Why the scoped organization's sandbox hours allow no new run, or null. A trial ends here
 * ("upgrade to continue"); a paid plan waits for next month or a higher limit.
 */
export async function sandboxHoursProblem(db: Reader, opts: { hosted?: boolean; now?: Date } = {}): Promise<string | null> {
  if (!(opts.hosted ?? isHosted())) return null;
  const plan = await planOf(db);
  const allowance = plan.limits.sandboxHours;
  if (allowance === null) return null;
  const now = opts.now ?? new Date();
  const used = await sandboxSecondsSince(db, periodStart(plan.period, now));
  if (used < allowance * 3600) return null;
  if (plan.period === "trial") {
    return `Your trial's ${hours(allowance)} are used up. Upgrade to continue: new runs can't start. ${IN_PROGRESS}`;
  }
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const month = now.toLocaleString("en", { month: "long", timeZone: "UTC" });
  return `This organization has used the ${hours(allowance)} of its ${plan.name} plan for ${month}. New runs start again on ${next.toISOString().slice(0, 10)}, or once the plan is raised. ${IN_PROGRESS}`;
}

/** Why the scoped organization can't add `adding` more people, or null. Removed people don't take a seat. */
export async function seatProblem(db: Reader, adding = 1, opts: { hosted?: boolean } = {}): Promise<string | null> {
  if (!(opts.hosted ?? isHosted())) return null;
  const { limits, name } = await planOf(db);
  if (limits.seats === null) return null;
  const [row] = await db.select({ n: count() }).from(users).where(eq(users.status, "active"));
  const taken = row?.n ?? 0;
  if (taken + adding <= limits.seats) return null;
  return `The ${name} plan has ${limits.seats} seat${limits.seats === 1 ? "" : "s"} and ${taken} ${taken === 1 ? "is" : "are"} taken. Remove someone or upgrade to add more people.`;
}

/** How many repositories code search may index for the scoped organization; null: no limit. */
export async function codeSearchRepoLimit(db: Reader, opts: { hosted?: boolean } = {}): Promise<number | null> {
  if (!(opts.hosted ?? isHosted())) return null;
  return (await planOf(db)).limits.codeSearchRepos;
}

/** Runs executing now (a person may be driving a taken-over one): what the concurrency limit counts. */
export const EXECUTING_STATUSES = ["running", "taken_over"] as const;

/**
 * Whether the scoped organization is at its concurrency limit, so its queued runs wait for one of
 * its own to finish ("Queued: plan limit reached"). Always false on a self-hosted install.
 */
export async function atConcurrencyLimit(db: Reader, opts: { hosted?: boolean } = {}): Promise<boolean> {
  if (!(opts.hosted ?? isHosted())) return false;
  const { limits } = await planOf(db);
  if (limits.concurrentRuns === null) return false;
  const [row] = await db.select({ n: count() }).from(runs).where(inArray(runs.status, [...EXECUTING_STATUSES]));
  return (row?.n ?? 0) >= limits.concurrentRuns;
}

/**
 * Fair queueing (docs/scaling.md; hosted: docs/hosted.md section 4), for a worker woken by a run
 * job: marks the next run running for `workerId` and says which, or returns null when every queued
 * run is held by a limit. The next run is the oldest queued run of the least busy team, among teams
 * below their own limit (`teams.concurrent_runs`); with `plans` (hosted) first of the organization
 * with the fewest runs executing, among those below their plan's limit. Workspaces without a team
 * share one bucket per organization; `preferred` (the job's own run) only breaks an exact tie.
 * Runs on `base` unscoped: the function is SECURITY DEFINER and returns ids, never rows.
 */
export async function claimNextRun(
  workerId: string,
  preferred: string | null,
  base: BasePool = basePool(),
  opts: { plans?: boolean } = {},
): Promise<{ runId: string; organizationId: string } | null> {
  const claim = ["select run_id, organization_id from gustwork_claim_next_run($1, $2::uuid, $3)", [workerId, preferred, opts.plans ?? isHosted()]] as unknown as never[];
  // A claim whose answer got lost would leave the run marked running with nobody executing it.
  const { rows } = (await runStatement(() => checkOut(base), claim, { writes: true })) as { rows: { run_id: string; organization_id: string }[] };
  const row = rows[0];
  return row ? { runId: row.run_id, organizationId: row.organization_id } : null;
}

/**
 * How many queued runs start before this one, for "2 runs are ahead of this one". Null when that can't be
 * said: runs of several teams are queued, and the least busy team goes first rather than the oldest run, or
 * (hosted) other organizations share the workers. Runs that wait for review capacity are not in the queue.
 */
export async function runsAhead(db: Reader, runId: string, opts: { hosted?: boolean } = {}): Promise<number | null> {
  if (opts.hosted ?? isHosted()) return null;
  // The claim's own order (gustwork_claim_next_run), compared in Postgres: a Date here would lose its microseconds.
  const older = sql<number>`(count(*) filter (where (${runs.createdAt}, ${runs.id}) < (select q.created_at, q.id from ${runs} q where q.id = ${runId})))::int`;
  const teams = await db
    .select({ teamId: workspaces.teamId, older })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.id, runs.workspaceId))
    .where(and(eq(runs.status, "queued"), isNull(runs.heldForReviewAt)))
    .groupBy(workspaces.teamId);
  return teams.length === 1 ? teams[0]!.older : null;
}

/**
 * Queued runs a worker could start now, across every organization, up to `max`: each team's oldest,
 * as many as it has free slots, and (with `plans`, hosted) no more than its organization has. For the
 * worker's sweep, which wakes a worker for each (a run held by a limit had its job used up while it
 * waited). The function is SECURITY DEFINER and returns ids only, so any handle may call it.
 */
export async function claimableRuns(db: Pick<Db, "execute">, max = 50, opts: { plans?: boolean } = {}): Promise<string[]> {
  const res = (await db.execute(sql`select gustwork_claimable_runs as id from gustwork_claimable_runs(${max}::int, ${opts.plans ?? isHosted()})`)) as unknown as { rows: { id: string }[] };
  return res.rows.map((r) => r.id);
}
