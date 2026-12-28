/**
 * HALL-54: support access, suspension, export and deletion of a hosted organization. On PGlite
 * with the real migrations; the organization's own people connect as gustwork_app (row-level
 * security applies), the operator console and the worker's purge as the superuser (system handle).
 */
import { createHash } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  activeGrant,
  blockMessage,
  cancelDeletion,
  DELETION_GRACE_DAYS,
  endSupportGrant,
  exportOrganization,
  openSupportGrant,
  organizationBlock,
  purgeDueOrganizations,
  requestDeletion,
  DeletionHeldError,
  resumeOrganization,
  rowsOf,
  runProblem,
  SupportAccessError,
  suspendOrganization,
  withSupportAccess,
} from "../src/operations";
import * as s from "../src/schema";
import { scopedDb } from "../src/tenancy";
import { migratedPglite, pglitePool, pgliteSystemDb } from "../src/testing";
import type { Db } from "../src/index";

const hash = (t: string) => createHash("sha256").update(t).digest("hex");

async function failsWith(p: PromiseLike<unknown>, re: RegExp) {
  const err = await Promise.resolve(p).then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, `expected a failure matching ${re}`).not.toBeNull();
  expect(`${err!.message} ${err!.cause?.message ?? ""}`).toMatch(re);
}

