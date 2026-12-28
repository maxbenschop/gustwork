"use server";

import { HOLD_KIND_LABEL, HOLD_KINDS, MAX_REDACTION_PATTERNS, RETENTION_INFO, RETENTION_KINDS, effectiveRetention, parseHoldReason, parseRetentionDays, redactionPatternProblem, retentionLabel, sessionIdFrom, type HoldKind, type RetentionSettings } from "@gustwork/core";
import { erasePersonalData, ErasureError, erasureEvent, legalHolds, organizations, sessions, users, workspaces } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { withAudit } from "@/lib/audit";
import { authorize } from "@/lib/auth";
import { isUuid } from "@/lib/access";
import { db } from "@/lib/db";
import { attempt, UserError } from "@/lib/result";

/**
 * Admin → Data (HALL-68, docs/data.md): how long each kind of data is kept, whether model call
 * bodies are kept at all, what is redacted, erasing a removed person's personal data, and legal
 * holds (gustwork#223). Owner only (manage_organization): these decide what the organization can
 * later prove or recover.
 * Every change is audited.
 */

const PAGE = "/admin/data";

async function org(id: string) {
  const [o] = await db.select().from(organizations).where(eq(organizations.id, id));
  if (!o) throw new Error("organization not found");
  return o;
}
const target = (o: { id: string; name: string }) => ({ type: "organization", id: o.id, name: o.name });

export async function setRetention(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_organization");
    const o = await org(actor.organizationId);
    const next: RetentionSettings = {};
    for (const kind of RETENTION_KINDS) {
      try {
        next[kind] = parseRetentionDays(String(fd.get(kind) ?? ""));
      } catch (e) {
        throw new UserError(`${RETENTION_INFO[kind].label}: ${(e as Error).message}`, kind);
      }
    }
    const before = effectiveRetention(o.retention);
    const after = effectiveRetention(next);
    // Whether business units and workspaces may keep data longer than the organization (gustwork#223).
    const longer = fd.get("scopesLonger") === "on";
    const onOff = (b: boolean) => (b ? "On" : "Off");
    const changes = [
      ...RETENTION_KINDS.filter((k) => before[k] !== after[k]).map((k) => ({ field: RETENTION_INFO[k].label, before: retentionLabel(before[k]), after: retentionLabel(after[k]) })),
      ...((o.retentionScopesLonger ?? false) !== longer ? [{ field: "Units and workspaces may keep data longer", before: onOff(!longer), after: onOff(longer) }] : []),
    ];
    if (!changes.length) return;
    await withAudit(actor, (tx) => tx.update(organizations).set({ retention: next, retentionScopesLonger: longer }).where(eq(organizations.id, o.id)), {
      action: "retention.changed",
      target: target(o),
      changes,
      data: { retention: after, scopesLonger: longer },
    });
    revalidatePath(PAGE);
  });
}

/** One pattern per line; empty lines are dropped. */
const patternsFrom = (raw: string) =>
  raw
    .split(/\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);

export async function setDataSettings(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_organization");
    const o = await org(actor.organizationId);
    const patterns = patternsFrom(String(fd.get("patterns") ?? ""));
    const problem = redactionPatternProblem(patterns);
    if (problem) throw new UserError(problem, "patterns");
    const storeModelCallBodies = fd.get("storeModelCallBodies") === "on";
    const cardNumbers = fd.get("cardNumbers") === "on";
    const onOff = (b: boolean) => (b ? "On" : "Off");
    const changes = [
      { field: "Store model call bodies", before: onOff(o.storeModelCallBodies), after: onOff(storeModelCallBodies) },
      { field: "Redact card numbers", before: onOff(o.redaction.cardNumbers ?? false), after: onOff(cardNumbers) },
      { field: "Redaction patterns", before: `${o.redaction.patterns?.length ?? 0} of ${MAX_REDACTION_PATTERNS}`, after: `${patterns.length} of ${MAX_REDACTION_PATTERNS}` },
    ].filter((c) => c.before !== c.after || (c.field === "Redaction patterns" && JSON.stringify(o.redaction.patterns ?? []) !== JSON.stringify(patterns)));
    if (!changes.length) return;
    await withAudit(actor, (tx) => tx.update(organizations).set({ storeModelCallBodies, redaction: { cardNumbers, patterns } }).where(eq(organizations.id, o.id)), {
      action: "data.settings_changed",
      target: target(o),
      changes,
      // The patterns themselves: an admin reviewing the log should see what is being hidden.
      data: { patterns },
    });
    revalidatePath(PAGE);
  });
}

