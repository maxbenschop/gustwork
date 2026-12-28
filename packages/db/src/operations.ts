/**
 * Running hosted Gustwork (HALL-54, docs/hosted.md section 6): support access, suspension, export
 * and deletion of an organization.
 *
 * - Support access. An operator reads an organization's data only through `withSupportAccess`,
 *   which needs an open, unexpired grant for that operator and that organization, writes what was
 *   looked at to the organization's audit log, and runs the read on a handle scoped to the
 *   organization, in a read-only transaction unless the grant allows writes.
 * - Suspension and deletion. A suspended organization, or one being deleted, can't be opened and
 *   starts no runs (`organizationBlock`, `runProblem`). An owner asks for deletion; the worker
 *   deletes the organization DELETION_GRACE_DAYS later (`purgeDueOrganizations`), and with it
 *   every row that carries its id (the foreign keys cascade). Snapshots go with the next
 *   `WarmSandboxes.retain`, which drops what belongs to organizations that no longer exist.
 *
 * `system` below is the unscoped system handle: only the operator console and the worker's
 * purge use these functions with it.
 */
import { auditEvent, type AuditActor, type AuditChange, type AuditInput } from "@gustwork/core";
import { and, asc, desc, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { DEFAULT_PLAN, LIMIT_KEYS, LIMIT_LABELS, type LimitKey } from "./limits";
import {
  auditEvents,
  billingPlans,
  organizationPlans,
  comments,
  messages,
  organizations,
  planReviews,
  plans,
  planVersions,
  sessions,
  supportGrants,
  teams,
  users,
  workspaces,
  CURRENT_ORGANIZATION,
  legalHolds,
} from "./schema";
import { destroyOrganizationKeys } from "./keys";
import { orgDb, type BasePool } from "./tenancy";
import { planProblem } from "./trial";

type Db = ReturnType<typeof orgDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** How long after an owner asks before the organization is deleted. Also in migration 0014 (the trigger sets it). */
export const DELETION_GRACE_DAYS = 7;
/** The longest a support grant can be open for. */
export const SUPPORT_GRANT_MAX_HOURS = 72;
export const SUPPORT_GRANT_DEFAULT_HOURS = 4;

/** How an operator appears in an organization's audit log. */
export const operatorActor = (email: string): AuditActor => ({ id: null, name: `Gustwork support (${email})`, kind: "system" });

// ── Suspension and deletion ────────────────────────────────────────────────

export interface OrganizationState {
  suspendedAt: Date | null;
  suspendedReason: string | null;
  deletionRequestedAt: Date | null;
  purgeAfter: Date | null;
}

/** Why nobody can use the organization right now, or null. `state` is its row. */
export function blockMessage(state: OrganizationState | null | undefined): string | null {
  if (!state) return null;
  if (state.deletionRequestedAt) {
    const on = state.purgeAfter ? ` on ${state.purgeAfter.toISOString().slice(0, 10)}` : "";
    return `This organization is being deleted${on}. To stop that, contact Gustwork support before then.`;
  }
  if (state.suspendedAt) return `This organization is suspended${state.suspendedReason ? `: ${state.suspendedReason}` : ""}. Contact Gustwork support.`;
  return null;
}

/** The scoped organization's suspension and deletion state. Pass a scoped handle. */
export async function organizationState(db: Pick<Db, "select">): Promise<OrganizationState | null> {
  const [row] = await db
    .select({ suspendedAt: organizations.suspendedAt, suspendedReason: organizations.suspendedReason, deletionRequestedAt: organizations.deletionRequestedAt, purgeAfter: organizations.purgeAfter })
    .from(organizations)
    .where(eq(organizations.id, CURRENT_ORGANIZATION));
  return row ?? null;
}

/** Why the scoped organization can't be used, or null. */
export async function organizationBlock(db: Pick<Db, "select">): Promise<string | null> {
  return blockMessage(await organizationState(db));
}

/** Why the scoped organization can't start a run: suspended or being deleted, else no trial yet or its plan's sandbox hours used up (hosted). */
export async function runProblem(db: Db, hosted?: boolean): Promise<string | null> {
  return (await organizationBlock(db)) ?? (await planProblem(db, hosted));
}

/**
 * An owner asks to delete their organization. From now on nobody can open it and it starts no
 * runs; the worker deletes it at `purgeAfter`. The database sets both times (migration 0014), so
 * the grace period is the same whatever the caller's clock says. Pass a scoped handle.
 */
export async function requestDeletion(db: Db, organizationId: string, actor: AuditActor & { id: string }): Promise<{ purgeAfter: Date } | null> {
  return db.transaction(async (tx) => {
    // Deleting the organization would delete what a legal hold keeps (gustwork#223): release the holds first.
    const held = await tx.select({ n: sql<number>`count(*)::int` }).from(legalHolds).where(eq(legalHolds.organizationId, organizationId));
    const holds = Number(held[0]?.n ?? 0);
    if (holds) throw new DeletionHeldError(heldOrganizationSentence(holds));
    const [org] = await tx
      .update(organizations)
      .set({ deletionRequestedAt: sql`now()`, deletionRequestedBy: actor.name, purgeAfter: sql`now() + make_interval(days => ${DELETION_GRACE_DAYS})` })
      .where(and(eq(organizations.id, organizationId), isNull(organizations.deletionRequestedAt)))
      .returning({ name: organizations.name, purgeAfter: organizations.purgeAfter });
    if (!org?.purgeAfter) return null;
    await tx.insert(auditEvents).values(
      auditEvent(
        { action: "organization.deletion_requested", target: { type: "organization", id: organizationId, name: org.name }, data: { purgeAfter: org.purgeAfter.toISOString().slice(0, 10) } },
        { organizationId, actor },
      ),
    );
    return { purgeAfter: org.purgeAfter };
  });
}

/** Records an operator's change to an organization in its own audit log, in the same transaction. */
async function operatorAudit(tx: Tx, organizationId: string, operator: string, input: AuditInput) {
  await tx.insert(auditEvents).values(auditEvent(input, { organizationId, actor: operatorActor(operator), source: "system" }));
}

async function orgName(tx: Tx, organizationId: string) {
  const [org] = await tx.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, organizationId));
  return org?.name ?? null;
}

