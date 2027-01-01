/**
 * HALL-52: hosted plan limits, fair queueing and usage metering. On PGlite with the real
 * migrations, connected as gustwork_app as web and worker are on hosted.
 */
import type { PGlite } from "@electric-sql/pglite";
import type { BillingProvider, DailyUsage } from "@gustwork/core";
import { and, eq, inArray, isNull, sql, sum } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { atConcurrencyLimit, claimableRuns, claimNextRun, codeSearchRepoLimit, planOf, runsAhead, sandboxHoursProblem, seatProblem } from "../src/limits";
import * as schema from "../src/schema";
import { unitRunStats } from "../src/status";
import { scopedDb } from "../src/tenancy";
import { migratedPglite, pglitePool, pgliteSystemDb } from "../src/testing";
import { planProblem, startTrial, TRIAL_NEEDS_GITHUB } from "../src/trial";
import { BILLING_CATCH_UP_DAYS, dailyUsage, recordSandboxTime, reportDailyUsage, reportUnsentUsage, sampleUsage, usageTotals } from "../src/usage";
import type { Db } from "../src/index";

async function failsWith(p: PromiseLike<unknown>, re: RegExp) {
  const err = await Promise.resolve(p).then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, `expected a failure matching ${re}`).not.toBeNull();
  expect(`${err!.message} ${err!.cause?.message ?? ""}`).toMatch(re);
}