/**
 * Erases a removed person's personal data (docs/data.md "Erasure requests"). Recorded as
 * `person.data_erased` in the same transaction as the erasure itself.
 */
export async function erasePerson(userId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_organization");
    if (userId === actor.id) throw new Error("You can't erase your own data.");
    const content = fd.get("content") === "on";
    try {
      await withAudit(
        actor,
        (tx) => erasePersonalData(tx, actor.organizationId, userId, { content }),
        (r) => erasureEvent(userId, r, content),
      );
    } catch (e) {
      if (e instanceof ErasureError) throw new Error(e.message);
      throw e;
    }
    revalidatePath("/admin/people");
    revalidatePath(`/admin/people/members/${userId}`);
  });
}

// ── Legal holds (gustwork#223, docs/data.md "Legal holds") ──────────────────

/** The workspace, session or person a hold form names, with the name it has now. */
async function holdTarget(kind: HoldKind, fd: FormData): Promise<{ id: string; name: string }> {
  if (kind === "session") {
    const id = sessionIdFrom(String(fd.get("session") ?? ""));
    const [s] = id && isUuid(id) ? await db.select({ id: sessions.id, name: sessions.title }).from(sessions).where(eq(sessions.id, id)) : [];
    if (!s) throw new UserError("Paste a session's link or ID from this organization.", "session");
    return s;
  }
  if (kind === "workspace") {
    const id = String(fd.get("workspaceId") ?? "");
    const [w] = isUuid(id) ? await db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(eq(workspaces.id, id)) : [];
    if (!w) throw new UserError("Choose a workspace.", "workspaceId");
    return w;
  }
  const id = String(fd.get("userId") ?? "");
  const [u] = isUuid(id) ? await db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, id)) : [];
  if (!u) throw new UserError("Choose a person.", "userId");
  return u;
}

/**
 * Places a legal hold: what it covers is skipped by the nightly purge and can't be deleted (a
 * session, a workspace) or erased (a person) until an owner releases it. Audited with the reason.
 */
export async function placeLegalHold(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_organization");
    const kind = String(fd.get("kind") ?? "") as HoldKind;
    if (!HOLD_KINDS.includes(kind)) throw new UserError("Choose what to hold.", "kind");
    const t = await holdTarget(kind, fd);
    let reason: string;
    try {
      reason = parseHoldReason(String(fd.get("reason") ?? ""));
    } catch (e) {
      throw new UserError((e as Error).message, "reason");
    }
    await withAudit(
      actor,
      async (tx) => {
        const [placed] = await tx.insert(legalHolds).values({ kind, targetId: t.id, targetName: t.name, reason, placedBy: actor.id, placedByName: actor.name }).onConflictDoNothing().returning({ id: legalHolds.id });
        if (!placed) throw new UserError(`${t.name} is already on legal hold.`, kind === "session" ? "session" : kind === "workspace" ? "workspaceId" : "userId");
      },
      {
        action: "legal_hold.placed",
        target: { type: kind, id: t.id, name: t.name },
        data: { kind, kindLabel: HOLD_KIND_LABEL[kind], reason },
      },
    );
    revalidatePath(PAGE);
  });
}

/** Releases a legal hold: from the next purge on, what it covered follows retention again. */
export async function releaseLegalHold(holdId: string, _fd?: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_organization");
    const [h] = isUuid(holdId) ? await db.select().from(legalHolds).where(eq(legalHolds.id, holdId)) : [];
    if (!h) throw new Error("legal hold not found");
    await withAudit(actor, (tx) => tx.delete(legalHolds).where(eq(legalHolds.id, h.id)), {
      action: "legal_hold.released",
      target: { type: h.kind, id: h.targetId, name: h.targetName },
      data: { kind: h.kind, reason: h.reason, placedBy: h.placedByName, placedAt: h.createdAt },
    });
    revalidatePath(PAGE);
  });
}