/** Operator console: suspends an organization. Its people can't open it and it starts no runs. */
export async function suspendOrganization(system: Db, organizationId: string, operator: string, reason: string): Promise<boolean> {
  return system.transaction(async (tx) => {
    const name = await orgName(tx, organizationId);
    if (!name) return false;
    await tx.update(organizations).set({ suspendedAt: new Date(), suspendedReason: reason || null }).where(eq(organizations.id, organizationId));
    await operatorAudit(tx, organizationId, operator, { action: "organization.suspended", target: { type: "organization", id: organizationId, name }, data: { reason } });
    return true;
  });
}

/** Operator console: resumes a suspended organization. */
export async function resumeOrganization(system: Db, organizationId: string, operator: string): Promise<boolean> {
  return system.transaction(async (tx) => {
    const name = await orgName(tx, organizationId);
    if (!name) return false;
    await tx.update(organizations).set({ suspendedAt: null, suspendedReason: null }).where(eq(organizations.id, organizationId));
    await operatorAudit(tx, organizationId, operator, { action: "organization.resumed", target: { type: "organization", id: organizationId, name } });
    return true;
  });
}

/** Operator console: undoes a deletion an owner asked for, during the grace period. */
export async function cancelDeletion(system: Db, organizationId: string, operator: string): Promise<boolean> {
  return system.transaction(async (tx) => {
    const [org] = await tx
      .update(organizations)
      .set({ deletionRequestedAt: null, deletionRequestedBy: null, purgeAfter: null })
      .where(and(eq(organizations.id, organizationId), sql`${organizations.deletionRequestedAt} is not null`))
      .returning({ name: organizations.name });
    if (!org) return false;
    await operatorAudit(tx, organizationId, operator, { action: "organization.deletion_cancelled", target: { type: "organization", id: organizationId, name: org.name } });
    return true;
  });
}

// ── Plan and limit overrides (HALL-60) ─────────────────────────────────────