describe("hosted limits and metering (Postgres)", { timeout: 60_000 }, () => {
  let pg: PGlite;
  let system: Db;
  const as = (org: string | null) => scopedDb(pglitePool(pg), () => org);
  let n = 0;
  const org = async (name: string, plan?: Partial<typeof schema.organizationPlans.$inferInsert>) => {
    const [o] = await system.insert(schema.organizations).values({ name, slug: `${name.toLowerCase()}-${++n}` }).returning();
    if (plan) await system.insert(schema.organizationPlans).values({ organizationId: o!.id, planId: "team", ...plan });
    return o!.id;
  };
  const workspace = async (organizationId: string) =>
    (await system.insert(schema.workspaces).values({ organizationId, name: "app", repo: "acme/app" }).returning())[0]!.id;
  /** Runs inserted one millisecond apart, so their order is the order they were queued. */
  const team = async (organizationId: string, concurrentRuns: number | null = null) =>
    (await system.insert(schema.teams).values({ organizationId, name: `team-${++n}`, concurrentRuns }).returning())[0]!.id;
  const run = async (organizationId: string, status: schema.RunStatus = "queued", teamId: string | null = null) => {
    const workspaceId = teamId
      ? (await system.insert(schema.workspaces).values({ organizationId, name: "app", repo: "acme/app", teamId }).returning())[0]!.id
      : await workspace(organizationId);
    const [r] = await system
      .insert(schema.runs)
      .values({ organizationId, workspaceId, blueprint: "plan", model: "m", harness: "auto", status, createdAt: new Date(Date.now() + ++n) })
      .returning();
    return r!.id;
  };
  /** Plan limits apply (GUSTWORK_HOSTED=1). */
  const hosted = { plans: true };
  const status = async (id: string) => (await system.select({ s: schema.runs.status }).from(schema.runs).where(eq(schema.runs.id, id)))[0]!.s;

  beforeAll(async () => {
    pg = await migratedPglite();
    system = pgliteSystemDb(pg);
  });
  // Each test sees only its own queue.
  beforeEach(async () => {
    await system.update(schema.runs).set({ status: "cancelled" }).where(inArray(schema.runs.status, ["queued", "running", "taken_over"]));
  });

  describe("fair queueing", () => {
    it("with one organization at its concurrency limit, the other's runs start without waiting", async () => {
      const acme = await org("Acme", { concurrentRuns: 2 });
      const globex = await org("Globex", { concurrentRuns: 2 });
      await run(acme, "running");
      await run(acme, "running");
      // Acme's burst was queued first; Globex's run arrives behind all of it.
      const burst = [await run(acme), await run(acme), await run(acme)];
      const theirs = await run(globex);

      // Whichever job wakes the worker (here: one of Acme's), Globex's run is the one that starts.
      expect(await claimNextRun("w1", burst[0]!, pglitePool(pg), hosted)).toEqual({ runId: theirs, organizationId: globex });
      expect(await status(theirs)).toBe("running");
      const [row] = await system.select().from(schema.runs).where(eq(schema.runs.id, theirs));
      expect(row).toMatchObject({ workerId: "w1" });
      expect(row!.startedAt).not.toBeNull();
      // Acme's runs wait for its own: nothing else may start, and the UI says why.
      expect(await claimNextRun("w2", burst[1]!, pglitePool(pg), hosted)).toBeNull();
      expect(await atConcurrencyLimit(as(acme), { hosted: true })).toBe(true);
      expect(await atConcurrencyLimit(as(globex), { hosted: true })).toBe(false);
      expect(await atConcurrencyLimit(as(acme), { hosted: false })).toBe(false);
      for (const id of burst) expect(await status(id)).toBe("queued");

      // One of Acme's finishes: its oldest queued run is next.
      await system.update(schema.runs).set({ status: "succeeded" }).where(and(eq(schema.runs.organizationId, acme), eq(schema.runs.status, "running")));
      expect(await claimNextRun("w2", null, pglitePool(pg), hosted)).toEqual({ runId: burst[0], organizationId: acme });
    });

    it("takes from the organization with the fewest runs executing, oldest run first", async () => {
      const busy = await org("Busy", { concurrentRuns: 5 });
      const idle = await org("Idle", { concurrentRuns: 5 });
      await run(busy, "running");
      const older = await run(busy);
      const newer = await run(idle);
      expect((await claimNextRun("w", older, pglitePool(pg), hosted))?.runId).toBe(newer);
      // Now both have one executing: the oldest queued run goes next.
      const later = await run(idle);
      expect((await claimNextRun("w", later, pglitePool(pg), hosted))?.runId).toBe(older);
    });

    it("an organization's own runs start oldest first, and a taken-over run counts as executing", async () => {
      const acme = await org("Acme", { concurrentRuns: 1 });
      await run(acme, "taken_over");
      const queued = await run(acme);
      expect(await claimNextRun("w", queued, pglitePool(pg), hosted)).toBeNull();

      const a = await org("A", { concurrentRuns: 3 });
      const first = await run(a);
      const second = await run(a);
      expect((await claimNextRun("w", second, pglitePool(pg), hosted))?.runId).toBe(first);
      expect((await claimNextRun("w", null, pglitePool(pg), hosted))?.runId).toBe(second);
    });

    it("an organization without a plan row is on the trial plan's limit; null means no limit", async () => {
      const trial = await org("Trial");
      expect((await planOf(as(trial))).limits.concurrentRuns).toBe(2);
      await run(trial, "running");
      await run(trial, "running");
      const held = await run(trial);
      expect(await claimNextRun("w", held, pglitePool(pg), hosted)).toBeNull();

      const unlimited = await org("Big");
      await system.insert(schema.billingPlans).values({ id: "enterprise", name: "Enterprise" }).onConflictDoNothing();
      await system.insert(schema.organizationPlans).values({ organizationId: unlimited, planId: "enterprise" });
      for (let i = 0; i < 3; i++) await run(unlimited, "running");
      const go = await run(unlimited);
      expect((await claimNextRun("w", held, pglitePool(pg), hosted))?.runId).toBe(go);
    });

    it("lists the runs a worker could start now, so held runs get a fresh job once a slot frees", async () => {
      const acme = await org("Acme", { concurrentRuns: 2 });
      const globex = await org("Globex", { concurrentRuns: 2 });
      await run(acme, "running");
      const a1 = await run(acme);
      await run(acme);
      const g1 = await run(globex);
      const g2 = await run(globex);
      await run(globex);
      expect(new Set(await claimableRuns(system, 50, hosted))).toEqual(new Set([a1, g1, g2]));
      expect(await claimableRuns(system, 1, hosted)).toEqual([g1]);
    });
  });

  describe("fair queueing between teams (HALL-77)", () => {
    const selfHosted = { plans: false };

    it("a team at its own limit waits while other teams' runs start, also without plans", async () => {
      const acme = await org("Acme");
      const payments = await team(acme, 1);
      const search = await team(acme);
      await run(acme, "running", payments);
      const held = await run(acme, "queued", payments);
      const theirs = await run(acme, "queued", search);
      expect(await claimNextRun("w", held, pglitePool(pg), selfHosted)).toEqual({ runId: theirs, organizationId: acme });
      expect(await claimNextRun("w", held, pglitePool(pg), selfHosted)).toBeNull();
      expect(await claimableRuns(system, 50, selfHosted)).toEqual([]);
      // Payments' running run finishes: its held run is next.
      await system.update(schema.runs).set({ status: "succeeded" }).where(and(eq(schema.runs.organizationId, acme), eq(schema.runs.status, "running"), isNull(schema.runs.workerId)));
      expect(await claimableRuns(system, 50, selfHosted)).toEqual([held]);
      expect((await claimNextRun("w", null, pglitePool(pg), selfHosted))?.runId).toBe(held);
    });

    it("takes from the least busy team, so one team's burst doesn't starve the others", async () => {
      const acme = await org("Acme");
      const busy = await team(acme);
      const quiet = await team(acme);
      for (let i = 0; i < 3; i++) await run(acme, "running", busy);
      const burst = [await run(acme, "queued", busy), await run(acme, "queued", busy)];
      const late = await run(acme, "queued", quiet);
      expect((await claimNextRun("w", burst[0]!, pglitePool(pg), selfHosted))?.runId).toBe(late);
      expect((await claimNextRun("w", null, pglitePool(pg), selfHosted))?.runId).toBe(burst[0]);
    });

    it("workspaces without a team share one bucket, and without plans the organization's plan limit doesn't apply", async () => {
      const trial = await org("Trial"); // trial plan: 2 concurrent runs when plans apply
      await run(trial, "running");
      await run(trial, "running");
      const third = await run(trial);
      expect(await claimNextRun("w", third, pglitePool(pg), hosted)).toBeNull();
      expect((await claimNextRun("w", third, pglitePool(pg), selfHosted))?.runId).toBe(third);
    });

    it("a team held by its limit doesn't hide other teams' runs from the organization's free slots", async () => {
      const acme = await org("Acme", { concurrentRuns: 2 });
      const capped = await team(acme, 1);
      const other = await team(acme);
      for (let i = 0; i < 5; i++) await run(acme, "queued", capped);
      const theirs = await run(acme, "queued", other);
      const woken = await claimableRuns(system, 50, hosted);
      expect(woken).toHaveLength(2);
      expect(woken).toContain(theirs);
    });

    it("holds a business unit's teams together to the organization's Runs at once per unit (gustwork#190)", async () => {
      const acme = await org("Acme");
      const [unit] = await system.insert(schema.businessUnits).values({ organizationId: acme, name: `Payments-${++n}` }).returning();
      const inUnit = async () => (await system.insert(schema.teams).values({ organizationId: acme, name: `team-${++n}`, unitId: unit!.id }).returning())[0]!.id;
      const checkout = await inUnit();
      const ledger = await inUnit();
      const outside = await team(acme);
      await system.update(schema.organizations).set({ policy: { unitRunLimits: { [unit!.id]: 2 } } }).where(eq(schema.organizations.id, acme));
      await run(acme, "running", checkout);
      const a = await run(acme, "queued", ledger);
      const b = await run(acme, "queued", checkout);
      const theirs = await run(acme, "queued", outside);
      // One free slot in the unit: the sweep wakes one of its runs and the team outside it.
      const woken = await claimableRuns(system, 50, selfHosted);
      expect(woken).toHaveLength(2);
      expect(woken).toEqual(expect.arrayContaining([a, theirs]));
      // The organization's own bucket has nothing executing and the unit has one, so the team outside goes first (gustwork#216).
      expect((await claimNextRun("w", a, pglitePool(pg), selfHosted))?.runId).toBe(theirs);
      expect((await claimNextRun("w", b, pglitePool(pg), selfHosted))?.runId).toBe(a);
      // The unit is at its cap: its queued run waits.
      expect(await claimNextRun("w", b, pglitePool(pg), selfHosted)).toBeNull();
      expect(await claimableRuns(system, 50, selfHosted)).toEqual([]);
      // Without the cap it may start.
      await system.update(schema.organizations).set({ policy: {} }).where(eq(schema.organizations.id, acme));
      expect(await claimableRuns(system, 50, selfHosted)).toEqual([b]);
    });
  });

  describe("a run's place in the queue (gustwork#24)", () => {
    it("counts the older queued runs, not the ones executing or waiting for review capacity", async () => {
      const acme = await org("Acme");
      const db = as(acme);
      await run(acme, "running");
      await run(acme, "taken_over");
      const first = await run(acme);
      const held = await run(acme);
      await system.update(schema.runs).set({ heldForReviewAt: new Date() }).where(eq(schema.runs.id, held));
      const second = await run(acme);
      const third = await run(acme);
      expect(await Promise.all([first, second, third].map((id) => runsAhead(db, id, { hosted: false })))).toEqual([0, 1, 2]);

      // The place it gives is the order the queue keeps.
      expect((await claimNextRun("w", third, pglitePool(pg), { plans: false }))?.runId).toBe(first);
      expect(await runsAhead(db, third, { hosted: false })).toBe(1);
    });

    it("counts nothing of another organization", async () => {
      const [acme, globex] = [await org("Acme"), await org("Globex")];
      await run(globex);
      expect(await runsAhead(as(acme), await run(acme), { hosted: false })).toBe(0);
    });

    it("isn't told while several teams wait, as the least busy goes first, nor on hosted", async () => {
      const acme = await org("Acme");
      const [a, b] = [await team(acme), await team(acme)];
      await run(acme, "queued", a);
      const mine = await run(acme, "queued", a);
      expect(await runsAhead(as(acme), mine, { hosted: false })).toBe(1);
      expect(await runsAhead(as(acme), mine, { hosted: true })).toBeNull();
      await run(acme, "queued", b);
      expect(await runsAhead(as(acme), mine, { hosted: false })).toBeNull();
    });
  });

  describe("fair queueing between business units (gustwork#216)", () => {
    const selfHosted = { plans: false };
    const unit = async (organizationId: string, name: string) => (await system.insert(schema.businessUnits).values({ organizationId, name: `${name}-${++n}` }).returning())[0]!.id;
    const teamIn = async (organizationId: string, unitId: string, concurrentRuns: number | null = null) =>
      (await system.insert(schema.teams).values({ organizationId, name: `team-${++n}`, unitId, concurrentRuns }).returning())[0]!.id;
    /** Claims until nothing is left (or `max`), saying which bucket each started run came from. */
    const drain = async (bucketOf: Map<string, string>, max = 100) => {
      const order: string[] = [];
      for (let i = 0; i < max; i++) {
        const got = await claimNextRun("w", null, pglitePool(pg), selfHosted);
        if (!got) break;
        order.push(bucketOf.get(got.runId)!);
      }
      return order;
    };
    const count = (xs: string[], x: string) => xs.filter((y) => y === x).length;

    it("a unit with ten busy teams and a unit with one start runs at the same rate", async () => {
      const acme = await org("Acme");
      const a = await unit(acme, "A");
      const b = await unit(acme, "B");
      const bucket = new Map<string, string>();
      // Unit A: ten teams, each with a burst queued first. Unit B: one team, queued behind all of it.
      for (let t = 0; t < 10; t++) {
        const team = await teamIn(acme, a);
        for (let i = 0; i < 3; i++) bucket.set(await run(acme, "queued", team), "A");
      }
      const solo = await teamIn(acme, b);
      for (let i = 0; i < 30; i++) bucket.set(await run(acme, "queued", solo), "B");

      const first = await drain(bucket, 20);
      expect(count(first, "A")).toBe(10);
      expect(count(first, "B")).toBe(10);
      // Turn by turn, never more than one ahead.
      for (let i = 1; i <= first.length; i++) expect(Math.abs(count(first.slice(0, i), "A") - count(first.slice(0, i), "B"))).toBeLessThanOrEqual(1);
      // The sweep agrees: of the next ten it would wake, half are each unit's.
      const woken = await claimableRuns(system, 10, selfHosted);
      expect(woken.filter((id) => bucket.get(id) === "A")).toHaveLength(5);
      expect(woken.filter((id) => bucket.get(id) === "B")).toHaveLength(5);
    });

    it("teams outside a unit, and workspaces without a team, share the organization's own bucket", async () => {
      const acme = await org("Acme");
      const a = await unit(acme, "A");
      const bucket = new Map<string, string>();
      const t1 = await team(acme);
      const t2 = await team(acme);
      for (let i = 0; i < 4; i++) {
        bucket.set(await run(acme, "queued", t1), "org");
        bucket.set(await run(acme, "queued", t2), "org");
        bucket.set(await run(acme, "queued"), "org");
      }
      const inA = await teamIn(acme, a);
      for (let i = 0; i < 12; i++) bucket.set(await run(acme, "queued", inA), "A");
      const first = await drain(bucket, 12);
      expect(count(first, "A")).toBe(6);
      expect(count(first, "org")).toBe(6);
    });

    it("a unit's weight gives it that many times the share", async () => {
      const acme = await org("Acme");
      const payments = await unit(acme, "Payments");
      const risk = await unit(acme, "Risk");
      await system.update(schema.organizations).set({ policy: { unitWeights: { [payments]: 2 } } }).where(eq(schema.organizations.id, acme));
      const bucket = new Map<string, string>();
      const p = await teamIn(acme, payments);
      const r = await teamIn(acme, risk);
      for (let i = 0; i < 20; i++) {
        bucket.set(await run(acme, "queued", r), "Risk");
        bucket.set(await run(acme, "queued", p), "Payments");
      }
      const first = await drain(bucket, 15);
      expect(count(first, "Payments")).toBe(10);
      expect(count(first, "Risk")).toBe(5);
    });

    it("a weight the Policies form would refuse counts as 1, as System shows it", async () => {
      const acme = await org("Acme");
      const big = await unit(acme, "Big");
      const half = await unit(acme, "Half");
      const plain = await unit(acme, "Plain");
      await system.update(schema.organizations).set({ policy: { unitWeights: { [big]: 500, [half]: 1.5 } } }).where(eq(schema.organizations.id, acme));
      const bucket = new Map<string, string>();
      const tb = await teamIn(acme, big);
      const th = await teamIn(acme, half);
      const tp = await teamIn(acme, plain);
      for (let i = 0; i < 10; i++) {
        bucket.set(await run(acme, "queued", tb), "Big");
        bucket.set(await run(acme, "queued", th), "Half");
        bucket.set(await run(acme, "queued", tp), "Plain");
      }
      const first = await drain(bucket, 9);
      expect([count(first, "Big"), count(first, "Half"), count(first, "Plain")]).toEqual([3, 3, 3]);
    });

    it("across organizations, one without units is ranked by its team's busy count, not ahead of every unit", async () => {
      // Self-hosted, two organizations on one worker pool. Plain has no units and a team with 3 executing;
      // Units has a unit with 1 executing. Units' run goes first, though Plain's was queued earlier.
      const plain = await org("Plain");
      const busy = await team(plain);
      for (let i = 0; i < 3; i++) await run(plain, "running", busy);
      const theirs = await run(plain, "queued", busy);
      const units = await org("Units");
      const inU = await teamIn(units, await unit(units, "U"));
      await run(units, "running", inU);
      const ours = await run(units, "queued", inU);
      expect(await claimableRuns(system, 10, selfHosted)).toEqual([ours, theirs]);
      expect((await claimNextRun("w", null, pglitePool(pg), selfHosted))?.runId).toBe(ours);
    });

    it("a unit's teams together never run more than the unit's cap, whatever their own limits", async () => {
      const acme = await org("Acme");
      const a = await unit(acme, "A");
      await system.update(schema.organizations).set({ policy: { unitRunLimits: { [a]: 3 } } }).where(eq(schema.organizations.id, acme));
      const bucket = new Map<string, string>();
      for (let t = 0; t < 4; t++) {
        const team = await teamIn(acme, a, t === 0 ? null : 5);
        for (let i = 0; i < 4; i++) bucket.set(await run(acme, "queued", team), "A");
      }
      expect(await claimableRuns(system, 50, selfHosted)).toHaveLength(3);
      expect(await drain(bucket)).toEqual(["A", "A", "A"]);
      const [row] = await system.select({ n: sql<number>`count(*)::int` }).from(schema.runs).where(and(eq(schema.runs.organizationId, acme), eq(schema.runs.status, "running")));
      expect(row!.n).toBe(3);
    });

    it("counts each unit's running and queued runs for the System page, idle units and the organization's own bucket included", async () => {
      const acme = await org("Acme");
      const a = await unit(acme, "Alpha");
      await unit(acme, "Beta");
      const inA = await teamIn(acme, a);
      await run(acme, "running", inA);
      await run(acme, "taken_over", inA);
      await run(acme, "queued", inA);
      await run(acme, "queued");
      const held = await run(acme, "queued", inA);
      await system.update(schema.runs).set({ heldForReviewAt: new Date() }).where(eq(schema.runs.id, held));
      const other = await org("Other");
      await run(other, "queued", await teamIn(other, await unit(other, "Gamma")));
      const stats = await unitRunStats(as(acme));
      expect(stats.map((s) => [s.name?.split("-")[0] ?? null, s.running, s.queued])).toEqual([
        ["Alpha", 2, 1],
        ["Beta", 0, 0],
        [null, 0, 1],
      ]);
    });

    it("an organization without business units queues exactly as before: least busy team, then oldest", async () => {
      const acme = await org("Acme");
      const busy = await team(acme);
      const quiet = await team(acme);
      for (let i = 0; i < 3; i++) await run(acme, "running", busy);
      const burst = [await run(acme, "queued", busy), await run(acme, "queued", busy)];
      const lone = await run(acme, "queued");
      const late = await run(acme, "queued", quiet);
      // Teamless and quiet both have 0 executing: oldest first, then the busy team's runs oldest first.
      expect(await claimableRuns(system, 50, selfHosted)).toEqual([lone, late, burst[0], burst[1]]);
      expect((await claimNextRun("w", null, pglitePool(pg), selfHosted))?.runId).toBe(lone);
      expect((await claimNextRun("w", null, pglitePool(pg), selfHosted))?.runId).toBe(late);
      expect((await claimNextRun("w", null, pglitePool(pg), selfHosted))?.runId).toBe(burst[0]);
    });
  });

  describe("metering", () => {
    it("usage totals for a month equal the sum of the sandbox time of that organization's runs", async () => {
      const acme = await org("Acme");
      const globex = await org("Globex");
      const runsOf = { [acme]: [await run(acme), await run(acme)], [globex]: [await run(globex)] };
      // Attempts as the worker records them: a resumed run adds a second attempt.
      await recordSandboxTime(as(acme), runsOf[acme]![0]!, 61_234.4, { meter: true });
      await recordSandboxTime(as(acme), runsOf[acme]![0]!, 1_000, { meter: true });
      await recordSandboxTime(as(acme), runsOf[acme]![1]!, 3_600_001, { meter: true });
      await recordSandboxTime(as(globex), runsOf[globex]![0]!, 5_000, { meter: true });

      const now = new Date();
      const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      for (const o of [acme, globex]) {
        const [{ ms } = { ms: "0" }] = await system.select({ ms: sum(schema.runs.sandboxMs) }).from(schema.runs).where(eq(schema.runs.organizationId, o));
        expect((await usageTotals(as(o), from, to)).sandboxSeconds).toBe(Number(ms) / 1000);
      }
      expect((await usageTotals(as(acme), from, to)).sandboxSeconds).toBe(3_662.235);
      // Last month has none of it.
      expect((await usageTotals(as(acme), new Date(from.getTime() - 31 * 86_400_000), from)).sandboxSeconds).toBe(0);
    });

    it("is off on a self-hosted install: the run keeps its time, nothing is metered", async () => {
      const acme = await org("Acme");
      const id = await run(acme);
      await recordSandboxTime(as(acme), id, 2_000, { meter: false });
      expect((await system.select().from(schema.runs).where(eq(schema.runs.id, id)))[0]!.sandboxMs).toBe(2_000);
      expect(await system.select().from(schema.usageEvents).where(eq(schema.usageEvents.organizationId, acme))).toEqual([]);
    });

    it("usage events are append-only, and plans are read-only for the app", async () => {
      const acme = await org("Acme", { concurrentRuns: 1 });
      await recordSandboxTime(as(acme), await run(acme), 1_000, { meter: true });
      await failsWith(as(acme).update(schema.usageEvents).set({ quantity: "0" }), /permission denied|append-only/);
      await failsWith(as(acme).delete(schema.usageEvents), /permission denied|append-only/);
      await failsWith(system.update(schema.usageEvents).set({ quantity: "0" }).where(eq(schema.usageEvents.organizationId, acme)), /append-only/);
      await failsWith(as(acme).update(schema.organizationPlans).set({ concurrentRuns: 100 }), /permission denied/);
      await failsWith(as(acme).insert(schema.billingPlans).values({ id: "free-for-me", name: "x" }), /permission denied/);
      await failsWith(as(acme).insert(schema.billingReports).values({ day: "2026-01-01", totals: {}, provider: "x" }), /permission denied/);
      // Deleting the organization takes its usage with it.
      await system.delete(schema.organizations).where(eq(schema.organizations.id, acme));
      expect(await system.select().from(schema.usageEvents).where(eq(schema.usageEvents.organizationId, acme))).toEqual([]);
    });

    it("samples storage and seats once a day, and sends each organization's day to the billing provider once", async () => {
      const acme = await org("Acme");
      await system.insert(schema.users).values([
        { organizationId: acme, name: "a", email: "a@acme.com" },
        { organizationId: acme, name: "b", email: "b@acme.com" },
        { organizationId: acme, name: "c", email: "c@acme.com", status: "removed" },
      ]);
      const on = new Date();
      await sampleUsage(as(acme), on, { snapshotBytes: 1_000 });
      await sampleUsage(as(acme), on, { snapshotBytes: 9_999 }); // the day's sample is kept
      await recordSandboxTime(as(acme), await run(acme), 90_000, { meter: true });

      const mine = (await dailyUsage(system, on)).find((u) => u.organizationId === acme);
      expect(mine).toEqual({ organizationId: acme, day: on.toISOString().slice(0, 10), sandboxSeconds: 90, storageBytes: 1_000, seats: 2 });

      const sent: DailyUsage[] = [];
      let fail = true;
      const provider: BillingProvider = {
        name: "test",
        reportDailyUsage: async (u) => {
          if (u.organizationId === acme && fail) throw new Error("provider down");
          sent.push(u);
        },
      };
      const logs: string[] = [];
      const first = await reportDailyUsage(system, provider, on, (m) => logs.push(m));
      expect(first.failed).toBe(1);
      expect(sent.find((u) => u.organizationId === acme)).toBeUndefined();
      expect(logs.join("\n")).toMatch(/provider down/);
      fail = false;
      await reportDailyUsage(system, provider, on);
      await reportDailyUsage(system, provider, on);
      expect(sent.filter((u) => u.organizationId === acme)).toEqual([mine]);
    });

    it("the daily job sends a day whose report failed, or whose job never ran, on a later day's run", async () => {
      const acme = await org("Acme");
      const D = 86_400_000;
      const midnight = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`).getTime();
      // Sandbox time three and two days ago (noon UTC).
      const threeAgo = new Date(midnight - 3 * D + D / 2);
      const twoAgo = new Date(midnight - 2 * D + D / 2);
      await system.insert(schema.usageEvents).values([
        { organizationId: acme, kind: "sandbox_seconds", quantity: "60", createdAt: threeAgo },
        { organizationId: acme, kind: "sandbox_seconds", quantity: "30", createdAt: twoAgo },
      ]);
      const sent: DailyUsage[] = [];
      let down = true;
      const provider: BillingProvider = {
        name: "test",
        reportDailyUsage: async (u) => {
          if (u.organizationId === acme && down) throw new Error("provider down");
          sent.push(u);
        },
      };
      const mine = () => sent.filter((u) => u.organizationId === acme).map((u) => [u.day, u.sandboxSeconds]);
      // The job two days ago (reporting three days ago) fails; the one a day ago never runs.
      const failed = await reportUnsentUsage(system, provider, new Date(midnight - 2 * D + 600_000), { log: () => {} });
      expect(failed.failed).toBeGreaterThanOrEqual(1);
      expect(mine()).toEqual([]);
      // Today's job sends both days, oldest first, and a second run sends nothing again.
      down = false;
      await reportUnsentUsage(system, provider, new Date(midnight + 600_000));
      await reportUnsentUsage(system, provider, new Date(midnight + 600_000));
      expect(mine()).toEqual([
        [threeAgo.toISOString().slice(0, 10), 60],
        [twoAgo.toISOString().slice(0, 10), 30],
      ]);
      // A day older than the window is left alone.
      const old = new Date(midnight - (BILLING_CATCH_UP_DAYS + 1) * D + D / 2);
      await system.insert(schema.usageEvents).values({ organizationId: acme, kind: "sandbox_seconds", quantity: "5", createdAt: old });
      await reportUnsentUsage(system, provider, new Date(midnight + 600_000));
      expect(mine()).toHaveLength(2);
    });
  });

  describe("plan checks", () => {
    it("a trial ends when its sandbox hours are used up; a running step is the worker's to finish", async () => {
      const acme = await org("Acme");
      expect(await planProblem(as(acme), true)).toBe(TRIAL_NEEDS_GITHUB);
      await startTrial(as(acme), { id: 9_001, login: "acme-owner" }, null);
      expect(await planProblem(as(acme), true)).toBeNull();
      // 20 hours, the trial's allowance, over two months: a trial counts all of it.
      await system.insert(schema.usageEvents).values([
        { organizationId: acme, kind: "sandbox_seconds", quantity: "36000", createdAt: new Date(Date.now() - 40 * 86_400_000) },
        { organizationId: acme, kind: "sandbox_seconds", quantity: "35999" },
      ]);
      expect(await planProblem(as(acme), true)).toBeNull();
      await recordSandboxTime(as(acme), await run(acme), 1_000, { meter: true });
      expect(await planProblem(as(acme), true)).toMatch(/trial's 20 sandbox hours are used up\. Upgrade to continue/);
      expect(await planProblem(as(acme), false)).toBeNull();
    });

    it("a paid plan needs no trial, and its hours renew each month", async () => {
      const acme = await org("Acme", { sandboxHours: 1 });
      expect(await planProblem(as(acme), true)).toBeNull();
      await system.insert(schema.usageEvents).values({ organizationId: acme, kind: "sandbox_seconds", quantity: "7200", createdAt: new Date(Date.now() - 40 * 86_400_000) });
      expect(await sandboxHoursProblem(as(acme), { hosted: true })).toBeNull();
      await system.insert(schema.usageEvents).values({ organizationId: acme, kind: "sandbox_seconds", quantity: "3600" });
      expect(await sandboxHoursProblem(as(acme), { hosted: true })).toMatch(/used the 1 sandbox hour of its Team plan for .*New runs start again on \d{4}-\d{2}-01/);
    });

    it("seats and code search repositories follow the plan, with the operator's overrides", async () => {
      const acme = await org("Acme", { seats: 2, codeSearchRepos: 7 });
      await system.insert(schema.users).values({ organizationId: acme, name: "a", email: "a@acme.com" });
      expect(await seatProblem(as(acme), 1, { hosted: true })).toBeNull();
      expect(await seatProblem(as(acme), 2, { hosted: true })).toMatch(/has 2 seats and 1 is taken/);
      expect(await seatProblem(as(acme), 2, { hosted: false })).toBeNull();
      expect(await codeSearchRepoLimit(as(acme), { hosted: true })).toBe(7);
      expect(await codeSearchRepoLimit(as(acme), { hosted: false })).toBeNull();
      // The plan's own value where nothing is overridden: Team has no seat limit.
      const globex = await org("Globex");
      await system.insert(schema.organizationPlans).values({ organizationId: globex, planId: "team" });
      expect((await planOf(as(globex))).limits).toEqual({ concurrentRuns: 10, sandboxHours: 500, storageGb: 50, codeSearchRepos: 50, seats: null });
    });
  });

  it("a scoped handle sees only its own plan and usage", async () => {
    const acme = await org("Acme", { concurrentRuns: 9 });
    const globex = await org("Globex");
    await recordSandboxTime(as(acme), await run(acme), 5_000, { meter: true });
    expect((await planOf(as(globex))).limits.concurrentRuns).toBe(2);
    const seen = await as(globex).select().from(schema.usageEvents);
    expect(seen.every((e) => e.organizationId === globex)).toBe(true);
    expect(await as(globex).execute(sql`select 1 from organization_plans where organization_id = ${acme}`)).toMatchObject({ rows: [] });
  });
});
