/*
 * The worker's composition root (docs/architecture.md): it reads its settings, builds each part with
 * the parts it needs, and starts them in order. Every part lives in a module of its own that takes
 * its dependencies, and is tested there. Only this worker runs agents; the web app enqueues
 * `{ runId }` on RUN_QUEUE.
 */
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installRunCaps, loadBlueprints, promptLoader } from "@gustwork/core";
import { contextDb, isHosted, queueConnection, runStats, sandboxWorkers, schemaProblem, schemaStatus, systemDb, type Db } from "@gustwork/db";
import { GitGateway, McpGateway, tenantFetch } from "@gustwork/egress";
import { CloudCredentials, HttpChatModel, ModelGateway } from "@gustwork/gateway";
import { channelsFromEnv, deliverDue } from "@gustwork/notify";
import { SlackClient, slackConfigFromEnv } from "@gustwork/slack";
import { captureConsole, createLogger, errorFields, gustworkMetrics, safeLabel, trackProcess, type GustworkMetrics, type Logger } from "@gustwork/telemetry";
import { startTracing } from "@gustwork/telemetry/tracing-sdk";
import { eq, sql } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import pkg from "../package.json" with { type: "json" };
import { resolveBlueprint, syncBlueprints } from "./blueprints";
import { budgets as budgetsOf } from "./budgets";
import { codeHosts } from "./code-hosts";
import { codeIndex as codeIndexOf } from "./code-index";
import { credentialExpiries, sendCredentialExpiryAlerts } from "./credential-expiry";
import { dataSettings } from "./data-settings";
import { checkSystem } from "./doctor";
import { durableRuns } from "./durable";
import { evalStore, livePrompt, promotedPrompts } from "./evals";
import { executor } from "./execute";
import { handoffs as handoffsOf } from "./handoffs";
import { startHttp } from "./http";
import { fixReports } from "./fix-report";
import { issues as issuesOf } from "./issues";
import { modelAccessor } from "./model-access";
import { notifications as notificationsOf } from "./notifications";
import { warmPools } from "./pools";
import { prSync as prSyncOf } from "./pr-sync";
import { startQueues, runQueue, type Boss } from "./queues";
import { presetIn } from "./reviewers";
import { runChecks } from "./run-checks";
import { failedByReaper } from "./run-end";
import { runOutput } from "./run-output";
import { startSandboxBackend } from "./sandbox-backend";
import { shutdownHandler, drainMsOf, surviveRejections } from "./shutdown";
import { checkDatabase, egressMode, globalAllowlist, hostedRefusals, optionalNumber, setting, startAttach, startEgress, StartupError } from "./startup";
import { startTimers } from "./timers";
import { toolGateways } from "./tool-gateway";

export interface WorkerOptions {
  env?: Record<string, string | undefined>;
  /** The worker's handle, scoped to the organization it works for at the moment (./scope.ts). */
  db?: Db;
  /** The unscoped handle for jobs over every organization. */
  system?: () => Db;
  /** The job queue; pg-boss on DATABASE_URL unless given. */
  boss?: Boss;
  startBackend?: typeof startSandboxBackend;
  log?: Logger;
  metrics?: GustworkMetrics;
  /** Called just before the worker takes its first work. From then on only `shutdown` may stop it. */
  beforeWork?: () => void;
}