export interface PlanOverview {
  /** The organization's plan: its organization_plans row's, else DEFAULT_PLAN. */
  planId: string;
  planName: string;
  /** Every plan in the catalogue, for the plan picker. */
  plans: { id: string; name: string }[];
  /** Each limit: the plan's value, the operator's override, and what applies (null: no limit). */
  limits: { key: LimitKey; label: string; plan: number | null; override: number | null; effective: number | null }[];
  note: string;
}

/** Operator console: an organization's plan and limits, with the plan's value and the override side by side. */
export async function planOverview(system: Db, organizationId: string): Promise<PlanOverview> {
  const [own] = await system.select().from(organizationPlans).where(eq(organizationPlans.organizationId, organizationId));
  const plans = await system.select().from(billingPlans).orderBy(asc(billingPlans.createdAt), asc(billingPlans.id));
  const planId = own?.planId ?? DEFAULT_PLAN;
  const plan = plans.find((p) => p.id === planId);
  return {
    planId,
    planName: plan?.name ?? planId,
    plans: plans.map((p) => ({ id: p.id, name: p.name })),
    limits: LIMIT_KEYS.map((key) => {
      const fromPlan = plan?.[key] ?? null;
      const override = own?.[key] ?? null;
      return { key, label: LIMIT_LABELS[key], plan: fromPlan, override, effective: override ?? fromPlan };
    }),
    note: own?.note ?? "",
  };
}

export interface PlanChange {
  planId: string;
  /** Every limit's override; null clears it, so the plan's value applies. */
  overrides: Record<LimitKey, number | null>;
  note?: string;
}

/**
 * Operator console: puts an organization on a plan and sets or clears its limit overrides, and
 * writes the old and new values to its audit log. Through the system handle: gustwork_app may only
 * read organization_plans (migration 0016). The worker's next claim and the next seat check read
 * the new row. Returns false when the organization is gone, "unchanged" when nothing differs.
 */
export async function setOrganizationPlan(system: Db, organizationId: string, operator: string, change: PlanChange): Promise<boolean | "unchanged"> {
  for (const key of LIMIT_KEYS) {
    const v = change.overrides[key];
    if (v !== null && !(Number.isSafeInteger(v) && v >= 0)) throw new SupportAccessError(`${LIMIT_LABELS[key]}: give a whole number of 0 or more, or leave it empty for the plan's value.`);
  }
  return system.transaction(async (tx) => {
    const name = await orgName(tx, organizationId);
    if (!name) return false;
    const plans = await tx.select().from(billingPlans);
    const plan = plans.find((p) => p.id === change.planId);
    if (!plan) throw new SupportAccessError(`There is no plan "${change.planId}".`);
    // One change at a time per organization, so the old values in the log are the ones replaced.
    const [own] = await tx.select().from(organizationPlans).where(eq(organizationPlans.organizationId, organizationId)).for("update");
    const oldPlanId = own?.planId ?? DEFAULT_PLAN;
    const planName = (id: string) => plans.find((p) => p.id === id)?.name ?? id;
    const shown = (v: number | null) => (v === null ? null : String(v));
    const changes: AuditChange[] = [];
    if (oldPlanId !== change.planId) changes.push({ field: "Plan", before: planName(oldPlanId), after: plan.name });
    for (const key of LIMIT_KEYS) {
      const before = own?.[key] ?? null;
      const after = change.overrides[key];
      if (before !== after) changes.push({ field: `${LIMIT_LABELS[key]} override`, before: shown(before), after: shown(after) });
    }
    const note = change.note ?? own?.note ?? "";
    if (!changes.length && note === (own?.note ?? "")) return "unchanged";
    const row = { planId: change.planId, ...change.overrides, note, updatedAt: new Date() };
    await tx.insert(organizationPlans).values({ organizationId, ...row }).onConflictDoUpdate({ target: organizationPlans.organizationId, set: row });
    const effective = Object.fromEntries(LIMIT_KEYS.map((k) => [k, change.overrides[k] ?? plan[k] ?? null]));
    await operatorAudit(tx, organizationId, operator, {
      action: "organization.plan_changed",
      target: { type: "organization", id: organizationId, name },
      changes: changes.length ? changes : [{ field: "Note", before: own?.note || null, after: note || null }],
      data: { planId: change.planId, effective, note },
    });
    return true;
  });
}

