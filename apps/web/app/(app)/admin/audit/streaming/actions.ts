"use server";

import { randomBytes } from "node:crypto";
import { createSink } from "@gustwork/audit-stream";
import { AUDIT_STREAM_KINDS, AUDIT_STREAM_LABEL, parseStreamConfig, STREAM_SECRET_LABEL, StreamConfigError, streamDestination, testStreamEvent, type AuditStreamKind } from "@gustwork/core";
import { auditStreamFailures, auditStreams, isHosted, openSecret } from "@gustwork/db";
import { resolvePublic, tenantFetch, tenantUrlProblem } from "@gustwork/egress/guard";
import { CloudCredentials } from "@gustwork/gateway";
import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { audit, withAudit } from "@/lib/audit";
import { authorize } from "@/lib/auth";
import { db } from "@/lib/db";
import { attempt, UserError, type ActionResult } from "@/lib/result";
import { sealInput } from "@/lib/secret-input";

/**
 * Admin → Audit log → Streaming (HALL-68, docs/audit-log.md "Streaming"). Owner only
 * (manage_organization): a stream copies the whole audit log somewhere else. Adding, changing,
 * removing and testing a stream are themselves audited, and so stream too.
 */

const PAGE = "/admin/audit/streaming";
const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const target = (s: { id: string; name: string }) => ({ type: "audit_stream", id: s.id, name: s.name });

async function stream(orgId: string, id: string) {
  const [s] = await db.select().from(auditStreams).where(and(eq(auditStreams.id, id), eq(auditStreams.organizationId, orgId)));
  if (!s) throw new Error("stream not found");
  return s;
}

/** Plain http:// only outside production, for trying it out against a local receiver. */
const allowHttp = () => process.env.NODE_ENV !== "production" && !isHosted();

export async function addAuditStream(fd: FormData): Promise<ActionResult<{ secret: string | null }>> {
  return attempt(async () => {
    const actor = await authorize("manage_organization");
    const kind = field(fd, "kind") as AuditStreamKind;
    if (!(AUDIT_STREAM_KINDS as readonly string[]).includes(kind)) throw new UserError("Choose where to stream to.", "kind");
    const name = field(fd, "name").slice(0, 100) || AUDIT_STREAM_LABEL[kind];
    let config;
    try {
      config = parseStreamConfig(kind, Object.fromEntries([...fd.keys()].map((k) => [k, field(fd, k)])), { allowHttp: allowHttp() });
    } catch (e) {
      if (e instanceof StreamConfigError) throw new UserError(e.message, e.field);
      throw e;
    }
    // Hosted: a stream may only reach public addresses, like every other URL a tenant gives (docs/hosted.md section 3).
    const url = config.kind === "webhook" || config.kind === "splunk" ? config.url : config.kind === "s3" && config.endpoint ? config.endpoint : config.kind === "syslog" ? `https://${config.host}` : null;
    const refused = url ? await tenantUrlProblem(url) : null;
    if (refused) throw new UserError(refused, config.kind === "syslog" ? "host" : config.kind === "s3" ? "endpoint" : "url");
    if (isHosted() && ((config.kind === "s3" && !config.accessKeyId) || (config.kind === "gcs" && !field(fd, "secret")))) {
      throw new UserError("Give the bucket's own credentials: hosted Gustwork has no cloud identity of yours to use.", config.kind === "s3" ? "accessKeyId" : "secret");
    }
    // A webhook's signing secret is made here and shown once; the others are the destination's own.
    const generated = kind === "webhook" ? `whsec_${randomBytes(32).toString("base64url")}` : null;
    const typed = field(fd, "secret");
    if (!generated && !typed && (kind === "splunk" || kind === "datadog" || (kind === "s3" && config.kind === "s3" && config.accessKeyId))) {
      throw new UserError(`The ${STREAM_SECRET_LABEL[kind]!.toLowerCase()} is required.`, "secret");
    }
    const secret = generated ?? (typed || null);
    const secretEnc = secret ? await sealInput(actor.organizationId, secret, "secret") : null;
    await withAudit(
      actor,
      async (tx) => (await tx.insert(auditStreams).values({ organizationId: actor.organizationId, name, kind, config, secretEnc, createdBy: actor.id }).returning())[0]!,
      (s) => ({ action: "audit_stream.created", target: target(s), data: { kind, destination: streamDestination(config), hasSecret: Boolean(secret) } }),
    );
    revalidatePath(PAGE);
    return { secret: generated };
  });
}

