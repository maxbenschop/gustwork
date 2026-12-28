import {
  auditJson,
  BUCKET_BATCH,
  BUCKET_GRACE_MS,
  bucketObjectKey,
  hourStart,
  isBucketStream,
  retryDelayMs,
  STREAM_BATCH,
  STREAM_MAX_ATTEMPTS,
  STREAM_SETTLE_MS,
  type AuditJson,
  type AuditSink,
  type StoredAuditEvent,
} from "@gustwork/core";
import { auditEvents, auditStreamFailures, auditStreams, type Db } from "@gustwork/db";
import { and, asc, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";

/**
 * Audit streaming (HALL-68, docs/audit-log.md "Streaming"). Every tick, each enabled stream of the
 * organization gets the events written since its cursor, oldest first, in batches. A failed batch
 * is tried again with backoff; after STREAM_MAX_ATTEMPTS it is parked in `audit_stream_failures`
 * (Admin → Audit log → Streaming) and the stream moves on, so one bad batch never holds back the
 * rest. Buckets get one JSON Lines file per closed UTC hour.
 *
 * The cursor is compared in SQL, against the stored `cursor_at` with its full microsecond
 * precision: a JavaScript Date would round it and send the last event twice.
 */

type Stream = typeof auditStreams.$inferSelect;
export type SinkFactory = (stream: Stream, secret: string | null) => AuditSink;
export interface StreamDeps {
  sinkFor: SinkFactory;
  /** Decrypts the stream's stored secret. */
  open: (stream: Stream) => Promise<string | null>;
  now?: () => number;
  log?: (line: string) => void;
  /** Only this organization's streams (the worker passes the one it is scoped to). */
  organizationId?: string;
}

const ZERO_ID = "00000000-0000-0000-0000-000000000000";
/** Batches per stream per tick, so one busy stream can't keep the tick going for long. */
const MAX_BATCHES = 20;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);
const toJson = (rows: (typeof auditEvents.$inferSelect)[]): AuditJson[] => rows.map((r) => auditJson(r as unknown as StoredAuditEvent));

/** Events after the stream's cursor, oldest first. */
function afterCursor(db: Db, streamId: string, until: Date, limit: number) {
  const cursor = sql`(select ${auditStreams.cursorAt}, coalesce(${auditStreams.cursorId}, ${ZERO_ID}::uuid) from ${auditStreams} where ${auditStreams.id} = ${streamId})`;
  return db
    .select()
    .from(auditEvents)
    .where(and(eq(auditEvents.organizationId, sql`(select ${auditStreams.organizationId} from ${auditStreams} where ${auditStreams.id} = ${streamId})`), sql`(${auditEvents.createdAt}, ${auditEvents.id}) > ${cursor}`, lt(auditEvents.createdAt, until)))
    .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id))
    .limit(limit);
}

/**
 * Moves the cursor to `last` (by id, so the time keeps its precision) and clears the failure state.
 * Only ever forwards: a cursor already past `last` stays where it is.
 */
export async function advance(db: Db, streamId: string, lastId: string, delivered: number, now: Date) {
  const target = sql`(select ${auditEvents.createdAt}, ${auditEvents.id} from ${auditEvents} where ${auditEvents.id} = ${lastId})`;
  await db
    .update(auditStreams)
    .set({
      cursorAt: sql`(select ${auditEvents.createdAt} from ${auditEvents} where ${auditEvents.id} = ${lastId})`,
      cursorId: lastId,
      failures: 0,
      retryAt: null,
      lastError: null,
      lastDeliveredAt: delivered ? now : sql`${auditStreams.lastDeliveredAt}`,
      delivered: sql`${auditStreams.delivered} + ${delivered}`,
    })
    .where(and(eq(auditStreams.id, streamId), sql`(${auditStreams.cursorAt} is null or (${auditStreams.cursorAt}, coalesce(${auditStreams.cursorId}, ${ZERO_ID}::uuid)) < ${target})`));
}

/** One stream, one tick. Returns how many events it delivered. */
export async function deliverStream(db: Db, stream: Stream, deps: StreamDeps): Promise<number> {
  const now = new Date((deps.now ?? Date.now)());
  if (!stream.enabled) return 0;
  const sink = deps.sinkFor(stream, await deps.open(stream));
  let sent = await redeliverFailures(db, stream, sink, now);
  if (stream.retryAt && stream.retryAt > now) return sent;

  const bucket = isBucketStream(stream.kind);
  // Buckets: only hours that closed a while ago. Others: events old enough that no transaction still holds an older one.
  const until = bucket ? hourStart(new Date(now.getTime() - BUCKET_GRACE_MS)) : new Date(now.getTime() - STREAM_SETTLE_MS);
  for (let i = 0; i < MAX_BATCHES; i++) {
    const [first] = await afterCursor(db, stream.id, until, 1);
    if (!first) break;
    let rows: (typeof auditEvents.$inferSelect)[];
    let objectKey: string | undefined;
    if (bucket) {
      const hour = hourStart(first.createdAt);
      const end = new Date(hour.getTime() + 3_600_000);
      rows = await afterCursor(db, stream.id, end < until ? end : until, BUCKET_BATCH);
      const [cur] = await db.select({ at: auditStreams.cursorAt }).from(auditStreams).where(eq(auditStreams.id, stream.id));
      // The hour's first file has no suffix; a busy hour continues in files named by their first event.
      const continues = cur && cur.at >= hour;
      const prefix = stream.config.kind === "s3" || stream.config.kind === "gcs" ? stream.config.prefix : "";
      objectKey = bucketObjectKey(prefix, hour, stream.id, continues ? first.id.slice(0, 8) : undefined);
    } else {
      rows = await afterCursor(db, stream.id, until, STREAM_BATCH);
    }
    const last = rows[rows.length - 1]!;
    try {
      await sink.send(toJson(rows), { objectKey });
    } catch (err) {
      await failed(db, stream, rows, err, now);
      deps.log?.(`[audit-stream] ${stream.name}: ${errorText(err)}`);
      return sent;
    }
    await advance(db, stream.id, last.id, rows.length, now);
    sent += rows.length;
    if (!bucket && rows.length < STREAM_BATCH) break;
  }
  return sent;
}