/**
 * Deletes one organization and everything that carries its id: every tenant table references
 * organizations with ON DELETE CASCADE (tenancy.test.ts keeps that true), and the audit log's
 * append-only guard lets the cascade through. `github_trials` keeps its row with the id cleared,
 * so the same GitHub account can't start a second trial, and `github_installations` too: the App
 * stays installed on GitHub, unclaimed, until an admin of that account claims it again. Returns whether it existed.
 *
 * Its data keys are destroyed first (HALL-53): with a key management service that makes its
 * secrets unreadable in backups too. If that fails, nothing is deleted and the purge tries again.
 */
export async function deleteOrganization(system: Db, organizationId: string): Promise<boolean> {
  await destroyOrganizationKeys(system, organizationId);
  const gone = await system.delete(organizations).where(eq(organizations.id, organizationId)).returning({ id: organizations.id });
  return gone.length > 0;
}

/** Every table with an organization_id column, and how many of its rows carry `organizationId`. Only non-zero counts. */
export async function rowsOf(system: Pick<Db, "execute">, organizationId: string): Promise<Record<string, number>> {
  const { rows: tables } = await system.execute<{ table_name: string }>(sql`
    select table_name from information_schema.columns
     where table_schema = current_schema() and column_name = 'organization_id'
     order by table_name`);
  const out: Record<string, number> = {};
  for (const { table_name } of tables) {
    const { rows } = await system.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(table_name)} where organization_id = ${organizationId}::uuid`);
    const n = Number(rows[0]?.n ?? 0);
    if (n) out[table_name] = n;
  }
  const { rows } = await system.execute<{ n: number }>(sql`select count(*)::int as n from organizations where id = ${organizationId}::uuid`);
  if (Number(rows[0]?.n)) out.organizations = Number(rows[0]!.n);
  return out;
}

/**
 * The worker's daily job: deletes every organization whose grace period has passed, and checks
 * nothing of it is left. Several workers may run it at once; an advisory lock lets one do it.
 */
export async function purgeDueOrganizations(system: Db, now = new Date(), log: (line: string) => void = console.log): Promise<string[]> {
  const due = await system
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(sql`${organizations.deletionRequestedAt} is not null`, lte(organizations.purgeAfter, now)));
  const deleted: string[] = [];
  for (const { id } of due) {
    const done = await system.transaction(async (tx) => {
      const { rows } = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtext('gustwork-org-purge'), hashtext(${id})) as locked`);
      if (!rows[0]?.locked) return false;
      return deleteOrganization(tx as unknown as Db, id);
    });
    if (!done) continue;
    const left = await rowsOf(system, id);
    if (Object.keys(left).length) log(`[organizations] deleted ${id}, but rows are left: ${JSON.stringify(left)}`);
    else log(`[organizations] deleted ${id} and everything that belonged to it`);
    deleted.push(id);
  }
  return deleted;
}

// ── Support access ─────────────────────────────────────────────────────────

export type SupportGrant = typeof supportGrants.$inferSelect;

export interface OpenGrant {
  organizationId: string;
  operator: string;
  caseRef: string;
  reason: string;
  access?: "read" | "write";
  hours?: number;
}

/** Refuses deleting an organization while a legal hold stands. */
export class DeletionHeldError extends Error {}

export const heldOrganizationSentence = (holds: number) =>
  `${holds === 1 ? "A legal hold keeps" : `${holds} legal holds keep`} data in this organization, so it can't be deleted. Release ${holds === 1 ? "it" : "them"} on Admin → Data first.`;

export class SupportAccessError extends Error {
  override name = "SupportAccessError";
}

