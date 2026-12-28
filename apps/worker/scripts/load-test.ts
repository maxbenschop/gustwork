/**
 * Load test for Gustwork's control plane (HALL-77, docs/scaling.md).
 *
 *   DATABASE_URL=postgres://…/gustwork_loadtest pnpm --filter @gustwork/worker load-test
 *
 * What is real: the database and its migrations, the pg-boss run queue, fair queueing between teams
 * (`claimNextRun`, `claimableRuns`), the durable-run heartbeats, the reaper that resumes runs whose
 * worker died, shutdown hand-off, the `run_events` and `model_calls` writes a run makes, and live
 * sessions: web replicas LISTEN on the session channel and re-run the session page's queries on every
 * signal, as each open browser does.
 *
 * What is mocked: the sandbox, the model and the code host. A run is `LOAD_STEPS` steps; each step
 * makes `LOAD_CALLS` model calls of `LOAD_STEP_MS / LOAD_CALLS` each (recorded like the gateway does)
 * and writes an activity event per call. The run ends with a mock pull request URL. Sandbox capacity
 * scales with sandbox hosts and is sized separately (docs/install/sizing-and-cost.md).
 *
 * During the run it kills one worker (SIGKILL: a crash), stops another (SIGTERM: a deploy, its runs
 * are handed off) and kills one web replica, replacing each as an orchestrator would, then checks
 * that every run still finished exactly once. Exits 1 when a run was lost.
 *
 * It only works on a database it owns: one without organizations, or with only its own
 * ("Gustwork load test"), whose sessions and runs it deletes before it starts.
 */
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { RUN_JOB_OPTIONS, RUN_QUEUE, type Blueprint } from "@gustwork/core";
import {
  claimableRuns,
  claimNextRun,
  contextDb,
  createDb,
  createOrganization,
  listen,
  messages,
  modelCalls,
  notifySession,
  organizations,
  runEvents,
  runs,
  SESSION_CHANNEL,
  sessions,
  teams,
  withOrganization,
  workspaces,
  type SessionSignal,
} from "@gustwork/db";
import { migrate } from "@gustwork/db/migrate";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { durableRuns, HEARTBEAT_MS, REAP_EVERY_MS, Stop } from "../src/durable";

