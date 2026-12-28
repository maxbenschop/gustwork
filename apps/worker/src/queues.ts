import {
  BLUEPRINT_SYNC_QUEUE,
  CODE_INDEX_QUEUE,
  CODE_INDEX_QUEUE_OPTIONS,
  CODE_INDEX_SWEEP_MINUTES,
  DOCS_SYNC_QUEUE,
  DOCS_SYNC_QUEUE_OPTIONS,
  docsSyncCron,
  DOCTOR_QUEUE,
  EVAL_QUEUE,
  EVAL_QUEUE_OPTIONS,
  installBranchCleanupDays,
  PR_READY_QUEUE,
  READINESS_QUEUE,
  RUN_JOB_OPTIONS,
  RUN_QUEUE,
  type CodeIndexJob,
  type DocsSyncJob,
  type EvalJob,
  type GithubDocsSourceConfig,
} from "@gustwork/core";
import { BILLING_CATCH_UP_DAYS, claimableRuns, claimNextRun, closeEndedMonth, docSources, explicitOrganization, isUuid, notifySession, purgeExpiredData, releaseHeldHandoffs, reportUnsentUsage, ridingOut, rideOut, sampleUsage, withOrganization, type Db } from "@gustwork/db";
import { GitHubDocsConnector } from "@gustwork/forge-github";
import type { PgBoss } from "pg-boss";
import { billingProviderFromEnv } from "./billing";
import { cleanUpAbandonedBranches } from "./branch-cleanup";
import type { CodeHosts } from "./code-hosts";
import type { CodeIndex } from "./code-index";
import { oauthConnectorFor, syncDocsSource } from "./docs";
import { handleEvalJob, type EvalDeps } from "./evals";
import { sendInsightsDigest } from "./insights-digest";
import type { Notifications } from "./notifications";
import type { PrSync } from "./pr-sync";
import { handleReadinessJob } from "./readiness";
import { assertDocsSourceReachable } from "./repo-access";
import { allOrganizations, forEachOrganization, forJob as forJobIn, type OrganizationList } from "./scope";
import { queueTestMaps } from "./test-maps";

type Env = Record<string, string | undefined>;

/** What the worker needs of pg-boss. */
export type Boss = Pick<PgBoss, "send" | "work" | "createQueue" | "updateQueue" | "schedule" | "unschedule" | "getQueue" | "getQueues" | "offWork" | "stop" | "start" | "on">;

export type RunQueue = ReturnType<typeof runQueue>;

/** The run queue: putting a run on it, and waking runs a limit held back. */
export function runQueue({ boss, db, system, log = console }: { boss: Pick<Boss, "send" | "getQueue">; db: Db; system: () => Db; log?: Pick<Console, "log"> }) {
  // A second job for a run, sent because the answer to the first got lost, finds nothing to claim.
  const enqueue = (runId: string) => rideOut(async () => void (await boss.send(RUN_QUEUE, { runId }, RUN_JOB_OPTIONS)));

  /**
   * A job for each queued run a worker could start now, when no run job is waiting. A run a team's or
   * (hosted) its plan's limit held back used its job up while it waited; this gives it one once a slot is free.
   * Every worker calls it after each run and on a timer; the singleton key keeps them from piling up.
   */
  async function wake() {
    if (((await boss.getQueue(RUN_QUEUE))?.readyCount ?? 0) > 0) return;
    for (const id of await claimableRuns(system())) {
      await boss.send(RUN_QUEUE, { runId: id }, { ...RUN_JOB_OPTIONS, singletonKey: `wake:${id}`, singletonSeconds: 30 });
    }
  }

  /**
   * Hand-offs waiting for review capacity (gustwork#214, review-cap.ts in @gustwork/db): starts the oldest
   * ones that now fit, once a pull request merged, closed or was approved (the review sync records that), a
   * hand-off finished or was cancelled, or a cap was raised or turned off. Each started one gets a run job.
   */
  async function releaseWaitingHandoffs() {
    for (const { runId, sessionId } of await releaseHeldHandoffs(db)) {
      log.log(`[review-cap] review capacity freed up: starting hand-off ${runId}`);
      await enqueue(runId);
      if (sessionId) await notifySession(db, sessionId);
    }
  }

  return { enqueue, wake, releaseWaitingHandoffs };
}

/** A queue on a schedule that "off" turns off. "exclusive": a tick is dropped while one is queued or running, so a slow one never overlaps the next. */
async function scheduled(boss: Boss, queue: string, cron: string, handler: () => Promise<void>) {
  await boss.createQueue(queue, { policy: "exclusive" }).catch(() => {});
  if (cron === "off") await boss.unschedule(queue).catch(() => {});
  else await boss.schedule(queue, cron);
  await boss.work(queue, handler);
}