/** A bit of everything an organization has, across as many tables as are easy to fill. */
async function seed(system: Db, name: string, slug: string) {
  const [org] = await system.insert(s.organizations).values({ name, slug, setupCompletedAt: new Date() }).returning();
  const o = org!.id;
  const [owner] = await system.insert(s.users).values({ organizationId: o, name: `${name} Owner`, email: `owner@${slug}.com`, role: "owner" }).returning();
  const [member] = await system.insert(s.users).values({ organizationId: o, name: `${name} Member`, email: `member@${slug}.com`, role: "member" }).returning();
  const [team] = await system.insert(s.teams).values({ organizationId: o, name: `${name} Team` }).returning();
  await system.insert(s.teamMembers).values({ organizationId: o, teamId: team!.id, userId: member!.id });
  await system.insert(s.roles).values({ organizationId: o, name: `${name} Role`, basedOn: "member", permissions: [] });
  await system.insert(s.invitations).values({ organizationId: o, email: `new@${slug}.com`, tokenHash: hash(`${name}-invite`), expiresAt: new Date(Date.now() + 86_400_000) });
  const [provider] = await system.insert(s.providers).values({ organizationId: o, name: `${name} Models`, protocol: "anthropic", baseUrl: `https://${slug}.example`, models: ["m"] }).returning();
  await system.insert(s.mcpServers).values({ organizationId: o, name: `${slug}-tools`, url: `https://${slug}.example/mcp` });
  await system.insert(s.environments).values({ organizationId: o, name: `${slug}-env`, image: `${slug}/image` });
  const [workspace] = await system.insert(s.workspaces).values({ organizationId: o, name: `${name} Workspace`, repo: `${slug}/api` }).returning();
  const [docSource] = await system.insert(s.docSources).values({ organizationId: o, workspaceId: workspace!.id, kind: "github", name: `${name} Docs`, config: { repo: `${slug}/docs`, ref: "main", paths: ["docs"] } as never }).returning();
  await system.insert(s.docPages).values({ organizationId: o, sourceId: docSource!.id, uri: `${slug}/page`, title: `${name} page`, url: `https://${slug}.example/page`, content: `${name} docs` });
  const [codeRepo] = await system.insert(s.codeRepos).values({ organizationId: o, repo: `${slug}/api` }).returning();
  await system.insert(s.codeFiles).values({ organizationId: o, repoId: codeRepo!.id, path: "a.ts", lang: "ts", size: 8, content: `// ${name}` } as never);
  const [session] = await system.insert(s.sessions).values({ organizationId: o, workspaceId: workspace!.id, title: `${name} session`, createdBy: owner!.id }).returning();
  await system.insert(s.messages).values({ organizationId: o, sessionId: session!.id, role: "user", content: `${name} message`, authorId: owner!.id });
  const [plan] = await system.insert(s.plans).values({ organizationId: o, sessionId: session!.id, title: `${name} plan` }).returning();
  const [planVersion] = await system.insert(s.planVersions).values({ organizationId: o, planId: plan!.id, version: 1, content: `# ${name} plan`, createdBy: owner!.id }).returning();
  await system.insert(s.planReviews).values({ organizationId: o, planVersionId: planVersion!.id, reviewerId: member!.id, reviewerName: `${name} Member` });
  await system.insert(s.comments).values({ organizationId: o, planVersionId: planVersion!.id, quote: `${name} quote`, body: `${name} comment`, authorId: owner!.id });
  const [run] = await system.insert(s.runs).values({ organizationId: o, workspaceId: workspace!.id, sessionId: session!.id, planVersionId: planVersion!.id, blueprint: "implement-stack", model: "m", harness: "auto", providerId: provider!.id, status: "succeeded", createdBy: owner!.id }).returning();
  await system.insert(s.runEvents).values({ organizationId: o, runId: run!.id, event: { type: "log", message: `${name} log` } });
  await system.insert(s.pullRequests).values({ organizationId: o, runId: run!.id, workspaceId: workspace!.id, repo: `${slug}/api`, number: 7, url: `https://github.com/${slug}/api/pull/7`, title: `${name} PR`, base: "main", head: `gustwork/${slug}` });
  await system.insert(s.budgets).values({ organizationId: o, scope: "provider", providerId: provider!.id, amountUsd: 100 });
  await system.insert(s.notifications).values({ organizationId: o, userId: owner!.id, event: "run_done", tier: "updates", groupKey: `${slug}-g`, workspaceId: workspace!.id, sessionId: session!.id, title: `${name} notice`, latest: `${name} latest`, href: "/" });
  await system.insert(s.apiTokens).values({ organizationId: o, userId: owner!.id, name: `${name} token`, tokenHash: hash(`${name}-token`) });
  await system.insert(s.authSessions).values({ organizationId: o, userId: owner!.id, tokenHash: hash(`${name}-session`), expiresAt: new Date(Date.now() + 86_400_000) });
  await system.insert(s.auditEvents).values({ organizationId: o, action: "member.added", category: "people", summary: `Added ${name} Member`, actorName: `${name} Owner`, actorKind: "person" });
  await system.execute(sql`insert into github_trials (github_user_id, github_login, organization_id) values (${slug.length * 1000 + slug.charCodeAt(0)}, ${slug}, ${o})`);
  return { org: o, owner: owner!.id, ownerName: `${name} Owner`, run: run!.id };
}