/** Operator console: opens a grant for one case and writes it to the organization's audit log. */
export async function openSupportGrant(system: Db, g: OpenGrant, now = new Date()): Promise<SupportGrant> {
  const caseRef = g.caseRef.trim();
  const reason = g.reason.trim();
  if (!caseRef) throw new SupportAccessError("Say which support case this is for.");
  if (!reason) throw new SupportAccessError("Say why you need access.");
  const hours = Math.round(g.hours ?? SUPPORT_GRANT_DEFAULT_HOURS);
  if (!(hours >= 1 && hours <= SUPPORT_GRANT_MAX_HOURS)) throw new SupportAccessError(`Access lasts between 1 and ${SUPPORT_GRANT_MAX_HOURS} hours.`);
  const access = g.access ?? "read";
  return system.transaction(async (tx) => {
    const name = await orgName(tx, g.organizationId);
    if (!name) throw new SupportAccessError("No such organization.");
    const expiresAt = new Date(now.getTime() + hours * 3_600_000);
    const [grant] = await tx.insert(supportGrants).values({ organizationId: g.organizationId, operatorEmail: g.operator, caseRef, reason, access, expiresAt }).returning();
    await operatorAudit(tx, g.organizationId, g.operator, {
      action: "support.opened",
      target: { type: "support_grant", id: grant!.id, name: caseRef },
      data: { caseRef, reason, access, expiresAt: expiresAt.toISOString(), hours },
    });
    return grant!;
  });
}

/** Ends a grant early. `by` is the operator's email or the owner's name; audited as `actor`. */
export async function endSupportGrant(db: Db, grantId: string, actor: AuditActor, organizationId: string, now = new Date()): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [grant] = await tx
      .update(supportGrants)
      .set({ endedAt: now, endedBy: actor.name })
      .where(and(eq(supportGrants.id, grantId), eq(supportGrants.organizationId, organizationId), isNull(supportGrants.endedAt), gt(supportGrants.expiresAt, now)))
      .returning();
    if (!grant) return false;
    await tx.insert(auditEvents).values(
      auditEvent({ action: "support.ended", target: { type: "support_grant", id: grant.id, name: grant.caseRef }, data: { caseRef: grant.caseRef, operator: grant.operatorEmail } }, { organizationId, actor }),
    );
    return true;
  });
}

/** The operator's open, unexpired grant on the organization, or null. */
export async function activeGrant(system: Pick<Db, "select">, organizationId: string, operator: string, now = new Date()): Promise<SupportGrant | null> {
  const [grant] = await system
    .select()
    .from(supportGrants)
    .where(and(eq(supportGrants.organizationId, organizationId), eq(supportGrants.operatorEmail, operator), isNull(supportGrants.endedAt), gt(supportGrants.expiresAt, now)))
    .orderBy(desc(supportGrants.expiresAt))
    .limit(1);
  return grant ?? null;
}

/** An organization's grants, newest first: the operator console's list, and Admin → Organization. */
export async function grantsOf(db: Pick<Db, "select">, organizationId: string, limit = 50): Promise<SupportGrant[]> {
  return db.select().from(supportGrants).where(eq(supportGrants.organizationId, organizationId)).orderBy(desc(supportGrants.createdAt)).limit(limit);
}

/**
 * The only way an operator reads (or, with a write grant, changes) an organization's data. Needs
 * an open, unexpired grant for this operator; writes `what` to the organization's audit log; then
 * runs `fn` on a handle scoped to the organization (row-level security applies), in a read-only
 * transaction unless the grant is for writing. Throws SupportAccessError without a grant.
 *
 * `base` is the pool the scoped handle uses (DATABASE_URL, as gustwork_app on hosted); tests pass PGlite.
 */
export async function withSupportAccess<T>(
  system: Db,
  req: { organizationId: string; operator: string; what: string; write?: boolean; base?: BasePool; now?: Date },
  fn: (tx: Tx, grant: SupportGrant) => Promise<T>,
): Promise<T> {
  const grant = await activeGrant(system, req.organizationId, req.operator, req.now);
  if (!grant) throw new SupportAccessError("You need an open support grant for this organization. Open one for a support case first.");
  if (req.write && grant.access !== "write") throw new SupportAccessError("This grant is read-only. Changing anything needs a grant for writing.");
  await system.insert(auditEvents).values(
    auditEvent(
      { action: "support.viewed", target: { type: "support_grant", id: grant.id, name: grant.caseRef }, data: { what: req.what, caseRef: grant.caseRef, access: grant.access } },
      { organizationId: req.organizationId, actor: operatorActor(req.operator), source: "system" },
    ),
  );
  const scoped = req.base ? orgDb(req.organizationId, req.base) : orgDb(req.organizationId);
  return scoped.transaction((tx) => fn(tx, grant), { accessMode: req.write ? "read write" : "read only" });
}

