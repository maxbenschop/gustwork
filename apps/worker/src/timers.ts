import { auditRetentionDays, STREAM_TICK_MS, type SandboxProvider } from "@gustwork/core";
import { createSink } from "@gustwork/audit-stream";
import { answeredWithin, explicitOrganization, openSecret, organizationKeysOn, purgeDueOrganizations, reencryptSecrets, sandboxWorkers, type Db } from "@gustwork/db";
import { resolvePublic, tenantFetch } from "@gustwork/egress";
import type { CloudCredentials } from "@gustwork/gateway";
import { lt } from "drizzle-orm";
import { purgeExpiredAuditEvents } from "./audit-retention";
import { deliverAuditStreams } from "./audit-stream";
import { HEARTBEAT_MS, REAP_EVERY_MS, type DurableRuns } from "./durable";
import { DELIVERY_INTERVAL_MS } from "./notifications";
import { allOrganizations, forEachOrganization, type OrganizationList } from "./scope";

type Env = Record<string, string | undefined>;

/** How long a tick waits for one answer from Postgres. A connection whose other end is gone gives none for a quarter of an hour. */
const TICK_ANSWER_MS = 60_000;

/**
 * Calls `fn` now and then every `everyMs`, never two at once: a tick that finds the previous one still
 * running is skipped. A failure is logged and the next tick runs as usual.
 */
export function forever(name: string, fn: () => Promise<void>, everyMs: number, log: (...args: unknown[]) => void = console.error): NodeJS.Timeout {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    await answeredWithin(TICK_ANSWER_MS, fn)
      .catch((err) => log(`[${name}]`, err))
      .finally(() => (busy = false));
  };
  void tick();
  return setInterval(tick, everyMs);
}

export interface TimersDeps {
  db: Db;
  system: () => Db;
  env: Env;
  hosted: boolean;
  workerId: string;
  concurrency: number;
  provider: Pick<SandboxProvider, "capabilities">;
  durable: Pick<DurableRuns, "heartbeat" | "reap">;
  /** Each organization's notifications: wake snoozed items, send what is due. */
  deliveryTick: () => Promise<void>;
  /** Every organization's warm pools, and the snapshots nothing uses any more. */
  syncPools: () => Promise<void>;
  wakeRunQueue: () => Promise<void>;
  releaseWaitingHandoffs: () => Promise<void>;
  /** Posts the results of `/gustwork fix` comments whose run ended (./fix-report.ts). */
  reportFixes: () => Promise<void>;
  streamCredentials: CloudCredentials;
  hostname: string;
  /** Every organization's id; the install's own by default (./scope.ts). */
  organizations?: OrganizationList;
  log?: Pick<Console, "log" | "warn" | "error">;
}

/**
 * The worker's own timers. Each covers every organization, one at a time and scoped to it (./scope.ts);
 * the heartbeat scopes itself per run. Returns every interval, for shutdown to clear.
 */
