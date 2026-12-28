import "server-only";
import { auditEvent, type AuditActor, type AuditInput, type AuditSource } from "@gustwork/core";
import { auditEvents, teamMembers } from "@gustwork/db";
import { eq, sql } from "drizzle-orm";
import { headers } from "next/headers";
import { clientIpFrom, trustedProxies } from "./client-ip";
import { db } from "./db";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
interface Who {
  id: string;
  name: string;
  organizationId: string;
}

/** The client address, only from proxies listed as trusted (GUSTWORK_TRUSTED_PROXIES, docs/security.md). */
async function clientIp(): Promise<string | null> {
  try {
    const h = await headers();
    return clientIpFrom((name) => h.get(name), trustedProxies(process.env.GUSTWORK_TRUSTED_PROXIES));
  } catch {
    return null; // outside a request
  }
}

const person = (who: Who): AuditActor => ({ id: who.id, name: who.name, kind: "person" });

/**
 * Builds the row. The actor's teams are stored as they are now, so the Team filter
 * keeps finding their events after they leave the team or Gustwork.
 */
async function row(who: Who, input: AuditInput, ip: string | null, q: Tx | typeof db, source: AuditSource = "web") {
  const r = auditEvent(input, { organizationId: who.organizationId, actor: person(who), source, ip });
  const teams = await q.select({ id: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, who.id));
  return { ...r, data: { ...r.data, actorTeamIds: teams.map((t) => t.id) } };
}

/** Records one event. Pass `tx` to make it part of the change it describes; `source` is "sso" for single sign-on. */
export async function audit(who: Who, input: AuditInput, tx?: Tx, source: AuditSource = "web"): Promise<void> {
  const q = tx ?? db;
  await q.insert(auditEvents).values(await row(who, input, await clientIp(), q, source));
}

/**
 * Makes a change and records it in one transaction: either both happen or neither.
 * `event` can be computed from what `write` returned (to name the thing that was created),
 * or be null when nothing changed and there is nothing to record.
 */
export async function withAudit<T>(
  who: Who,
  write: (tx: Tx) => Promise<T>,
  event: AuditInput | ((result: T) => AuditInput | null),
  source: AuditSource = "web",
): Promise<T> {
  const ip = await clientIp();
  return db.transaction(async (tx) => {
    const result = await write(tx);
    const input = typeof event === "function" ? event(result) : event;
    if (!input) return result;
    // Stamped when it is written, not when the transaction began (`now()`): this is the last write
    // before the commit, so a long change (an erasure scanning the whole log) still commits its event
    // inside the audit stream's settle window, and the stream doesn't pass it by.
    await tx.insert(auditEvents).values({ ...(await row(who, input, ip, tx, source)), createdAt: sql`clock_timestamp()` });
    return result;
  });
}

/**
 * For events with no signed-in person behind them: a failed sign-in (actor named by the email or
 * identity tried), or the server itself (setup from the environment).
 */
export async function auditAs(organizationId: string, actor: AuditActor, input: AuditInput, source: AuditSource = "web", tx?: Tx): Promise<void> {
  await (tx ?? db).insert(auditEvents).values(auditEvent(input, { organizationId, actor, source, ip: await clientIp() }));
}

/** The actor for changes an identity provider makes over SCIM: "Okta (SCIM)". */
export const scimActor = (provider: { name: string }): AuditActor => ({ id: null, name: `${provider.name} (SCIM)`, kind: "system" });