// ── Export ─────────────────────────────────────────────────────────────────

/** What "Export organization" downloads: plans, sessions and the audit log, as JSON. */
export interface OrganizationExport {
  format: "gustwork-organization-export";
  version: 1;
  exportedAt: string;
  organization: { id: string; name: string; slug: string | null; region: string | null; createdAt: Date };
  people: { id: string; name: string; email: string; role: string }[];
  teams: { id: string; name: string }[];
  workspaces: { id: string; name: string; repo: string; baseBranch: string; createdAt: Date }[];
  sessions: (typeof sessions.$inferSelect & { messages: (typeof messages.$inferSelect)[] })[];
  plans: (typeof plans.$inferSelect & {
    versions: (typeof planVersions.$inferSelect & { reviews: (typeof planReviews.$inferSelect)[]; comments: (typeof comments.$inferSelect)[] })[];
  })[];
  auditLog: (typeof auditEvents.$inferSelect)[];
}

const groupBy = <T, K>(rows: T[], key: (r: T) => K) => {
  const out = new Map<K, T[]>();
  for (const r of rows) out.set(key(r), [...(out.get(key(r)) ?? []), r]);
  return out;
};

/** Builds the export. Pass a scoped handle, not a transaction (it reads side by side): row-level security keeps it to that organization. */
export async function exportOrganization(db: Db, organizationId: string, now = new Date()): Promise<OrganizationExport> {
  const [org] = await db.select().from(organizations).where(eq(organizations.id, organizationId));
  if (!org) throw new Error("No such organization");
  const [people, teamRows, wsRows, sessionRows, messageRows, planRows, versionRows, reviewRows, commentRows, auditRows] = await Promise.all([
    db.select({ id: users.id, name: users.name, email: users.email, role: users.role }).from(users).where(eq(users.organizationId, organizationId)).orderBy(asc(users.createdAt)),
    db.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.organizationId, organizationId)).orderBy(asc(teams.name)),
    db.select({ id: workspaces.id, name: workspaces.name, repo: workspaces.repo, baseBranch: workspaces.baseBranch, createdAt: workspaces.createdAt }).from(workspaces).where(eq(workspaces.organizationId, organizationId)).orderBy(asc(workspaces.createdAt)),
    db.select().from(sessions).where(eq(sessions.organizationId, organizationId)).orderBy(asc(sessions.createdAt)),
    db.select().from(messages).where(eq(messages.organizationId, organizationId)).orderBy(asc(messages.createdAt)),
    db.select().from(plans).where(eq(plans.organizationId, organizationId)).orderBy(asc(plans.createdAt)),
    db.select().from(planVersions).where(eq(planVersions.organizationId, organizationId)).orderBy(asc(planVersions.version)),
    db.select().from(planReviews).where(eq(planReviews.organizationId, organizationId)),
    db.select().from(comments).where(eq(comments.organizationId, organizationId)).orderBy(asc(comments.createdAt)),
    db.select().from(auditEvents).where(eq(auditEvents.organizationId, organizationId)).orderBy(asc(auditEvents.createdAt)),
  ]);
  const msgs = groupBy(messageRows, (m) => m.sessionId);
  const versions = groupBy(versionRows, (v) => v.planId);
  const reviews = groupBy(reviewRows, (r) => r.planVersionId);
  const notes = groupBy(commentRows, (c) => c.planVersionId);
  return {
    format: "gustwork-organization-export",
    version: 1,
    exportedAt: now.toISOString(),
    organization: { id: org.id, name: org.name, slug: org.slug, region: org.region, createdAt: org.createdAt },
    people,
    teams: teamRows,
    workspaces: wsRows,
    sessions: sessionRows.map((s) => ({ ...s, messages: msgs.get(s.id) ?? [] })),
    plans: planRows.map((p) => ({ ...p, versions: (versions.get(p.id) ?? []).map((v) => ({ ...v, reviews: reviews.get(v.id) ?? [], comments: notes.get(v.id) ?? [] })) })),
    auditLog: auditRows,
  };
}