const ORG_NAME = "Gustwork load test";
const num = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v >= 0 && process.env[k] !== "" ? v : d;
};
const cfg = {
  runs: num("LOAD_RUNS", 500),
  workers: num("LOAD_WORKERS", 4),
  /** Runs each worker takes at once (GUSTWORK_WORKER_CONCURRENCY); default: enough for every run at once. */
  slots: num("LOAD_SLOTS", 0),
  webReplicas: num("LOAD_WEB_REPLICAS", 2),
  viewers: num("LOAD_VIEWERS", 200),
  teams: num("LOAD_TEAMS", 10),
  /** Team 1's own limit (teams.concurrent_runs), to check fair queueing under load; 0: none. */
  teamCap: num("LOAD_TEAM_CAP", 20),
  steps: num("LOAD_STEPS", 4),
  stepMs: num("LOAD_STEP_MS", 8000),
  calls: num("LOAD_CALLS", 4),
  /** Seconds after the burst: SIGKILL worker 1, SIGTERM worker 2, SIGKILL web replica 1. 0: don't. */
  killWorkerAt: num("LOAD_KILL_WORKER_AT", 12),
  stopWorkerAt: num("LOAD_STOP_WORKER_AT", 18),
  killWebAt: num("LOAD_KILL_WEB_AT", 15),
  timeoutS: num("LOAD_TIMEOUT_SECONDS", 900),
  /** Finished runs (with LOAD_HISTORY_EVENTS events each) to fill the tables with first, so the queries run against large ones. Kept between runs. */
  historyRuns: num("LOAD_HISTORY_RUNS", 0),
  historyEvents: num("LOAD_HISTORY_EVENTS", 20),
  poolMax: num("LOAD_POOL_MAX", 6),
  report: process.env.LOAD_REPORT ?? "load-test-report.md",
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const url = () => {
  const u = process.env.DATABASE_URL;
  if (!u) throw new Error("DATABASE_URL is not set");
  return u;
};

function blueprint(): Blueprint {
  // Only what the reaper's recovery plan reads: the steps and the time limit.
  return { name: "load", timeoutMinutes: 120, steps: Array.from({ length: cfg.steps }, (_, i) => ({ id: `step-${i + 1}`, kind: "agent" })) } as unknown as Blueprint;
}

type ToParent = { t: "refresh"; ms: number } | { t: "ready" };

// ---------------------------------------------------------------------------------------------
// Worker: the run queue, durable runs and a mocked blueprint.
// ---------------------------------------------------------------------------------------------
async function worker(name: string) {
  const workerId = `load-${name}:${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  const db = contextDb();
  const bp = blueprint();
  const boss = new PgBoss({ connectionString: url(), max: 3 });
  boss.on("error", (err) => console.error(`[${name} pg-boss]`, err.message));
  await boss.start();
  const enqueue = async (runId: string) => void (await boss.send(RUN_QUEUE, { runId }, RUN_JOB_OPTIONS));
  const durable = durableRuns({
    db,
    workerId,
    blueprints: new Map([[bp.name, bp]]),
    enqueue,
    sandboxes: { list: async () => [], remove: async () => {} },
    log: (m) => console.log(`[${name}] ${m}`),
  });
  const [org] = await createDb(url()).select({ id: organizations.id }).from(organizations).where(eq(organizations.name, ORG_NAME));
  const orgId = org!.id;
  const slots = cfg.slots || Math.ceil(cfg.runs / Math.max(1, cfg.workers));
  let stopping = false;

  async function wake() {
    for (const id of await claimableRuns(db)) await boss.send(RUN_QUEUE, { runId: id }, { ...RUN_JOB_OPTIONS, singletonKey: `wake:${id}`, singletonSeconds: 30 });
  }

  async function execute(runId: string) {
    const claimed = await durable.claim(runId, { claimed: true });
    if (!claimed) return;
    const { run, controller, mine } = claimed;
    const done = new Set(run.checkpoint?.completed ?? []);
    const event = (e: Record<string, unknown>) => db.insert(runEvents).values({ runId, event: e });
    try {
      for (const step of bp.steps) {
        if (done.has(step.id)) continue;
        await event({ type: "log", step: step.id, message: `started on ${workerId}` });
        for (let i = 0; i < cfg.calls; i++) {
          // The mock model: it takes its time, then the gateway records the call and the agent reports activity.
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, cfg.stepMs / cfg.calls);
            controller.signal.addEventListener("abort", () => (clearTimeout(timer), reject(controller.signal.reason)), { once: true });
          });
          await db.insert(modelCalls).values({ runId, model: "mock", requestedModel: "mock", path: "/v1/messages", status: 200, inputTokens: 12_000, outputTokens: 400, latencyMs: Math.round(cfg.stepMs / cfg.calls), phase: step.id });
          await event({ type: "agent.activity", step: step.id, text: `call ${i + 1}` });
          if (run.sessionId) await notifySession(db, run.sessionId);
        }
        done.add(step.id);
        const [saved] = await db
          .update(runs)
          .set({ checkpoint: { completed: [...done], vars: {}, prs: [] } })
          .where(mine)
          .returning({ id: runs.id });
        if (!saved) throw new Stop("lost", "Another worker took this run");
        await event({ type: "step.finished", step: step.id });
      }
      // The mock code host: a pull request URL, as the real one returns.
      await claimed.finish({ status: "succeeded", prUrl: `https://forge.invalid/load/pull/${runId.slice(0, 8)}` });
      if (run.sessionId) await notifySession(db, run.sessionId);
    } catch (err) {
      if (err instanceof Stop && err.kind === "shutdown") await claimed.handOff();
      else if (!(err instanceof Stop)) console.error(`[${name}] run ${runId}:`, err);
    } finally {
      claimed.release();
      void wake().catch(() => {});
    }
  }

  await boss.work<{ runId: string }>(RUN_QUEUE, { batchSize: 1, localConcurrency: slots, pollingIntervalSeconds: 0.5 }, async ([job]) => {
    if (!job || stopping) return;
    const next = await claimNextRun(workerId, job.data.runId);
    if (next) await withOrganization(next.organizationId, () => execute(next.runId));
  });
  const timers = [
    setInterval(() => void durable.heartbeat().catch((e) => console.error(`[${name} heartbeat]`, e.message)), HEARTBEAT_MS),
    setInterval(() => void withOrganization(orgId, durable.reap).catch((e) => console.error(`[${name} reaper]`, e.message)), REAP_EVERY_MS),
    setInterval(() => void wake().catch(() => {}), 15_000),
  ];
  // A deploy: take no new work, hand the runs this worker holds back, exit (GUSTWORK_WORKER_DRAIN_SECONDS=0).
  process.on("SIGTERM", async () => {
    stopping = true;
    durable.stopAll();
    await boss.offWork(RUN_QUEUE, { wait: false }).catch(() => {});
    while (durable.active.size) await sleep(100);
    timers.forEach(clearInterval);
    await boss.stop({ graceful: false }).catch(() => {});
    process.exit(0);
  });
  process.send?.({ t: "ready" } satisfies ToParent);
}