/** Counts the failure; at STREAM_MAX_ATTEMPTS parks the batch and moves past it. */
async function failed(db: Db, stream: Stream, rows: (typeof auditEvents.$inferSelect)[], err: unknown, now: Date) {
  const [cur] = await db
    .update(auditStreams)
    .set({ failures: sql`${auditStreams.failures} + 1` })
    .where(eq(auditStreams.id, stream.id))
    .returning({ failures: auditStreams.failures });
  const failures = cur?.failures ?? 1;
  const error = errorText(err);
  if (failures < STREAM_MAX_ATTEMPTS) {
    await db
      .update(auditStreams)
      .set({ failures, retryAt: new Date(now.getTime() + retryDelayMs(failures)), lastError: error })
      .where(eq(auditStreams.id, stream.id));
    return;
  }
  await db.transaction(async (tx) => {
    await tx.insert(auditStreamFailures).values({
      organizationId: stream.organizationId,
      streamId: stream.id,
      eventIds: rows.map((r) => r.id),
      fromAt: rows[0]!.createdAt,
      toAt: rows[rows.length - 1]!.createdAt,
      attempts: failures,
      error,
    });
    await advance(tx as unknown as Db, stream.id, rows[rows.length - 1]!.id, 0, now);
    await tx.update(auditStreams).set({ lastError: error }).where(eq(auditStreams.id, stream.id));
  });
}

/** Parked batches someone asked to retry (Admin → Audit log → Streaming): sent again, removed once delivered. */
async function redeliverFailures(db: Db, stream: Stream, sink: AuditSink, now: Date): Promise<number> {
  const due = await db.select().from(auditStreamFailures).where(and(eq(auditStreamFailures.streamId, stream.id), isNotNull(auditStreamFailures.retryRequestedAt))).orderBy(asc(auditStreamFailures.fromAt));
  let sent = 0;
  for (const f of due) {
    const rows = await db.select().from(auditEvents).where(inArray(auditEvents.id, f.eventIds)).orderBy(asc(auditEvents.createdAt), asc(auditEvents.id));
    if (!rows.length) {
      // Deleted by audit retention meanwhile: nothing left to send.
      await db.delete(auditStreamFailures).where(eq(auditStreamFailures.id, f.id));
      continue;
    }
    const prefix = stream.config.kind === "s3" || stream.config.kind === "gcs" ? stream.config.prefix : "";
    const objectKey = isBucketStream(stream.kind) ? bucketObjectKey(prefix, hourStart(rows[0]!.createdAt), stream.id, `retry-${f.id.slice(0, 8)}`) : undefined;
    try {
      await sink.send(toJson(rows), { objectKey });
    } catch (err) {
      await db.update(auditStreamFailures).set({ retryRequestedAt: null, attempts: f.attempts + 1, error: errorText(err) }).where(eq(auditStreamFailures.id, f.id));
      continue;
    }
    await db.delete(auditStreamFailures).where(eq(auditStreamFailures.id, f.id));
    await db.update(auditStreams).set({ lastDeliveredAt: now, delivered: sql`${auditStreams.delivered} + ${rows.length}` }).where(eq(auditStreams.id, stream.id));
    sent += rows.length;
  }
  return sent;
}

/**
 * One stream, by one worker at a time. Every replica ticks, so without this each would send the same
 * batch and a slower one could set the cursor back. The transaction holds the stream's advisory lock
 * while it delivers; a worker that doesn't get it skips the stream this tick. The stream row is read
 * again under the lock, so retry state another worker just wrote is seen.
 */
async function deliverOwned(db: Db, streamId: string, deps: StreamDeps): Promise<number> {
  return db.transaction(async (tx) => {
    const res = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtext(${`gustwork-audit-stream:${streamId}`})) as locked`);
    if (!res.rows[0]?.locked) return 0;
    const [fresh] = await tx.select().from(auditStreams).where(eq(auditStreams.id, streamId));
    return fresh ? deliverStream(tx as unknown as Db, fresh, deps) : 0;
  });
}

/** Every enabled stream of the organization the connection is scoped to (or, unscoped, of all of them). */
export async function deliverAuditStreams(db: Db, deps: StreamDeps): Promise<number> {
  let total = 0;
  const streams = await db
    .select()
    .from(auditStreams)
    .where(and(eq(auditStreams.enabled, true), deps.organizationId ? eq(auditStreams.organizationId, deps.organizationId) : undefined));
  for (const stream of streams) {
    try {
      total += await deliverOwned(db, stream.id, deps);
    } catch (err) {
      deps.log?.(`[audit-stream] ${stream.name}: ${errorText(err)}`);
    }
  }
  return total;
}