export function startTimers(deps: TimersDeps): NodeJS.Timeout[] {
  const { db, system, env, hosted, organizations = allOrganizations, log = console } = deps;
  const eachOrganization = (name: string, fn: () => Promise<unknown>) => forEachOrganization(name, fn, organizations);

  /** Tells the web app what runs sandboxes here (Admin → Environments), and forgets workers that stopped long ago. */
  async function reportSandboxProvider() {
    const capabilities = deps.provider.capabilities?.();
    if (!capabilities) return;
    const row = { workerId: deps.workerId, capabilities, concurrency: deps.concurrency, seenAt: new Date() };
    await db.insert(sandboxWorkers).values(row).onConflictDoUpdate({ target: sandboxWorkers.workerId, set: row });
    await db.delete(sandboxWorkers).where(lt(sandboxWorkers.seenAt, new Date(Date.now() - 24 * 3_600_000)));
  }

  /*
   * Audit streaming (HALL-68, docs/audit-log.md "Streaming"): every STREAM_TICK_MS, each organization's
   * streams get the events written since their cursor. On hosted, HTTP destinations go through
   * `tenantFetch` and syslog hosts must resolve to public addresses, like every other URL a tenant
   * gives; bucket credentials come only from the stream there, never from the worker's own identity.
   */
  const deliverStreams = () =>
    eachOrganization("audit-stream", () =>
      deliverAuditStreams(db, {
        organizationId: explicitOrganization() ?? undefined,
        open: async (s) => (s.secretEnc ? openSecret(db, s.organizationId, s.secretEnc) : null),
        sinkFor: (s, secret) =>
          createSink(
            { id: s.id, config: s.config, secret },
            { fetch: tenantFetch, credentials: deps.streamCredentials, hostname: deps.hostname, resolveHost: hosted ? async (h) => (await resolvePublic(h))[0]!.address : undefined },
          ),
        log: (line) => log.warn(line),
      }),
    );

  const timers = [
    forever("audit-stream", deliverStreams, STREAM_TICK_MS),
    forever("heartbeat", deps.durable.heartbeat, HEARTBEAT_MS),
    forever("reaper", () => deps.durable.reap((one) => eachOrganization("reaper", one)), REAP_EVERY_MS),
    forever("sandbox-provider", reportSandboxProvider, 30_000),
    forever("notify", () => eachOrganization("notify", deps.deliveryTick), DELIVERY_INTERVAL_MS),
    forever("pool", deps.syncPools, 60_000),
    forever("queue", deps.wakeRunQueue, 15_000),
    forever("review-cap", () => eachOrganization("review-cap", deps.releaseWaitingHandoffs), 15_000),
    forever("fix-report", () => eachOrganization("fix-report", deps.reportFixes), 15_000),
  ];

  /* Audit log retention: at least a year (GUSTWORK_AUDIT_RETENTION_DAYS can only raise it). Checked every 6 hours. */
  const retentionDays = auditRetentionDays(env.GUSTWORK_AUDIT_RETENTION_DAYS);
  if (env.GUSTWORK_AUDIT_RETENTION_DAYS && Number(env.GUSTWORK_AUDIT_RETENTION_DAYS) < retentionDays) {
    log.warn(`[audit] GUSTWORK_AUDIT_RETENTION_DAYS can't be below ${retentionDays}; keeping events for ${retentionDays} days`);
  }
  // Over every organization at once: one of the few jobs that uses the unscoped system handle.
  const purgeAudit = () =>
    purgeExpiredAuditEvents(system(), retentionDays)
      .then((n) => n && log.log(`[audit] deleted ${n} events older than ${retentionDays} days`))
      .catch((err) => log.error("[audit] retention purge failed", err));
  void purgeAudit();
  timers.push(setInterval(purgeAudit, 6 * 3_600_000).unref());

  /*
   * Organization data keys (HALL-53, docs/hosted.md section 5): secrets stored before them, or under
   * an older key version, are re-encrypted with each organization's newest data key. Idempotent, so
   * every worker runs it at start; it does nothing while data keys are off.
   */
  if (organizationKeysOn()) {
    void reencryptSecrets(system(), { log: (line) => log.log(line) }).catch((err) => log.error("[keys] re-encrypting stored secrets failed", err));
  }

  /*
   * Hosted: deleting organizations whose owner asked for it, once the grace period has passed
   * (HALL-54, docs/hosted.md section 6). Every row that carries the organization's id goes with it;
   * its repo snapshots go at the next warm-pool sync (`retain`), which drops what belongs to
   * organizations that no longer exist. Checked every hour, so deletion is done well within 30 days.
   */
  if (hosted) {
    const purgeOrganizations = () => purgeDueOrganizations(system()).catch((err) => log.error("[organizations] purge failed", err));
    void purgeOrganizations();
    timers.push(setInterval(purgeOrganizations, 3_600_000).unref());
  }
  return timers;
}
