/**
 * HALL-68: streaming the audit log. On PGlite with the real migrations. The acceptance test sends
 * to a real local webhook with the real adapter; the rest use a recording sink.
 */
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { createSink } from "@gustwork/audit-stream";
import { auditEvent, STREAM_MAX_ATTEMPTS, STREAM_SETTLE_MS, STREAM_TICK_MS, verifyWebhook, WEBHOOK_SIGNATURE_HEADER, type AuditJson, type AuditSink } from "@gustwork/core";
import { auditEvents, auditStreamFailures, auditStreams, organizations, type Db } from "@gustwork/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { advance, deliverAuditStreams, type StreamDeps } from "../src/audit-stream";
import { testDb } from "./db";

let db: Db;
let orgId: string;
let otherOrg: string;
beforeAll(async () => {
  db = await testDb();
  otherOrg = (await db.insert(organizations).values({ name: "Other" }).returning())[0]!.id;
}, 60_000); // migrating a fresh PGlite takes a while when the whole suite runs at once
/** A fresh organization per test: audit events can't be deleted, so each test gets its own log. */
beforeEach(async () => {
  await db.delete(auditStreams);
  orgId = (await db.insert(organizations).values({ name: "Acme" }).returning())[0]!.id;
});

const ana = { id: null, name: "Ana Ruiz", kind: "person" as const };
async function record(at: Date, organizationId = orgId, action: "provider.added" | "member.invited" = "provider.added") {
  const [row] = await db
    .insert(auditEvents)
    .values({ ...auditEvent({ action, target: { type: "provider", id: "p", name: "Anthropic" } }, { organizationId, actor: ana }), createdAt: at })
    .returning();
  return row!;
}
async function stream(values: Partial<typeof auditStreams.$inferInsert> = {}) {
  const [s] = await db
    .insert(auditStreams)
    .values({ organizationId: orgId, name: "SIEM", kind: "webhook", config: { kind: "webhook", url: "https://siem.example" }, secretEnc: "unused", cursorAt: new Date(Date.now() - 3_600_000), ...values })
    .returning();
  return s!;
}

/** A sink that records every batch, and fails while `failing` is set. */
function recorder() {
  const batches: { events: AuditJson[]; objectKey?: string }[] = [];
  const state = { failing: false };
  const sink: AuditSink = {
    async send(events, o) {
      if (state.failing) throw new Error("connection refused");
      batches.push({ events: [...events], objectKey: o?.objectKey });
    },
  };
  return { batches, state, deps: (now: () => number): StreamDeps => ({ sinkFor: () => sink, open: async () => "whsec", now }) };
}