// ---------------------------------------------------------------------------------------------
// Web replica: one LISTEN connection, many open session pages that reload on every signal.
// ---------------------------------------------------------------------------------------------
async function webReplica(name: string, sessionIds: string[], orgId: string) {
  const db = contextDb();
  /** Per open page: whether a reload is running, and whether another signal came in meanwhile. */
  const pages = new Map<string, { busy: boolean; again: boolean }[]>();
  for (const s of sessionIds) pages.set(s, [...(pages.get(s) ?? []), { busy: false, again: false }]);

  // The session page's queries (apps/web/app/(app)/w/[workspaceId]/s/[sessionId]/page.tsx), minus the static ones.
  const load = (sessionId: string) =>
    withOrganization(orgId, async () => {
      const [, sessionRuns] = await Promise.all([
        db.select().from(messages).where(eq(messages.sessionId, sessionId)).orderBy(asc(messages.createdAt)),
        db.select().from(runs).where(eq(runs.sessionId, sessionId)).orderBy(asc(runs.createdAt)),
      ]);
      const ids = sessionRuns.map((r) => r.id);
      if (ids.length) {
        await db
          .select()
          .from(runEvents)
          .where(and(inArray(runEvents.runId, ids), sql`${runEvents.event}->>'type' in ('agent.activity', 'egress.blocked', 'tool.call', 'tool.result')`))
          .orderBy(asc(runEvents.id));
      }
    });

  const reload = async (page: { busy: boolean; again: boolean }, sessionId: string, at: number) => {
    if (page.busy) return void (page.again = true);
    page.busy = true;
    try {
      await load(sessionId);
      process.send?.({ t: "refresh", ms: Date.now() - at } satisfies ToParent);
    } catch (err) {
      console.error(`[${name}]`, err instanceof Error ? err.message : err);
    } finally {
      page.busy = false;
      if (page.again) {
        page.again = false;
        void reload(page, sessionId, Date.now());
      }
    }
  };
  listen(SESSION_CHANNEL, (payload) => {
    const signal = JSON.parse(payload) as SessionSignal;
    if (signal.k !== "data") return;
    const at = Date.now();
    for (const page of pages.get(signal.s) ?? []) void reload(page, signal.s, at);
  });
  process.send?.({ t: "ready" } satisfies ToParent);
}