export const STACK_SYNC_QUEUE = "gustwork-stack-sync";
export const REVIEW_SYNC_QUEUE = "gustwork-review-sync";
export const TEST_MAP_QUEUE = "gustwork-test-maps";
export const RETENTION_QUEUE = "gustwork-retention";
export const BRANCH_CLEANUP_QUEUE = "gustwork-branch-cleanup";
export const INSIGHTS_DIGEST_QUEUE = "insights-digest";
export const CHARGEBACK_CLOSE_QUEUE = "chargeback-close";
export const USAGE_QUEUE = "usage-daily";

export interface QueuesDeps {
  boss: Boss;
  db: Db;
  system: () => Db;
  env: Env;
  hosted: boolean;
  concurrency: number;
  workerId: string;
  hosts: Pick<CodeHosts, "kind" | "hostOf" | "forgeFor" | "syncForge" | "github" | "githubUrls">;
  runs: RunQueue;
  /** Runs one claimed run, scoped to its organization. */
  execute: (runId: string, opts: { claimed: true }) => Promise<void>;
  syncBlueprints: (workspaceId: string) => Promise<void>;
  codeIndex: Pick<CodeIndex, "handle" | "enqueue">;
  prSync: Pick<PrSync, "syncStacks" | "syncReviews" | "markReady">;
  notifications: Pick<Notifications, "channels" | "baseUrl">;
  evals: EvalDeps;
  /** `gustwork doctor` for Admin → System, and credential expiry alerts. */
  doctor: () => Promise<void>;
  /** Every organization's id; the install's own by default (./scope.ts). */
  organizations?: OrganizationList;
  log?: Pick<Console, "log" | "warn">;
}

