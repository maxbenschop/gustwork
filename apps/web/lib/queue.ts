import "server-only";
import { PR_READY_QUEUE, BLUEPRINT_SYNC_QUEUE, CODE_INDEX_QUEUE, DOCTOR_QUEUE, READINESS_QUEUE, CODE_INDEX_QUEUE_OPTIONS, codeIndexJobKey, DOCS_SYNC_QUEUE, DOCS_SYNC_QUEUE_OPTIONS, EVAL_QUEUE, EVAL_QUEUE_OPTIONS, RUN_JOB_OPTIONS, RUN_QUEUE, type CodeIndexJob, type EvalJob } from "@gustwork/core";
import { queueConnection } from "@gustwork/db";
import { errorFields } from "@gustwork/telemetry";
import { PgBoss } from "pg-boss";
import { currentOrganizationId } from "./db";
import { log, metrics } from "./telemetry";

const g = globalThis as unknown as { __gustworkBoss?: Promise<PgBoss> };

async function boss(): Promise<PgBoss> {
  g.__gustworkBoss ??= (async () => {
    const b = new PgBoss(queueConnection(process.env.DATABASE_URL!));
    b.on("error", (err) => log.error("pg-boss error", errorFields(err)));
    // Postgres was away. Not kept, so that the next caller tries again instead of getting this error forever.
    const failed = (err: unknown) => {
      g.__gustworkBoss = undefined;
      void b.stop({ graceful: false }).catch(() => {});
      throw err;
    };
    await b.start().catch(failed);
    await b.createQueue(RUN_QUEUE).catch(() => {});
    await b.createQueue(DOCS_SYNC_QUEUE, DOCS_SYNC_QUEUE_OPTIONS).catch(() => {});
    await b.createQueue(BLUEPRINT_SYNC_QUEUE, { policy: "stately" }).catch(() => {});
    await b.createQueue(CODE_INDEX_QUEUE, CODE_INDEX_QUEUE_OPTIONS).catch(() => {});
    // A queue made before these options existed keeps pg-boss's 15-minute expiry until it is updated.
    await b.createQueue(EVAL_QUEUE, EVAL_QUEUE_OPTIONS).catch(() => {});
    await b.updateQueue(EVAL_QUEUE, EVAL_QUEUE_OPTIONS).catch(failed);
    await b.createQueue(READINESS_QUEUE).catch(() => {});
    await b.createQueue(DOCTOR_QUEUE).catch(() => {});
    await b.createQueue(PR_READY_QUEUE).catch(() => {});
    return b;
  })();
  return g.__gustworkBoss;
}

/**
 * Jobs other than runs say whose they are, so the worker scopes them to that organization
 * (apps/worker/src/scope.ts). A run job is only `{ runId }`: the worker asks the resolver.
 */
async function forOrganization<T extends object>(job: T): Promise<T & { organizationId?: string }> {
  const organizationId = await currentOrganizationId();
  return organizationId ? { ...job, organizationId } : job;
}

export async function enqueueRun(runId: string) {
  await (await boss()).send(RUN_QUEUE, { runId }, RUN_JOB_OPTIONS);
  metrics.runsEnqueued.inc();
  log.info("run enqueued", { runId });
}

/** Asks a worker to (re)index one docs source. The web app never reads the source itself. */
export async function enqueueDocsSync(sourceId: string) {
  await (await boss()).send(DOCS_SYNC_QUEUE, await forOrganization({ sourceId }), { singletonKey: sourceId });
}

/** Asks a worker to re-read the workspace's `.gustwork/blueprints/`. A request while one is already queued joins that one. */
export async function enqueueBlueprintSync(workspaceId: string) {
  await (await boss()).send(BLUEPRINT_SYNC_QUEUE, await forOrganization({ workspaceId }), { singletonKey: workspaceId });
}

/** Reviewer evals: importing a past PR, or replaying an eval set. Only the worker does either. */
export async function enqueueEval(job: EvalJob) {
  await (await boss()).send(EVAL_QUEUE, await forOrganization(job));
}

/** Asks a worker to re-index a repository's code, or to re-read which repositories it may index. Repeats while one is queued join it. */
export async function enqueueCodeIndex(job: CodeIndexJob) {
  // Keyed by organization too: two organizations may index the same repository.
  const scoped = await forOrganization(job);
  await (await boss()).send(CODE_INDEX_QUEUE, scoped, { singletonKey: `${scoped.organizationId ?? ""}:${codeIndexJobKey(job)}` });
}

/** Asks the worker to recompute one workspace's readiness report; repeated presses within a minute collapse into one job. */
export async function enqueueReadiness(workspaceId: string) {
  await (await boss()).send(READINESS_QUEUE, await forOrganization({ workspaceId }), { singletonKey: workspaceId, singletonSeconds: 60 });
}

/** Asks a worker to mark a pull request ready for review on the code host; who asked is on the PR's row (`requestReady`). */
export async function enqueuePullRequestReady(pullRequestId: string) {
  await (await boss()).send(PR_READY_QUEUE, await forOrganization({ pullRequestId }));
}

/** Presses of "Run checks again" within this long collapse into one job. */
const DOCTOR_THROTTLE_MS = 10_000;

/**
 * Asks a worker to run the `gustwork doctor` checks for Admin → System. Returns the time a report
 * must be newer than to be the answer. A press that pg-boss drops (one job per ten seconds) is
 * answered by the job already there, which was created inside that window: waiting for a report
 * newer than this press would wait for one no job will write.
 */
export async function enqueueDoctor(): Promise<number> {
  const id = await (await boss()).send(DOCTOR_QUEUE, {}, { singletonKey: "doctor", singletonSeconds: DOCTOR_THROTTLE_MS / 1000 });
  return id ? Date.now() : Date.now() - DOCTOR_THROTTLE_MS;
}

/**
 * Asks for the same checks after a setting they read was saved. A check inside the ten seconds may have
 * read the old value, so this one waits for the next slot instead of being dropped.
 */
export async function enqueueDoctorAfterChange() {
  await (await boss()).send(DOCTOR_QUEUE, {}, { singletonKey: "doctor", singletonSeconds: DOCTOR_THROTTLE_MS / 1000, singletonNextSlot: true });
}