/** Starts a worker: checks, connections, sandboxes, gateways, queues, timers and probes. Throws `StartupError` with one line per problem. */
export async function startWorker(options: WorkerOptions = {}) {
  const env = options.env ?? process.env;
  const log = options.log ?? createLogger({ service: "worker" });
  const metrics = options.metrics ?? gustworkMetrics();
  const hosted = isHosted();
  const concurrency = Number(setting(env, "GUSTWORK_WORKER_CONCURRENCY", "4"));
  metrics.concurrency.set({}, concurrency);

  // Checked before the worker touches the database, the queue or a sandbox provider.
  const refused = hostedRefusals();
  if (refused.length) throw new StartupError(refused);
  const db = options.db ?? contextDb();
  const system = options.system ?? systemDb;
  await checkDatabase(db, system, env);

  const root = resolve(import.meta.dirname, "../../..");
  const blueprints = await loadBlueprints(resolve(root, setting(env, "GUSTWORK_BLUEPRINTS_DIR", "blueprints")));
  const promptsDir = resolve(root, setting(env, "GUSTWORK_PROMPTS_DIR", "prompts"));
  const defaultImage = setting(env, "GUSTWORK_SANDBOX_IMAGE", "gustwork-sandbox:local");
  const workerId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

  // Code host credentials stay in this process (docs/security.md): sandboxes reach a host only through the git gateway.
  const hosts = codeHosts({ db, env });
  const hostTimer = await hosts.start();

  // Sandboxes clone from http://git.gustwork.internal/owner/name.git, a host that exists only in the egress proxy:
  // the git gateway behind it checks the run's lease, limits pushes to the run's branches and adds the token.
  // Hosted: an LFS storage address comes from a code host's answer, so it is reached over https at public addresses only.
  const git = new GitGateway({ publicOnly: hosted });
  // Registered MCP servers have URLs a tenant chose: on hosted they are requested through the guarded fetch (docs/hosted.md section 3).
  const mcp = new McpGateway({ fetch: tenantFetch });
  // Cloud providers may use this worker's own identity, except on hosted, where it would be our cloud account (docs/cloud-providers.md).
  const gateway = new ModelGateway({ fetch: tenantFetch, credentials: new CloudCredentials({ allowEnvironment: !hosted }) });
  const open = egressMode(env) === "open";
  const egress = await startEgress({ env, git, mcp, gateway, defaultImage, open, hosted, startBackend: options.startBackend });
  const attach = await startAttach({ db, system, env });
  const globalAllow = globalAllowlist(env, hosted);

  const boss = options.boss ?? new PgBoss(queueConnection(setting(env, "DATABASE_URL")));
  boss.on("error", (err) => console.error("[pg-boss]", err));
  const runs = runQueue({ boss, db, system });

  const pools = warmPools({ db, workerId, hosts, egress, git, provider: egress.backend.provider, open, globalAllow, defaultImage, env });
  const slackCfg = slackConfigFromEnv(env);
  const notifications = notificationsOf({ db, blueprints, slack: slackCfg ? new SlackClient(slackCfg.botToken, fetch, slackCfg.apiUrl) : null, env });
  const checks = runChecks(db);
  const budgets = budgetsOf({ db, notifications });
  const http = new HttpChatModel();
  const models = modelAccessor({ db, gateway, http, egress, installCaps: installRunCaps(env), openNetwork: open, budgets, checks, metrics, log });
  const handoffs = handoffsOf({ db, hostOf: hosts.hostOf, enqueueRun: runs.enqueue, notifications });
  const issues = issuesOf({ db, hosts, notifications });
  // Heartbeats, the reaper and shutdown hand-offs: see ./durable. Repo blueprints resume from the copy saved on the run; an unreadable one fails the run.
  const durable = durableRuns({
    db,
    workerId,
    blueprints,
    blueprintOf: (run) => {
      try {
        return resolveBlueprint(blueprints, run);
      } catch {
        return undefined;
      }
    },
    enqueue: runs.enqueue,
    onFailed: failedByReaper({ db, notifications, issues }),
    sandboxes: egress.backend,
  });
  const { execute } = executor({
    db,
    log,
    metrics,
    blueprints,
    durable,
    hosts,
    pools,
    egress,
    git,
    open,
    globalAllow,
    defaultSandboxRate: optionalNumber(env, "GUSTWORK_SANDBOX_HOURLY_RATE_USD"),
    live: attach.live,
    checks,
    budgets,
    models,
    toolGateway: toolGateways({ db, mcp, hosts, open, egressHost: egress.host }),
    output: runOutput({ db, notifyRun: notifications.notifyRun, redact: async (text) => (await dataSettings(db)).redact(text) }),
    issues,
    handoffs,
    notifications,
    // Reviewer prompts come from the promoted version when one exists (docs/evals.md).
    engine: { prompts: promotedPrompts(livePrompt(db), promptLoader(promptsDir)), clock: { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), now: () => Date.now() } },
    isPreset: presetIn(promptsDir),
    enqueueRun: runs.enqueue,
    wakeRunQueue: runs.wake,
  });

  /** Owners hear 30, 14 and 3 days before a code host's credential expires (gustwork#209, docs/code-hosts.md), for every connected host (gustwork#212). */
  const doctor = async () => {
    await checkSystem(db).catch((err) => console.error("[doctor]", err));
    const askGitLab = async () => ((await hosts.connections().gitlab?.client.json("", "GET", "/personal_access_tokens/self")) as { expires_at?: string | null } | undefined)?.expires_at ?? null;
    const expiryAlerts = async () => {
      for (const expiry of await credentialExpiries(db, env, askGitLab)) {
        await sendCredentialExpiryAlerts(db, expiry, {
          channels: await notifications.configured(),
          deliver: async (ids) => void (await deliverDue(db, await notifications.channels(), { baseUrl: await notifications.baseUrl(), ids })),
        });
      }
    };
    await expiryAlerts().catch((err) => console.error("[code host] expiry alert failed", err));
  };

  await boss.start();
  options.beforeWork?.();
  const prSync = prSyncOf({ db, hosts, enqueueRun: runs.enqueue });
  await startQueues({
    boss,
    db,
    system,
    env,
    hosted,
    concurrency,
    workerId,
    hosts,
    runs,
    execute,
    syncBlueprints: (workspaceId) => syncBlueprints(db, workspaceId, (ws) => hosts.forgeFor(hosts.hostOf(ws))),
    codeIndex: codeIndexOf({ db, hosts, send: (queue, data, opts) => boss.send(queue, data, opts) }),
    prSync,
    notifications,
    evals: { store: evalStore(db), forge: (codeHost?: string | null) => hosts.forgeFor(hosts.hostOf({ codeHost: codeHost ?? null })), access: models.forEval },
    doctor,
  });
  const timers = startTimers({
    db,
    system,
    env,
    hosted,
    workerId,
    concurrency,
    provider: egress.backend.provider,
    durable,
    deliveryTick: notifications.deliveryTick,
    syncPools: pools.syncAll,
    wakeRunQueue: runs.wake,
    releaseWaitingHandoffs: runs.releaseWaitingHandoffs,
    reportFixes: fixReports({ db, hosts, notifications }),
    // Bucket credentials for audit streams come only from the stream on hosted, never from the worker's own identity.
    streamCredentials: new CloudCredentials({ allowEnvironment: !hosted }),
    hostname: hostname(),
  });
  timers.push(hostTimer);
  if (!pools.enabled) console.log("[pool] GUSTWORK_SANDBOX_POOL=off: every run cold-starts its sandbox");
  const channels = Object.keys(channelsFromEnv());
  console.log(`[notify] delivering by ${channels.length ? channels.join(" and ") : "inbox only"}${channels.includes("email") ? "" : "; email for organizations whose owner set it up on Admin → Security"}`);
  // Shortly after start (once this worker has reported itself), so Admin → System has a report before anyone asks for one.
  timers.push(setTimeout(doctor, 5000).unref());

  // Run counts for /metrics, over every organization (the system handle): any worker reports the whole install. Read at scrape time.
  metrics.registry.onCollect(async () => {
    const s = await runStats(system());
    metrics.runs.reset();
    for (const r of s.byStatus) metrics.runs.set({ status: r.status, blueprint: safeLabel(r.blueprint) }, r.count);
    metrics.queueDepth.set({}, s.queued);
    metrics.queueOldest.set({}, s.oldestQueuedSeconds);
  });

  let queueUp = true;
  boss.on("stopped", () => void (queueUp = false));
  const { shutdown, stopping } = shutdownHandler({
    drainMs: drainMsOf(env),
    durable,
    boss,
    timers,
    log,
    close: [
      { name: "the worker's row", run: () => db.delete(sandboxWorkers).where(eq(sandboxWorkers.workerId, workerId)) },
      { name: "warm pools", run: () => pools.warm.close() },
      { name: "the attach gateways", run: () => attach.close() },
      { name: "the egress proxy", run: () => egress.close() },
      { name: "probes", run: () => httpServer.close() },
    ],
  });

  // Probes and Prometheus on their own port (./http.ts), kept inside the cluster or compose network.
  // Readiness answers with counts and short reasons only: the port may be reachable by anything in the cluster.
  const httpPort = Number(setting(env, "GUSTWORK_WORKER_HTTP_PORT", "9464"));
  const httpServer = await startHttp({
    port: httpPort,
    metrics,
    log,
    checks: {
      database: async () => void (await db.execute(sql`select 1`)),
      migrations: async () => {
        const status = await schemaStatus(db.$client);
        if (schemaProblem(status)) {
          log.warn("database schema is behind", { pending: status.pending.slice(0, 20) });
          throw new Error(`database schema is behind: ${status.pending.length} migrations not applied`);
        }
        return `${status.applied.length} migrations`;
      },
      sandboxes: async () => `${egress.backend.name}, ${(await egress.backend.list()).length} sandboxes`,
      queue: async () => {
        if (!queueUp || stopping()) throw new Error("the job queue is stopped");
      },
    },
  }).catch((err: unknown) => {
    log.error(`could not listen on :${httpPort} for probes and metrics`, errorFields(err));
    throw new StartupError([`could not listen on :${httpPort} for probes and metrics: ${err instanceof Error ? err.message : String(err)}`]);
  });
  log.info(`probes and metrics on :${httpPort}`, { metricsAuth: env.GUSTWORK_METRICS_TOKEN ? "bearer" : "open" });
  console.log(`Gustwork worker ${workerId}: ${blueprints.size} blueprints, concurrency ${concurrency}`);

  return { workerId, httpPort, shutdown };
}