/** Every pg-boss queue this worker works, and the schedules that feed them. */
export async function startQueues(d: QueuesDeps): Promise<void> {
  const { boss, db, env, organizations = allOrganizations, log = console } = d;
  const eachOrganization = (name: string, fn: () => Promise<unknown>) => forEachOrganization(name, fn, organizations);
  const forJob = (name: string, data: unknown, fn: () => Promise<unknown>) => forJobIn(name, data, fn, organizations);
  await boss.createQueue(RUN_QUEUE).catch(() => {});
  // "stately" with a per-workspace key: at most one sync queued and one running per workspace.
  await boss.createQueue(BLUEPRINT_SYNC_QUEUE, { policy: "stately" }).catch(() => {});
  // Fair queueing (docs/scaling.md; hosted: docs/hosted.md section 4). A run job only wakes the worker, which takes
  // the next run of the least busy team, within each team's own limit (teams.concurrent_runs) and, on hosted, of the
  // organization with the fewest running, within its plan's limit: one team's (or organization's) burst of 200 runs
  // doesn't delay everyone else's. With no team limits and one team, that is the oldest queued run.
  await boss.work<{ runId: string }>(RUN_QUEUE, { batchSize: 1, localConcurrency: d.concurrency }, async ([job]) => {
    if (!job) return;
    const next = await ridingOut(() => claimNextRun(d.workerId, isUuid(job.data.runId) ? job.data.runId : null));
    if (next) await withOrganization(next.organizationId, () => d.execute(next.runId, { claimed: true }));
  });
  await boss.work<{ workspaceId: string }>(BLUEPRINT_SYNC_QUEUE, { batchSize: 1 }, async ([job]) => {
    if (job) await forJob("blueprint-sync", job.data, () => d.syncBlueprints(job.data.workspaceId));
  });

  /*
   * Indexes docs sources the web app connects (#31, #72). Reads with read-only tokens; nothing
   * here runs an agent. Every source is synced again on a schedule (incremental: only changed
   * pages are read), so deleted and unshared pages leave the index without a Re-index.
   */
  await boss.createQueue(DOCS_SYNC_QUEUE, DOCS_SYNC_QUEUE_OPTIONS).catch(() => {});
  await boss.work<DocsSyncJob>(DOCS_SYNC_QUEUE, { batchSize: 1, localConcurrency: 2 }, async ([job]) => {
    if (!job) return;
    const data = job.data;
    await forJob("docs-sync", data, async () => {
      if ("all" in data) {
        for (const { id } of await db.select({ id: docSources.id }).from(docSources)) await boss.send(DOCS_SYNC_QUEUE, { sourceId: id, organizationId: explicitOrganization() ?? undefined }, { singletonKey: id });
        return;
      }
      await syncDocsSource(db, data.sourceId, async (source) => {
        // A repository its workspace's team may no longer use is not pulled again (gustwork#186).
        await assertDocsSourceReachable(db, source);
        if (source.kind === "github") {
          const config = source.config as GithubDocsSourceConfig;
          return new GitHubDocsConnector({ ...config, auth: d.hosts.github.auth({ readOnly: true }), ...d.hosts.githubUrls() });
        }
        return oauthConnectorFor(db, source);
      });
    });
  });
  const docsCron = docsSyncCron(Number(env.GUSTWORK_DOCS_SYNC_MINUTES ?? 60));
  if (docsCron) await boss.schedule(DOCS_SYNC_QUEUE, docsCron, { all: true }, { singletonKey: "all" });
  else await boss.unschedule(DOCS_SYNC_QUEUE).catch(() => {});

  /* Code search index (#71): pushes and installation changes queue jobs from the web app's webhook; a sweep catches the rest. */
  await boss.createQueue(CODE_INDEX_QUEUE, CODE_INDEX_QUEUE_OPTIONS).catch(() => {});
  await boss.work<CodeIndexJob>(CODE_INDEX_QUEUE, { batchSize: 1, localConcurrency: 2 }, async ([job]) => {
    if (job) await forJob("code-search", job.data, () => d.codeIndex.handle(job.data));
  });
  await boss.schedule(CODE_INDEX_QUEUE, `*/${CODE_INDEX_SWEEP_MINUTES} * * * *`, { discover: true }, { singletonKey: "discover" });
  await d.codeIndex.enqueue({ discover: true });

  // Every minute, one worker refreshes stacked PRs and the review inbox's PRs from the code host.
  await scheduled(boss, STACK_SYNC_QUEUE, "* * * * *", () => eachOrganization("stack-sync", d.prSync.syncStacks));
  await scheduled(boss, REVIEW_SYNC_QUEUE, "* * * * *", () => eachOrganization("review-sync", d.prSync.syncReviews));

  // Every night, coverage maps for test selection (docs/test-selection.md): a map-tests run per repository
  // whose .gustwork/config.yml sets tests.map. GUSTWORK_TEST_MAP_CRON changes when; "off" turns it off.
  await scheduled(boss, TEST_MAP_QUEUE, env.GUSTWORK_TEST_MAP_CRON ?? "0 3 * * *", () =>
    eachOrganization("test-maps", async () => {
      const out = await queueTestMaps(db, (ws) => d.hosts.forgeFor(d.hosts.hostOf(ws), { readOnly: true }), d.runs.enqueue);
      for (const o of out) if (o.runId) log.log(`[test-maps] mapping ${o.repo} in run ${o.runId}`);
    }),
  );

  /*
   * Data retention (HALL-68, docs/data.md): every night, each organization's inactive sessions, messages,
   * run events, sandbox logs, model call bodies, docs page copies and archived repositories' indexes past
   * their retention (per workspace, gustwork#223) are deleted, except what a legal hold covers, and what
   * went is recorded in its audit log. GUSTWORK_RETENTION_CRON changes when (default 02:30 UTC); "off" turns it off.
   */
  await scheduled(boss, RETENTION_QUEUE, env.GUSTWORK_RETENTION_CRON ?? "30 2 * * *", () =>
    eachOrganization("retention", async () => {
      const organizationId = explicitOrganization();
      if (!organizationId) return;
      const deleted = await purgeExpiredData(db, organizationId);
      if (Object.keys(deleted).length) log.log(`[retention] organization ${organizationId}: deleted ${JSON.stringify(deleted)}`);
    }),
  );

  /*
   * Abandoned branches (gustwork#199, docs/code-hosts.md "Clean-up"): every night, the draft pull
   * requests and branches of runs that failed or were cancelled longer ago than the grace period
   * (GUSTWORK_BRANCH_CLEANUP_DAYS, 14 by default; "never" leaves them) are closed and deleted, and
   * each removal is recorded in the audit log. GUSTWORK_BRANCH_CLEANUP_CRON changes when (default
   * 03:15 UTC); "off" turns it off.
   */
  const installDays = installBranchCleanupDays(env.GUSTWORK_BRANCH_CLEANUP_DAYS);
  await scheduled(boss, BRANCH_CLEANUP_QUEUE, env.GUSTWORK_BRANCH_CLEANUP_CRON ?? "15 3 * * *", () =>
    eachOrganization("branch-cleanup", async () => {
      const organizationId = explicitOrganization();
      if (!organizationId) return;
      const done = await cleanUpAbandonedBranches(db, (codeHost) => d.hosts.syncForge(d.hosts.hostOf({ codeHost })), { organizationId, installDays, host: d.hosts.kind() });
      if (done.closed || done.deleted || done.failed) log.log(`[branch-cleanup] organization ${organizationId}: ${JSON.stringify(done)}`);
    }),
  );

  /*
   * The monthly Insights digest (docs/insights.md): at 07:00 UTC on the first of the month, each
   * organization's owners and admins get last month's adoption and outcome figures by email.
   * GUSTWORK_INSIGHTS_DIGEST=off turns it off. Whether an organization can send email is known only
   * inside it (its own settings); the digest skips those that can't.
   */
  await scheduled(boss, INSIGHTS_DIGEST_QUEUE, env.GUSTWORK_INSIGHTS_DIGEST === "off" ? "off" : "0 7 1 * *", () =>
    eachOrganization("insights", async () => {
      const sent = await sendInsightsDigest(db, { email: (await d.notifications.channels()).email, baseUrl: await d.notifications.baseUrl(), slaHours: Number(env.GUSTWORK_REVIEW_SLA_HOURS) || undefined });
      if (sent) log.log(`[insights] sent last month's digest to ${sent} people`);
    }),
  );

  /*
   * Closing the month (gustwork#224, docs/business-units.md "Chargeback"): early on the 1st (UTC), each
   * organization's month that ended is closed, freezing who its runs are charged to. It runs daily so
   * a missed 1st catches up; a month someone reopened by hand stays open.
   */
  await scheduled(boss, CHARGEBACK_CLOSE_QUEUE, "5 0 * * *", () =>
    eachOrganization("chargeback", async () => {
      const month = await closeEndedMonth(db);
      if (month) log.log(`[chargeback] closed ${month}`);
    }),
  );

  /*
   * Hosted metering (docs/hosted.md section 4): once a day, each organization's storage and seats are
   * sampled, and every day of the last week not yet sent goes to the billing provider
   * (GUSTWORK_BILLING_PROVIDER), once per organization and day. Sandbox time is metered as each run attempt ends. Off on a self-hosted install.
   */
  if (d.hosted) {
    const billing = billingProviderFromEnv();
    if (!billing) log.warn("[billing] GUSTWORK_BILLING_PROVIDER is not set: usage is metered and shown, but sent nowhere");
    await scheduled(boss, USAGE_QUEUE, "10 0 * * *", async () => {
      const now = new Date();
      await eachOrganization("usage", () => sampleUsage(db, now));
      // Over every organization at once, like the audit purge: the system handle.
      if (billing) {
        // Every day of the last week that isn't sent yet, not only yesterday: a day whose report
        // failed, or whose job never ran, goes out on the next run.
        const { sent, failed } = await reportUnsentUsage(d.system(), billing, now);
        log.log(`[billing] sent ${sent} organization-days of usage to ${billing.name}` + (failed ? `, ${failed} failed (retried on the next daily run for up to ${BILLING_CATCH_UP_DAYS} days)` : ""));
      }
    });
  }

  /* Reviewer evals: importing past PRs and replaying them through reviewer prompts. */
  // A queue made before these options existed keeps pg-boss's 15-minute expiry until it is updated.
  await boss.createQueue(EVAL_QUEUE, EVAL_QUEUE_OPTIONS).catch(() => {});
  await boss.updateQueue(EVAL_QUEUE, EVAL_QUEUE_OPTIONS);
  await boss.work<EvalJob>(EVAL_QUEUE, { batchSize: 1, localConcurrency: d.concurrency }, async ([job]) => {
    if (job) await forJob("evals", job.data, () => handleEvalJob(job.data, d.evals, job.signal));
  });

  /*
   * Readiness reports (docs/readiness.md): daily for every workspace, and on
   * demand when someone presses Refresh on a workspace's Readiness tab.
   */
  const readinessCron = env.GUSTWORK_READINESS_CRON ?? "0 6 * * *";
  await boss.createQueue(READINESS_QUEUE).catch(() => {});
  if (readinessCron !== "off") await boss.schedule(READINESS_QUEUE, readinessCron, {});
  await boss.work<{ workspaceId?: string }>(READINESS_QUEUE, { batchSize: 1 }, async ([job]) => {
    await forJob("readiness", job?.data, () => handleReadinessJob(db, (ws) => d.hosts.forgeFor(d.hosts.hostOf(ws)), job?.data));
  });

  // "Mark ready for review" from the web app, which never talks to the code host itself.
  await boss.createQueue(PR_READY_QUEUE).catch(() => {});
  await boss.work<{ pullRequestId: string }>(PR_READY_QUEUE, { batchSize: 1 }, async ([job]) => {
    if (job) await forJob("pr-ready", job.data, () => d.prSync.markReady(job.data.pullRequestId));
  });

  /*
   * `gustwork doctor` for Admin → System (docs/install.md): the web app can't reach Docker or the
   * egress proxy, so it asks here. Also hourly.
   */
  await boss.createQueue(DOCTOR_QUEUE).catch(() => {});
  await boss.schedule(DOCTOR_QUEUE, "0 * * * *", {});
  await boss.work(DOCTOR_QUEUE, { batchSize: 1 }, d.doctor);
}