export async function setAuditStreamEnabled(id: string, enabled: boolean) {
  return attempt(async () => {
    const actor = await authorize("manage_organization");
    const s = await stream(actor.organizationId, id);
    if (s.enabled === enabled) return;
    // Turned back on, a stream picks up where it stopped: nothing written while it was off is skipped.
    await withAudit(actor, (tx) => tx.update(auditStreams).set({ enabled, failures: 0, retryAt: null }).where(eq(auditStreams.id, s.id)), {
      action: "audit_stream.changed",
      target: target(s),
      changes: [{ field: "Status", before: s.enabled ? "On" : "Paused", after: enabled ? "On" : "Paused" }],
    });
    revalidatePath(PAGE);
  });
}

export async function deleteAuditStream(id: string) {
  return attempt(async () => {
    const actor = await authorize("manage_organization");
    const s = await stream(actor.organizationId, id);
    await withAudit(actor, (tx) => tx.delete(auditStreams).where(eq(auditStreams.id, s.id)), {
      action: "audit_stream.deleted",
      target: target(s),
      data: { kind: s.kind, destination: streamDestination(s.config), delivered: s.delivered },
    });
    revalidatePath(PAGE);
  });
}

/** "Send test event": one synthetic event straight from here, so a mistake shows now rather than in the worker's log. */
export async function testAuditStream(id: string): Promise<ActionResult<{ ok: boolean; message: string }>> {
  return attempt(async () => {
    const actor = await authorize("manage_organization");
    const s = await stream(actor.organizationId, id);
    const secret = s.secretEnc ? await openSecret(db, s.organizationId, s.secretEnc) : null;
    const sink = createSink({ id: s.id, config: s.config, secret }, {
      fetch: tenantFetch,
      credentials: new CloudCredentials({ allowEnvironment: !isHosted() }),
      // Hosted: a syslog host must resolve to a public address, as in the worker.
      resolveHost: isHosted() ? async (h) => (await resolvePublic(h))[0]!.address : undefined,
      timeoutMs: 10_000,
    });
    const now = new Date();
    let error: string | null = null;
    try {
      await sink.send([testStreamEvent(now, actor)], { objectKey: `${s.config.kind === "s3" || s.config.kind === "gcs" ? `${s.config.prefix ? `${s.config.prefix}/` : ""}` : ""}gustwork-test-${s.id}.jsonl` });
    } catch (e) {
      error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    }
    await audit(actor, { action: "audit_stream.tested", target: target(s), data: { ok: !error, ...(error ? { error } : {}) } });
    revalidatePath(PAGE);
    return error ? { ok: false, message: `The test event failed: ${error}` } : { ok: true, message: `Sent a test event to ${s.name}.` };
  });
}

/** Failed deliveries: "Retry" sends them again at the worker's next tick; "Discard" drops them. */
export async function retryStreamFailures(streamId: string, discard: boolean) {
  return attempt(async () => {
    const actor = await authorize("manage_organization");
    const s = await stream(actor.organizationId, streamId);
    const rows = await db.select({ id: auditStreamFailures.id, ids: auditStreamFailures.eventIds }).from(auditStreamFailures).where(eq(auditStreamFailures.streamId, s.id));
    if (!rows.length) return;
    const ids = rows.map((r) => r.id);
    await withAudit(
      actor,
      (tx) =>
        discard
          ? tx.delete(auditStreamFailures).where(inArray(auditStreamFailures.id, ids))
          : tx.update(auditStreamFailures).set({ retryRequestedAt: new Date() }).where(inArray(auditStreamFailures.id, ids)),
      { action: "audit_stream.redelivered", target: target(s), data: { count: rows.reduce((n, r) => n + r.ids.length, 0), batches: rows.length, discard } },
    );
    revalidatePath(PAGE);
  });
}