/**
 * Monitoring (docs/monitoring/README.md): JSON logs in production (console output included),
 * Prometheus metrics and probes on GUSTWORK_WORKER_HTTP_PORT, and OpenTelemetry traces when
 * OTEL_EXPORTER_OTLP_ENDPOINT is set. A worker that can't start says why in one line per problem and exits 1.
 */
async function main() {
  const version = process.env.GUSTWORK_VERSION || pkg.version;
  const stopTracing = startTracing("gustwork-worker", version);
  const log = createLogger({ service: "worker" });
  captureConsole(log);
  surviveRejections(log);
  const metrics = gustworkMetrics();
  trackProcess(metrics, "worker", version);
  // GUSTWORK_WORKER_DRAIN_SECONDS lets runs finish first; a second signal ends the wait.
  const stop = () =>
    void started
      .then((worker) => worker.shutdown())
      .catch((err) => console.error("[worker] shutdown failed", err))
      .then(async () => {
        await stopTracing?.().catch(() => {});
        process.exit(0);
      });
  // Before it takes work, a signal ends the process by itself, and the next start cleans up what this one left
  // (gustwork#453). After that it waits until the worker has started, a moment later.
  const beforeWork = () => void process.on("SIGTERM", stop).on("SIGINT", stop);
  const started = startWorker({ log, metrics, beforeWork });
  try {
    await started;
  } catch (err) {
    if (!(err instanceof StartupError)) throw err;
    for (const line of err.lines) console.error(`[worker] ${line}`);
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