describe("audit streaming to a webhook", () => {
  const received: { body: string; signature: string; at: number }[] = [];
  let url = "";
  let close = () => {};
  beforeAll(async () => {
    const server = createServer((req: IncomingMessage, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({ body, signature: String(req.headers[WEBHOOK_SIGNATURE_HEADER]), at: Date.now() });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/audit`;
    close = () => server.close();
  });
  afterAll(() => close());

  it("delivers an audit event to a test webhook within a minute of the action", async () => {
    const s = await stream({ config: { kind: "webhook", url } });
    const [event] = await db
      .insert(auditEvents)
      .values(auditEvent({ action: "member.role_changed", target: { type: "person", id: "u", name: "Sam" }, changes: [{ field: "Role", before: "Member", after: "Admin" }] }, { organizationId: orgId, actor: ana }))
      .returning();
    const actionAt = event!.createdAt.getTime();
    const deps: StreamDeps = { sinkFor: (st, secret) => createSink({ id: st.id, config: st.config, secret }), open: async () => "whsec" };

    // The worker ticks every STREAM_TICK_MS and sends events once they are STREAM_SETTLE_MS old:
    // the first tick after that is the latest an event can go out.
    const worstCase = STREAM_SETTLE_MS + STREAM_TICK_MS;
    expect(worstCase).toBeLessThan(60_000);
    // A tick before the settle time sends nothing...
    expect(await deliverAuditStreams(db, { ...deps, now: () => actionAt + 1_000 })).toBe(0);
    // ...the next one does.
    let tick = actionAt;
    while (!received.length && tick <= actionAt + worstCase) {
      tick += STREAM_TICK_MS;
      await deliverAuditStreams(db, { ...deps, now: () => tick });
    }
    expect(received).toHaveLength(1);
    expect(tick - actionAt).toBeLessThan(60_000);
    const body = JSON.parse(received[0]!.body) as { events: AuditJson[] };
    expect(body.events.map((e) => e.id)).toEqual([event!.id]);
    expect(body.events[0]).toMatchObject({ action: "member.role_changed", event: "Changed Sam's role from Member to Admin", actor: { name: "Ana Ruiz" } });
    expect(verifyWebhook("whsec", received[0]!.body, received[0]!.signature, received[0]!.at)).toBe(true);

    // Sent once: later ticks find nothing new.
    await deliverAuditStreams(db, { ...deps, now: () => tick + 60_000 });
    expect(received).toHaveLength(1);
    expect((await db.select().from(auditStreams).where(eq(auditStreams.id, s.id)))[0]).toMatchObject({ delivered: 1, failures: 0, cursorId: event!.id });
  });
});

describe("delivery", () => {
  it("sends only events after the cursor, of its own organization, in order and each once", async () => {
    const t0 = Date.now() - 120_000;
    await stream({ cursorAt: new Date(t0) });
    await record(new Date(t0 - 1_000));
    const a = await record(new Date(t0 + 1_000));
    const b = await record(new Date(t0 + 2_000));
    await record(new Date(t0 + 1_500), otherOrg);
    const r = recorder();
    expect(await deliverAuditStreams(db, r.deps(() => Date.now()))).toBe(2);
    expect(r.batches.flatMap((x) => x.events.map((e) => e.id))).toEqual([a.id, b.id]);
    expect(await deliverAuditStreams(db, r.deps(() => Date.now()))).toBe(0);
  });

  it("delivers each event once when several workers tick at the same time", async () => {
    // PGlite runs one transaction at a time, so this can't show two workers racing on a real server;
    // the stream's advisory lock covers that. It does check that overlapping ticks never resend.
    const t0 = Date.now() - 120_000;
    await stream({ cursorAt: new Date(t0) });
    const ids = [];
    for (let i = 1; i <= 5; i++) ids.push((await record(new Date(t0 + i * 1_000))).id);
    const r = recorder();
    const sent = await Promise.all([1, 2, 3].map(() => deliverAuditStreams(db, r.deps(() => Date.now()))));
    expect(sent.reduce((a, b) => a + b, 0)).toBe(5);
    expect(r.batches.flatMap((x) => x.events.map((e) => e.id))).toEqual(ids);
  });

  it("never moves the cursor backwards", async () => {
    const t0 = Date.now() - 120_000;
    const s = await stream({ cursorAt: new Date(t0) });
    const early = await record(new Date(t0 + 1_000));
    const late = await record(new Date(t0 + 2_000));
    await deliverAuditStreams(db, recorder().deps(() => Date.now()));
    // A slower worker finishing an older batch afterwards would set the cursor back to `early`.
    await advance(db, s.id, early.id, 1, new Date());
    const [after] = await db.select().from(auditStreams).where(eq(auditStreams.id, s.id));
    expect(after!.cursorId).toBe(late.id);
    expect(after!.delivered).toBe(2);
  });

  it("retries with backoff, then parks the batch and moves on; a retry from the page sends it", async () => {
    const t0 = Date.now() - 600_000;
    const s = await stream({ cursorAt: new Date(t0) });
    const stuck = await record(new Date(t0 + 1_000));
    const r = recorder();
    r.state.failing = true;
    let now = Date.now();
    await deliverAuditStreams(db, r.deps(() => now));
    let [row] = await db.select().from(auditStreams).where(eq(auditStreams.id, s.id));
    expect(row).toMatchObject({ failures: 1, lastError: "connection refused" });
    expect(row!.retryAt!.getTime()).toBe(now + 30_000);
    // Before the retry time nothing is tried.
    await deliverAuditStreams(db, r.deps(() => now + 10_000));
    expect((await db.select().from(auditStreams).where(eq(auditStreams.id, s.id)))[0]!.failures).toBe(1);
    for (let i = 1; i < STREAM_MAX_ATTEMPTS; i++) {
      now += 3_600_000;
      await deliverAuditStreams(db, r.deps(() => now));
    }
    [row] = await db.select().from(auditStreams).where(eq(auditStreams.id, s.id));
    expect(row).toMatchObject({ failures: 0, retryAt: null, cursorId: stuck.id });
    const [parked] = await db.select().from(auditStreamFailures).where(eq(auditStreamFailures.streamId, s.id));
    expect(parked).toMatchObject({ eventIds: [stuck.id], attempts: STREAM_MAX_ATTEMPTS, error: "connection refused" });

    // New events keep flowing.
    r.state.failing = false;
    const next = await record(new Date(now - 60_000));
    await deliverAuditStreams(db, r.deps(() => now));
    expect(r.batches.flatMap((x) => x.events.map((e) => e.id))).toEqual([next.id]);

    // "Retry" on the page.
    await db.update(auditStreamFailures).set({ retryRequestedAt: new Date() }).where(eq(auditStreamFailures.id, parked!.id));
    await deliverAuditStreams(db, r.deps(() => now));
    expect(r.batches.at(-1)!.events.map((e) => e.id)).toEqual([stuck.id]);
    expect(await db.select().from(auditStreamFailures).where(eq(auditStreamFailures.streamId, s.id))).toHaveLength(0);
  });

  it("writes buckets one closed UTC hour at a time", async () => {
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3 * 3_600_000;
    const s = await stream({ kind: "s3", config: { kind: "s3", bucket: "b", region: "eu-west-1", prefix: "gw", endpoint: "", accessKeyId: "" }, cursorAt: new Date(hour - 1) });
    const e1 = await record(new Date(hour + 60_000));
    const e2 = await record(new Date(hour + 120_000));
    const e3 = await record(new Date(hour + 3_600_000 + 60_000));
    // The current hour isn't closed: not written yet.
    await record(new Date(Date.now() - 1_000));
    const r = recorder();
    await deliverAuditStreams(db, r.deps(() => Date.now()));
    const iso = (ms: number) => new Date(ms).toISOString();
    const key = (ms: number) => `gw/${iso(ms).slice(0, 4)}/${iso(ms).slice(5, 7)}/${iso(ms).slice(8, 10)}/${iso(ms).slice(11, 13)}-${s.id}.jsonl`;
    expect(r.batches.map((b) => [b.objectKey, b.events.map((e) => e.id)])).toEqual([
      [key(hour), [e1.id, e2.id]],
      [key(hour + 3_600_000), [e3.id]],
    ]);
  });

  it("keeps the cursor's microseconds, so the last event isn't sent twice", async () => {
    const t0 = Date.now() - 120_000;
    await stream({ cursorAt: new Date(t0) });
    const [e] = await db
      .insert(auditEvents)
      .values({ ...auditEvent({ action: "provider.added" }, { organizationId: orgId, actor: ana }), createdAt: sql`${new Date(t0 + 1_000).toISOString()}::timestamptz + interval '123 microseconds'` as unknown as Date })
      .returning();
    const r = recorder();
    await deliverAuditStreams(db, r.deps(() => Date.now()));
    await deliverAuditStreams(db, r.deps(() => Date.now()));
    expect(r.batches.flatMap((x) => x.events.map((ev) => ev.id))).toEqual([e!.id]);
  });
});