// ---------------------------------------------------------------------------------------------
// Coordinator
// ---------------------------------------------------------------------------------------------
const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = xs.toSorted((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

const children: { role: "worker" | "web"; name: string; proc: ChildProcess; replaced?: boolean }[] = [];
process.on("exit", () => children.forEach((c) => c.proc.kill("SIGKILL")));

async function coordinator() {
  const system = createDb(url());
  const pool = system.$client;
  console.log("[load] migrating");
  await migrate(url());

  const others = await system.select({ id: organizations.id, name: organizations.name }).from(organizations);
  if (others.some((o) => o.name !== ORG_NAME)) {
    throw new Error(`This database has organizations other than "${ORG_NAME}". The load test deletes runs: point DATABASE_URL at a database of its own.`);
  }
  const orgId = others[0]?.id ?? (await createOrganization(ORG_NAME));
  await system.delete(modelCalls).where(eq(modelCalls.organizationId, orgId));
  await system.delete(sessions).where(eq(sessions.organizationId, orgId));
  const boss = new PgBoss({ connectionString: url(), max: 2 });
  await boss.start();
  await boss.createQueue(RUN_QUEUE).catch(() => {});
  await pool.query("delete from pgboss.job where name = $1", [RUN_QUEUE]).catch(() => {});

  // Teams, each with one workspace; team 1 has its own limit. The history workspace stays.
  await system.delete(workspaces).where(and(eq(workspaces.organizationId, orgId), sql`${workspaces.name} <> 'history'`));
  await system.delete(teams).where(eq(teams.organizationId, orgId));
  const [history] = await system.select({ id: workspaces.id }).from(workspaces).where(and(eq(workspaces.organizationId, orgId), eq(workspaces.name, "history")));
  const historyWs = history?.id ?? (await system.insert(workspaces).values({ organizationId: orgId, name: "history", repo: "load/history" }).returning())[0]!.id;
  const have = Number((await pool.query("select count(*) from runs where workspace_id = $1", [historyWs])).rows[0].count);
  if (have < cfg.historyRuns) {
    console.log(`[load] adding ${cfg.historyRuns - have} finished runs of history with ${cfg.historyEvents} events each`);
    for (let done = have; done < cfg.historyRuns; done += 10_000) {
      const n = Math.min(10_000, cfg.historyRuns - done);
      await pool.query(
        `with r as (
           insert into runs (organization_id, workspace_id, blueprint, model, harness, status, created_at, started_at, finished_at)
           select $1, $2, 'load', 'mock', 'auto', 'succeeded', t, t, t + interval '20 minutes'
             from (select now() - (random() * interval '365 days') as t from generate_series(1, $3)) g
           returning id, organization_id, created_at)
         insert into run_events (organization_id, run_id, event, created_at)
         select r.organization_id, r.id, jsonb_build_object('type', 'agent.activity', 'text', repeat('x', 200)), r.created_at + (e * interval '1 second')
           from r, generate_series(1, $4) e`,
        [orgId, historyWs, n, cfg.historyEvents],
      );
    }
    await pool.query("analyze runs; analyze run_events");
  }
  const teamIds: string[] = [];
  const wsIds: string[] = [];
  for (let t = 0; t < cfg.teams; t++) {
    const [team] = await system.insert(teams).values({ organizationId: orgId, name: `Team ${t + 1}`, concurrentRuns: t === 0 && cfg.teamCap ? cfg.teamCap : null }).returning();
    const [ws] = await system.insert(workspaces).values({ organizationId: orgId, name: `load-${t + 1}`, repo: `load/repo-${t + 1}`, teamId: team!.id }).returning();
    teamIds.push(team!.id);
    wsIds.push(ws!.id);
  }
  // Team 1 queues a third of all runs, first: without fair queueing it would hold every other team up.
  const teamOf = (i: number) => (i < cfg.runs / 3 ? 0 : 1 + (i % Math.max(1, cfg.teams - 1)));
  const sessionRows = await system
    .insert(sessions)
    .values(Array.from({ length: cfg.runs }, (_, i) => ({ organizationId: orgId, workspaceId: wsIds[teamOf(i) % wsIds.length]!, title: `Load ${i + 1}` })))
    .returning({ id: sessions.id, workspaceId: sessions.workspaceId });

  const refreshMs: number[] = [];
  const env = { ...process.env, GUSTWORK_DB_POOL_MAX: String(cfg.poolMax), GUSTWORK_HOSTED: "" };
  const start = (role: "worker" | "web", name: string, args: string[] = []) =>
    new Promise<void>((ready) => {
      const proc = fork(import.meta.filename, [role, name, ...args], { env, execArgv: ["--import", "tsx"], stdio: ["ignore", "inherit", "inherit", "ipc"] });
      proc.on("message", (m: ToParent) => (m.t === "ready" ? ready() : refreshMs.push(m.ms)));
      children.push({ role, name, proc });
    });
  const viewerSessions = (r: number) => {
    // Viewers are spread over the first sessions, several on the same one, as a team watching a run together.
    const per = Math.ceil(cfg.viewers / Math.max(1, cfg.webReplicas));
    return Array.from({ length: per }, (_, i) => sessionRows[(r * per + i) % Math.min(sessionRows.length, Math.ceil(cfg.viewers / 2))]!.id).join(",");
  };
  console.log(`[load] starting ${cfg.workers} workers and ${cfg.webReplicas} web replicas with ${cfg.viewers} open session pages`);
  await Promise.all([
    ...Array.from({ length: cfg.workers }, (_, i) => start("worker", `worker-${i + 1}`)),
    ...Array.from({ length: cfg.webReplicas }, (_, i) => start("web", `web-${i + 1}`, [viewerSessions(i), orgId])),
  ]);

  const statSql = `select xact_commit + xact_rollback as tx, tup_inserted + tup_updated + tup_deleted as writes, tup_returned + tup_fetched as reads, blks_read, blks_hit from pg_stat_database where datname = current_database()`;
  const before = (await pool.query(statSql)).rows[0];

  // The burst: every run queued at once, as a big team handing off a sprint.
  const t0 = Date.now();
  const runRows = await system
    .insert(runs)
    .values(sessionRows.map((s) => ({ organizationId: orgId, workspaceId: s.workspaceId, sessionId: s.id, blueprint: "load", model: "mock", harness: "auto" })))
    .returning({ id: runs.id });
  await boss.insert(RUN_QUEUE, runRows.map((r) => ({ data: { runId: r.id }, ...RUN_JOB_OPTIONS })));
  console.log(`[load] queued ${runRows.length} runs in ${Date.now() - t0} ms`);

  const chaos: string[] = [];
  const at = (s: number, what: () => void) => s > 0 && setTimeout(what, s * 1000);
  const replace = (c: (typeof children)[number], signal: NodeJS.Signals, why: string) => {
    if (!c) return;
    chaos.push(`${secs(Date.now() - t0)}: ${why}`);
    console.log(`[load] ${why}`);
    c.proc.kill(signal);
    c.replaced = true;
    c.proc.once("exit", () => void start(c.role, `${c.name}-new`, c.role === "web" ? [viewerSessions(0), orgId] : []));
  };
  at(cfg.killWorkerAt, () => replace(children.find((c) => c.name === "worker-1")!, "SIGKILL", "killed worker-1 (SIGKILL, a crash); a new worker starts"));
  at(cfg.stopWorkerAt, () => replace(children.find((c) => c.name === "worker-2")!, "SIGTERM", "stopped worker-2 (SIGTERM, a deploy: it hands its runs off); a new worker starts"));
  at(cfg.killWebAt, () => replace(children.find((c) => c.name === "web-1")!, "SIGKILL", "killed web-1 (SIGKILL); a new web replica starts"));

  const samples: { t: number; queued: number; running: number; done: number; conns: number; team1: number }[] = [];
  let left = cfg.runs;
  while (left > 0 && Date.now() - t0 < cfg.timeoutS * 1000) {
    await sleep(1000);
    const { rows } = await pool.query(
      `select count(*) filter (where r.status = 'queued')::int as queued,
              count(*) filter (where r.status in ('running', 'taken_over'))::int as running,
              count(*) filter (where r.status in ('succeeded', 'failed', 'cancelled'))::int as done,
              count(*) filter (where r.status in ('running', 'taken_over') and w.team_id = $2)::int as team1,
              (select count(*)::int from pg_stat_activity where datname = current_database()) as conns
         from runs r join workspaces w on w.id = r.workspace_id where r.organization_id = $1 and r.workspace_id <> $3`,
      [orgId, teamIds[0], historyWs],
    );
    const s = rows[0];
    samples.push({ t: Date.now() - t0, ...s });
    left = cfg.runs - s.done;
    if (samples.length % 5 === 0) console.log(`[load] ${secs(Date.now() - t0)}: ${s.queued} queued, ${s.running} running, ${s.done} done, ${s.conns} connections`);
  }
  const wall = Date.now() - t0;
  const after = (await pool.query(statSql)).rows[0];

  // Results.
  const final = await system.select().from(runs).where(and(eq(runs.organizationId, orgId), sql`${runs.workspaceId} <> ${historyWs}`));
  const succeeded = final.filter((r) => r.status === "succeeded");
  const notDone = final.filter((r) => r.status !== "succeeded");
  const finishes = (
    await pool.query(
      `select run_id, event->>'step' as step, count(*)::int as n from run_events where organization_id = $1 and event->>'type' = 'step.finished' group by 1, 2`,
      [orgId],
    )
  ).rows as { run_id: string; step: string; n: number }[];
  const twice = finishes.filter((f) => f.n > 1).length;
  const missing = succeeded.length * cfg.steps - finishes.length;
  const handedOff = (await pool.query(`select count(*)::int as n from run_events where organization_id = $1 and event->>'message' like 'The worker running this shut down%'`, [orgId])).rows[0].n;
  const resumed = final.reduce((n, r) => n + r.resumes, 0);
  const waitOf = (rows: typeof final) => rows.filter((r) => r.startedAt).map((r) => r.startedAt!.getTime() - r.createdAt.getTime());
  const waits = waitOf(final.filter((r) => r.workspaceId !== wsIds[0]));
  const heldWaits = waitOf(final.filter((r) => r.workspaceId === wsIds[0]));
  const durations = succeeded.map((r) => r.finishedAt!.getTime() - r.createdAt.getTime());
  const ideal = cfg.steps * cfg.stepMs;
  const sizes = (
    await pool.query(
      `select relname as name, pg_size_pretty(pg_total_relation_size(relid)) as size, n_live_tup::bigint as rows from pg_stat_user_tables where relname in ('runs', 'run_events', 'model_calls') order by 1`,
      [],
    )
  ).rows as { name: string; size: string; rows: string }[];
  const team1Peak = Math.max(0, ...samples.map((s) => s.team1));
  const peak = Math.max(0, ...samples.map((s) => s.running));
  const peakConns = Math.max(0, ...samples.map((s) => s.conns));
  const perS = (k: string) => Math.round((Number(after[k]) - Number(before[k])) / (wall / 1000));
  const explain = async (label: string, q: string, params: unknown[]) => {
    const { rows } = await pool.query(`explain (analyze, format json) ${q}`, params);
    const plan = (rows[0]["QUERY PLAN"] as [{ Plan: { "Node Type": string; "Index Name"?: string; Plans?: unknown[] }; "Execution Time": number }])[0];
    const nodes: string[] = [];
    const walk = (p: { "Node Type": string; "Index Name"?: string; Plans?: unknown[] }) => {
      nodes.push(p["Index Name"] ? `${p["Node Type"]} on ${p["Index Name"]}` : p["Node Type"]);
      for (const c of (p.Plans ?? []) as (typeof p)[]) walk(c);
    };
    walk(plan.Plan);
    return `| ${label} | ${plan["Execution Time"].toFixed(2)} ms | ${[...new Set(nodes)].filter((n) => /Scan/.test(n)).join(", ")} |`;
  };
  const someRun = final[0]?.id;
  const queries = [
    await explain("A run's events (run page, CLI)", "select * from run_events where run_id = $1 order by id", [someRun]),
    await explain("A session's runs (session page)", "select * from runs where session_id = $1", [final[0]?.sessionId]),
    await explain("Reaper: runs with a stale heartbeat", "select * from runs where status in ('running', 'taken_over') and heartbeat_at < now() - interval '45 seconds'", []),
    await explain("Queue: claimable runs", "select * from gustwork_claimable_runs(50, false)", []),
  ];

  const ok = notDone.length === 0 && missing === 0 && (!cfg.teamCap || team1Peak <= cfg.teamCap);
  const report = `# Load test results

${new Date().toISOString().slice(0, 10)}, \`pnpm --filter @gustwork/worker load-test\` (apps/worker/scripts/load-test.ts).

## Setup

| | |
| --- | --- |
| History | ${cfg.historyRuns} finished runs with ${cfg.historyEvents} events each, in the tables before the burst |
| Runs | ${cfg.runs}, queued in one burst, in ${cfg.teams} teams (Team 1: the first third, limited to ${cfg.teamCap || "no"} runs at once) |
| Workers | ${cfg.workers}, ${cfg.slots || Math.ceil(cfg.runs / Math.max(1, cfg.workers))} runs each at once, ${cfg.poolMax} database connections each (plus pg-boss) |
| Web replicas | ${cfg.webReplicas}, ${cfg.viewers} open session pages between them |
| A run | ${cfg.steps} steps × ${cfg.calls} mock model calls, ${secs(ideal)} of model time; sandbox, model and code host mocked |
| Postgres | ${(await pool.query("select version()")).rows[0].version.split(" on ")[0]}, max_connections ${(await pool.query("show max_connections")).rows[0].max_connections} |

## Faults injected

${chaos.length ? chaos.map((c) => `- ${c}`).join("\n") : "- none"}

## Results: ${ok ? "PASS" : "FAIL"}

| | |
| --- | --- |
| Runs succeeded | ${succeeded.length} of ${cfg.runs}${notDone.length ? ` (${notDone.map((r) => `${r.id.slice(0, 8)} ${r.status}: ${r.error ?? ""}`).slice(0, 5).join("; ")})` : ""} |
| Steps finished twice | ${twice} (a step interrupted by a crash runs again on resume; a finished step never should) |
| Steps missing | ${missing} |
| Runs resumed after a crash | ${resumed} |
| Runs handed off on shutdown | ${handedOff} |
| Wall time | ${secs(wall)} (a run alone takes ${secs(ideal)}) |
| Throughput | ${((succeeded.length / wall) * 60_000).toFixed(0)} runs a minute |
| Runs executing at once, peak | ${peak} |
| Team 1 executing at once, peak | ${team1Peak} (limit ${cfg.teamCap || "none"}) |
| Queue wait, other teams (created → started) | p50 ${secs(pct(waits, 50))}, p95 ${secs(pct(waits, 95))}, max ${secs(Math.max(0, ...waits))} |
| Queue wait, Team 1 (held by its limit) | p50 ${secs(pct(heldWaits, 50))}, p95 ${secs(pct(heldWaits, 95))}, max ${secs(Math.max(0, ...heldWaits))} |
| Run time, every team (created → finished) | p50 ${secs(pct(durations, 50))}, p95 ${secs(pct(durations, 95))}, max ${secs(Math.max(0, ...durations))} |
| Session page reloads | ${refreshMs.length}, signal → data p50 ${pct(refreshMs, 50)} ms, p95 ${pct(refreshMs, 95)} ms, p99 ${pct(refreshMs, 99)} ms |
| Database connections, peak | ${peakConns} |
| Database load | ${perS("tx")} transactions/s, ${perS("writes")} rows written/s, ${perS("reads")} rows read/s |

## Tables after the run

| Table | Rows | Size |
| --- | --- | --- |
${sizes.map((s) => `| ${s.name} | ${s.rows} | ${s.size} |`).join("\n")}

## Hot queries afterwards

| Query | Time | Scans |
| --- | --- | --- |
${queries.join("\n")}
`;
  writeFileSync(cfg.report, report);
  console.log(`\n${report}\n[load] report written to ${cfg.report}`);

  for (const c of children) c.proc.kill("SIGKILL");
  await boss.stop({ graceful: false });
  await pool.end();
  process.exit(ok ? 0 : 1);
}

const [role, name, a, b] = process.argv.slice(2);
if (role === "worker") await worker(name!);
else if (role === "web") await webReplica(name!, a!.split(","), b!);
else
  await coordinator().catch((err: unknown) => {
    console.error("[load]", err);
    process.exit(1);
  });