describe("hosted operations (Postgres)", { timeout: 120_000 }, () => {
  let pg: PGlite;
  let system: Db;
  const as = (org: string | null) => scopedDb(pglitePool(pg), () => org) as unknown as Db;
  let acme: Awaited<ReturnType<typeof seed>>;
  let globex: Awaited<ReturnType<typeof seed>>;
  const operator = "ops@gustwork.example";

  beforeAll(async () => {
    pg = await migratedPglite();
    system = pgliteSystemDb(pg);
    acme = await seed(system, "Acme", "acme");
    globex = await seed(system, "Globex", "globex");
  });

  describe("support access", () => {
    it("an operator reads nothing without an open grant", async () => {
      await expect(withSupportAccess(system, { organizationId: acme.org, operator, what: "runs", base: pglitePool(pg) }, async (tx) => tx.select().from(s.runs))).rejects.toBeInstanceOf(SupportAccessError);
    });

    it("a grant opens access for one operator and one organization, and is in that organization's audit log", async () => {
      const grant = await openSupportGrant(system, { organizationId: acme.org, operator, caseRef: "CASE-1", reason: "Runs fail to start" });
      expect(grant).toMatchObject({ access: "read", endedAt: null });
      const rows = await withSupportAccess(system, { organizationId: acme.org, operator, what: "runs", base: pglitePool(pg) }, async (tx) => tx.select({ id: s.runs.id }).from(s.runs));
      // Scoped to Acme: Globex's run isn't there, even with no where clause.
      expect(rows.map((r) => r.id)).toEqual([acme.run]);

      // The owner sees it: as Acme, through row-level security, not the system handle.
      const log = await as(acme.org).select().from(s.auditEvents).where(eq(s.auditEvents.organizationId, acme.org));
      const opened = log.find((e) => e.action === "support.opened");
      expect(opened).toMatchObject({ actorKind: "system", actorName: `Gustwork support (${operator})`, targetId: grant.id });
      expect(opened!.summary).toMatch(/read-only support access .* for case CASE-1/);
      expect(log.find((e) => e.action === "support.viewed")).toMatchObject({ data: expect.objectContaining({ what: "runs", caseRef: "CASE-1" }) });
      expect(await as(acme.org).select().from(s.supportGrants)).toHaveLength(1);
      // Nothing of it in Globex's log, and Globex can't see Acme's grant.
      const other = await as(globex.org).select().from(s.auditEvents);
      expect(other.filter((e) => e.action.startsWith("support."))).toEqual([]);
      expect(await as(globex.org).select().from(s.supportGrants)).toEqual([]);

      // Another operator, or another organization, still needs a grant of its own.
      await expect(withSupportAccess(system, { organizationId: acme.org, operator: "someone@gustwork.example", what: "runs", base: pglitePool(pg) }, async () => 1)).rejects.toBeInstanceOf(SupportAccessError);
      await expect(withSupportAccess(system, { organizationId: globex.org, operator, what: "runs", base: pglitePool(pg) }, async () => 1)).rejects.toBeInstanceOf(SupportAccessError);
    });

    it("is read-only by default: a write in the read is refused by the database", async () => {
      await failsWith(
        withSupportAccess(system, { organizationId: acme.org, operator, what: "a run", base: pglitePool(pg) }, async (tx) => tx.update(s.runs).set({ status: "cancelled" }).where(eq(s.runs.id, acme.run))),
        /read-only transaction/,
      );
      await expect(withSupportAccess(system, { organizationId: acme.org, operator, what: "a run", write: true, base: pglitePool(pg) }, async () => 1)).rejects.toThrow(/read-only/);
    });

    it("a grant expires", async () => {
      const later = new Date(Date.now() + 5 * 3_600_000);
      expect(await activeGrant(system, acme.org, operator)).not.toBeNull();
      expect(await activeGrant(system, acme.org, operator, later)).toBeNull();
      await expect(withSupportAccess(system, { organizationId: acme.org, operator, what: "runs", base: pglitePool(pg), now: later }, async () => 1)).rejects.toBeInstanceOf(SupportAccessError);
    });

    it("an owner can end a grant early, and can't open, extend or widen one", async () => {
      const grant = (await activeGrant(system, acme.org, operator))!;
      // gustwork_app may only end a grant (column rights, migration 0014).
      await failsWith(as(acme.org).update(s.supportGrants).set({ expiresAt: new Date(Date.now() + 1e10) }).where(eq(s.supportGrants.id, grant.id)), /permission denied/);
      await failsWith(as(acme.org).update(s.supportGrants).set({ access: "write" }).where(eq(s.supportGrants.id, grant.id)), /permission denied/);
      await failsWith(as(acme.org).insert(s.supportGrants).values({ operatorEmail: "x@y", caseRef: "x", reason: "x", expiresAt: new Date(Date.now() + 1e7) }), /permission denied/);
      // Globex can't end Acme's grant.
      expect(await endSupportGrant(as(globex.org), grant.id, { id: globex.owner, name: globex.ownerName, kind: "person" }, globex.org)).toBe(false);
      expect(await endSupportGrant(as(acme.org), grant.id, { id: acme.owner, name: acme.ownerName, kind: "person" }, acme.org)).toBe(true);
      expect(await activeGrant(system, acme.org, operator)).toBeNull();
      const ended = await as(acme.org).select().from(s.auditEvents).where(eq(s.auditEvents.action, "support.ended"));
      expect(ended).toHaveLength(1);
    });

    it("refuses a grant without a case or reason, or longer than allowed", async () => {
      await expect(openSupportGrant(system, { organizationId: acme.org, operator, caseRef: " ", reason: "x" })).rejects.toThrow(/case/);
      await expect(openSupportGrant(system, { organizationId: acme.org, operator, caseRef: "C", reason: "" })).rejects.toThrow(/why/);
      await expect(openSupportGrant(system, { organizationId: acme.org, operator, caseRef: "C", reason: "x", hours: 1000 })).rejects.toThrow(/hours/);
    });
  });

  describe("suspension", () => {
    it("blocks the organization and its runs until resumed; its people can't lift it", async () => {
      expect(await organizationBlock(as(acme.org))).toBeNull();
      expect(await suspendOrganization(system, acme.org, operator, "Unpaid invoice")).toBe(true);
      expect(await organizationBlock(as(acme.org))).toMatch(/suspended: Unpaid invoice/);
      expect(await runProblem(as(acme.org), true)).toMatch(/suspended/);
      await failsWith(as(acme.org).update(s.organizations).set({ suspendedAt: null }).where(eq(s.organizations.id, acme.org)), /only Gustwork support/);
      expect(await organizationBlock(as(globex.org))).toBeNull();
      expect(await resumeOrganization(system, acme.org, operator)).toBe(true);
      expect(await organizationBlock(as(acme.org))).toBeNull();
      const log = await as(acme.org).select({ action: s.auditEvents.action }).from(s.auditEvents);
      expect(log.map((e) => e.action)).toEqual(expect.arrayContaining(["organization.suspended", "organization.resumed"]));
    });
  });

  describe("export", () => {
    it("has the organization's plans, sessions and audit log, and nothing of another's", async () => {
      const out = await exportOrganization(as(acme.org), acme.org);
      expect(out.organization).toMatchObject({ id: acme.org, name: "Acme" });
      expect(out.plans).toHaveLength(1);
      expect(out.plans[0]!.versions[0]).toMatchObject({ content: "# Acme plan", comments: [expect.objectContaining({ body: "Acme comment" })], reviews: [expect.anything()] });
      expect(out.sessions[0]).toMatchObject({ title: "Acme session", messages: [expect.objectContaining({ content: "Acme message" })] });
      expect(out.auditLog.length).toBeGreaterThan(0);
      expect(JSON.stringify(out)).not.toMatch(/Globex/);
      // Through a handle scoped to Globex, Acme's export finds nothing.
      await expect(exportOrganization(as(globex.org), acme.org)).rejects.toThrow(/No such organization/);
    });
  });

  describe("deletion", () => {
    it("an owner's request blocks the organization; the database sets the grace period; only support can undo it", async () => {
      const before = Date.now();
      const r = await requestDeletion(as(acme.org), acme.org, { id: acme.owner, name: acme.ownerName, kind: "person" });
      expect(r!.purgeAfter.getTime()).toBeGreaterThanOrEqual(before + DELETION_GRACE_DAYS * 86_400_000 - 60_000);
      expect(await organizationBlock(as(acme.org))).toMatch(/being deleted/);
      // Asking again changes nothing; the owner can't push the date or cancel.
      expect(await requestDeletion(as(acme.org), acme.org, { id: acme.owner, name: acme.ownerName, kind: "person" })).toBeNull();
      await failsWith(as(acme.org).update(s.organizations).set({ deletionRequestedAt: null }).where(eq(s.organizations.id, acme.org)), /only Gustwork support/);
      await failsWith(as(acme.org).update(s.organizations).set({ purgeAfter: new Date(Date.now() + 1e11) }).where(eq(s.organizations.id, acme.org)), /only Gustwork support/);
      // Support can, and it's in the log.
      expect(await cancelDeletion(system, acme.org, operator)).toBe(true);
      expect(await organizationBlock(as(acme.org))).toBeNull();
      expect(blockMessage(null)).toBeNull();
    });

    it("is refused while a legal hold stands, and allowed once it is released (gustwork#223)", async () => {
      const [hold] = await system.insert(s.legalHolds).values({ organizationId: acme.org, kind: "person", targetId: acme.owner, targetName: acme.ownerName, reason: "Case 12", placedBy: acme.owner, placedByName: acme.ownerName }).returning();
      const refused = await requestDeletion(as(acme.org), acme.org, { id: acme.owner, name: acme.ownerName, kind: "person" }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(DeletionHeldError);
      expect((refused as Error).message).toBe("A legal hold keeps data in this organization, so it can't be deleted. Release it on Admin → Data first.");
      expect(await organizationBlock(as(acme.org))).toBeNull();
      await system.delete(s.legalHolds).where(eq(s.legalHolds.id, hold!.id));
      expect(await requestDeletion(as(acme.org), acme.org, { id: acme.owner, name: acme.ownerName, kind: "person" })).not.toBeNull();
      expect(await cancelDeletion(system, acme.org, operator)).toBe(true);
    });

    it("after deletion no row with that organization_id remains in any table", async () => {
      const before = await rowsOf(system, acme.org);
      // The seed reaches many tables, including the append-only audit log and support grants.
      expect(Object.keys(before).length).toBeGreaterThan(25);
      expect(before).toMatchObject({ audit_events: expect.any(Number), support_grants: expect.any(Number), runs: 1, organizations: 1 });
      const globexBefore = await rowsOf(system, globex.org);

      await requestDeletion(as(acme.org), acme.org, { id: acme.owner, name: acme.ownerName, kind: "person" });
      // Not yet due.
      expect(await purgeDueOrganizations(system, new Date(), () => {})).toEqual([]);
      const lines: string[] = [];
      const due = new Date(Date.now() + (DELETION_GRACE_DAYS + 1) * 86_400_000);
      expect(await purgeDueOrganizations(system, due, (l) => lines.push(l))).toEqual([acme.org]);
      expect(lines.join("\n")).toMatch(/everything that belonged to it/);

      expect(await rowsOf(system, acme.org)).toEqual({});
      // The trial record outlives the organization, without its id, so the account stays used.
      const { rows } = await system.execute<{ n: number }>(sql`select count(*)::int as n from github_trials where github_login = 'acme' and organization_id is null`);
      expect(Number(rows[0]!.n)).toBe(1);
      // Globex is untouched.
      expect(await rowsOf(system, globex.org)).toEqual(globexBefore);
    });

    it("every organization_id column is a foreign key that is deleted (or cleared) with its organization", async () => {
      // What makes the test above hold for tables the seed doesn't fill.
      const { rows } = await pg.query<{ table: string; action: string | null }>(`
        select k.table_name as table,
          (select c.confdeltype::text from pg_constraint c
             join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
            where c.contype = 'f' and c.conrelid = (quote_ident(k.table_name))::regclass and c.confrelid = 'organizations'::regclass
              and a.attname = 'organization_id' limit 1) as action
        from information_schema.columns k where k.table_schema = 'public' and k.column_name = 'organization_id'`);
      expect(rows.length).toBeGreaterThan(50);
      // c: cascade; n: set null (github_trials, which outlives the organization on purpose, and
      // github_installations, whose installations stay on GitHub and become unclaimed).
      const wrong = rows.filter((r) => !(r.action === "c" || (["github_trials", "github_installations"].includes(r.table) && r.action === "n")));
      expect(wrong).toEqual([]);
    });
  });
});
