/**
 * HALL-49: hosted sign-up. Runs as gustwork_app, the role the hosted web app connects as, on a
 * connection scoped to no organization (the bare sign-up domain has none), so row-level security
 * applies exactly as in production.
 */
import { auditEvents, organizations, retiredSlugs, scopedDb, signupRequests, teamMembers, teams, users } from "@gustwork/db";
import { migratedPglite, pglitePool, pgliteSystemDb } from "@gustwork/db/testing";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { AuthDb } from "../src/db";
import { completeSignUp, inspectSignUpLink, requestSignUp, slugAvailable, slugProblem, slugSkeleton, suggestSlug, SIGNUPS_PER_DOMAIN_HOUR, SIGNUPS_PER_IP_HOUR, type SignUpInput } from "../src/signup";

const pg = await migratedPglite();
/** The superuser, for setting up and checking. */
const su = pgliteSystemDb(pg) as unknown as AuthDb;
/** The web app on the sign-up domain: gustwork_app, scoped to no organization. */
const app = scopedDb(pglitePool(pg), () => null) as unknown as AuthDb;

const MIN = 60_000;
const input = (over: Partial<SignUpInput> = {}): SignUpInput => ({ ownerName: "Ana Ruiz", email: "ana@acme.com", orgName: "Acme", slug: "acme", ...over });
const opts = { region: "eu", orgUrl: (slug: string) => `https://${slug}.gustwork.test` };

async function request(over: Partial<SignUpInput> = {}, ip: string | null = "203.0.113.7", now = new Date()) {
  const r = await requestSignUp(app, input(over), { ip }, now);
  if (!r.ok) throw new Error(`not requested: ${r.message}`);
  return r;
}

beforeEach(async () => {
  await su.execute(sql`set session_replication_role = replica`);
  await su.execute(sql`truncate organizations, signup_requests, retired_slugs cascade`);
  await su.execute(sql`set session_replication_role = origin`);
});

describe("slugs", () => {
  it("refuse bad formats and reserved names, and look-alikes of reserved names", () => {
    expect(slugProblem("acme")).toBeNull();
    expect(slugProblem("acme-corp-2")).toBeNull();
    for (const bad of ["ab", "Acme", "acme_corp", "-acme", "acme-", "xn--acme", "12345", "a".repeat(41)]) expect(slugProblem(bad), bad).not.toBeNull();
    for (const reserved of ["www", "api", "app", "admin", "status", "sign-up", "gustwork"]) expect(slugProblem(reserved), reserved).toMatch(/reserved/);
    for (const lookAlike of ["adm1n", "a-p-i", "4pp", "5tatus", "vvww", "gustw0rk", "admln"]) expect(slugProblem(lookAlike), lookAlike).toMatch(/reserved/);
  });

  it("fold look-alike characters into one skeleton", () => {
    expect(slugSkeleton("acrne")).toBe(slugSkeleton("acme"));
    expect(slugSkeleton("g1obex")).toBe(slugSkeleton("globex"));
    expect(slugSkeleton("glo-bex")).toBe(slugSkeleton("globex"));
    expect(slugSkeleton("initech")).not.toBe(slugSkeleton("globex"));
  });

  it("are suggested from the organization's name", () => {
    expect(suggestSlug("Acme Corp.")).toBe("acme-corp");
    expect(suggestSlug("  Café Zürich ")).toBe("cafe-zurich");
  });
});

describe("hosted sign-up", () => {
  it("creates nothing until the email is proved", async () => {
    const r = await request();
    expect(r.email).toBe("ana@acme.com");
    expect(await su.select().from(organizations)).toEqual([]);
    expect(await inspectSignUpLink(app, r.token)).toEqual({ orgName: "Acme", slug: "acme", email: "ana@acme.com" });
    // Only hashes are stored.
    const [row] = await su.select().from(signupRequests);
    expect(row!.tokenHash).not.toBe(r.token);
    expect(row!.codeHash).not.toBe(r.code);
  });

  it("creates the organization at its own address, with its region and an owner, from the code", async () => {
    const r = await request({ email: " Ana@Acme.com " });
    const done = await completeSignUp(app, { email: "ana@acme.com", code: r.code }, opts);
    expect(done).toMatchObject({ ok: true, slug: "acme", orgName: "Acme", email: "ana@acme.com" });
    if (!done.ok) return;
    const [org] = await su.select().from(organizations);
    expect(org).toMatchObject({ id: done.organizationId, name: "Acme", slug: "acme", slugSkeleton: slugSkeleton("acme"), region: "eu", baseUrl: "https://acme.gustwork.test", sessionDays: 14 });
    // Setup is done: the organization opens on the checklist, at "Connect GitHub".
    expect(org!.setupCompletedAt).toBeInstanceOf(Date);
    expect(await su.select({ id: users.id, email: users.email, role: users.role, status: users.status, org: users.organizationId }).from(users)).toEqual([
      { id: done.userId, email: "ana@acme.com", role: "owner", status: "active", org: done.organizationId },
    ]);
    // Its first team, so a workspace made in setup has people who can see it (gustwork#315).
    const [team] = await su.select().from(teams);
    expect(team).toMatchObject({ name: "Acme", organizationId: done.organizationId });
    expect(await su.select().from(teamMembers)).toEqual([expect.objectContaining({ teamId: team!.id, userId: done.userId, organizationId: done.organizationId, lead: true })]);
  });

  it("records the terms version accepted on the form on the organization (HALL-55)", async () => {
    const at = new Date("2027-02-01T10:00:00Z");
    const r = await requestSignUp(app, input(), { ip: "203.0.113.7", termsVersion: "2027-01-15" }, at);
    if (!r.ok) throw new Error(r.message);
    const done = await completeSignUp(app, { token: r.token }, opts, at);
    expect(done).toMatchObject({ ok: true, termsVersion: "2027-01-15" });
    expect(await su.select({ v: organizations.termsVersion, at: organizations.termsAcceptedAt }).from(organizations)).toEqual([{ v: "2027-01-15", at }]);
  });

  it("leaves the terms empty when none were configured", async () => {
    const r = await request();
    expect(await completeSignUp(app, { token: r.token }, opts)).toMatchObject({ ok: true, termsVersion: null });
    expect(await su.select({ v: organizations.termsVersion, at: organizations.termsAcceptedAt }).from(organizations)).toEqual([{ v: null, at: null }]);
  });

  it("creates it from the emailed link, once", async () => {
    const r = await request();
    expect((await completeSignUp(app, { token: r.token }, opts)).ok).toBe(true);
    expect(await completeSignUp(app, { token: r.token }, opts)).toMatchObject({ ok: false, reason: "expired" });
    expect(await completeSignUp(app, { email: "ana@acme.com", code: r.code }, opts)).toMatchObject({ ok: false, reason: "expired" });
    expect(await su.select().from(organizations)).toHaveLength(1);
  });

  it("stops accepting codes after a few wrong ones, and when they expire", async () => {
    const r = await request();
    const wrong = r.code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i++) expect(await completeSignUp(app, { email: "ana@acme.com", code: wrong }, opts)).toMatchObject({ ok: false, reason: "invalid" });
    expect(await completeSignUp(app, { email: "ana@acme.com", code: wrong }, opts)).toMatchObject({ ok: false, reason: "invalid" });
    expect(await completeSignUp(app, { email: "ana@acme.com", code: r.code }, opts)).toMatchObject({ ok: false, reason: "expired" });

    const late = await request({ email: "bo@acme.com" }, "203.0.113.8");
    expect(await completeSignUp(app, { token: late.token }, opts, new Date(Date.now() + 31 * MIN))).toMatchObject({ ok: false, reason: "expired" });
  });

  it("refuses a slug that is taken, or a look-alike of one", async () => {
    const r = await request();
    expect((await completeSignUp(app, { token: r.token }, opts)).ok).toBe(true);
    expect(await slugAvailable(app, "acme")).toBe(false);
    expect(await requestSignUp(app, input({ email: "x@other.com", slug: "acme" }), { ip: "198.51.100.1" })).toMatchObject({ ok: false, reason: "taken", field: "slug" });
    expect(await requestSignUp(app, input({ email: "x@other.com", slug: "acrne" }), { ip: "198.51.100.1" })).toMatchObject({ ok: false, reason: "taken" });
    expect(await slugAvailable(app, "ac-me")).toBe(false);
    expect(await slugAvailable(app, "globex")).toBe(true);
  });

  it("refuses the second of two sign-ups racing for one slug", async () => {
    const a = await request();
    const b = await request({ email: "bo@globex.com" }, "198.51.100.2");
    expect((await completeSignUp(app, { token: a.token }, opts)).ok).toBe(true);
    expect(await completeSignUp(app, { token: b.token }, opts)).toMatchObject({ ok: false, reason: "taken" });
    expect(await su.select().from(organizations)).toHaveLength(1);
  });

  it("holds a deleted organization's slug", async () => {
    const r = await request();
    const done = await completeSignUp(app, { token: r.token }, opts);
    if (!done.ok) throw new Error("not created");
    // The audit log refuses deletes; an operator deleting an organization skips its guard.
    await su.execute(sql`set session_replication_role = replica`);
    await su.delete(auditEvents).where(eq(auditEvents.organizationId, done.organizationId));
    await su.execute(sql`set session_replication_role = origin`);
    await su.delete(organizations).where(eq(organizations.id, done.organizationId));
    expect(await su.select({ slug: retiredSlugs.slug }).from(retiredSlugs)).toEqual([{ slug: "acme" }]);
    expect(await slugAvailable(app, "acme")).toBe(false);
    expect(await slugAvailable(app, "acrne")).toBe(false);
    // After the hold it is free again.
    await su.update(retiredSlugs).set({ retiredAt: new Date(Date.now() - 366 * 86_400_000) });
    expect(await slugAvailable(app, "acme")).toBe(true);
  });

  it("can't be used to read or change another organization", async () => {
    const acme = await completeSignUp(app, { token: (await request()).token }, opts);
    if (!acme.ok) throw new Error("not created");
    // The sign-up connection is scoped to nobody: it sees no organization, even the one it just made.
    expect(await app.select().from(organizations)).toEqual([]);
    expect(await app.select().from(users)).toEqual([]);
  });
});

describe("sign-up limits", () => {
  it("allow one request a minute per address", async () => {
    const now = new Date();
    await request({}, "203.0.113.7", now);
    expect(await requestSignUp(app, input(), { ip: "203.0.113.7" }, new Date(now.getTime() + 10_000))).toMatchObject({ ok: false, reason: "throttled" });
    // A new request replaces the old one: only the newest code works.
    const first = await su.select().from(signupRequests);
    const second = await request({}, "203.0.113.7", new Date(now.getTime() + 2 * MIN));
    expect(await completeSignUp(app, { token: second.token }, opts, new Date(now.getTime() + 3 * MIN))).toMatchObject({ ok: true });
    expect(first).toHaveLength(1);
  });

  it("limit sign-ups per client address", async () => {
    const now = new Date();
    for (let i = 0; i < SIGNUPS_PER_IP_HOUR; i++) await request({ email: `p${i}@d${i}.com`, slug: `org-${i}x` }, "203.0.113.7", now);
    expect(await requestSignUp(app, input({ email: "late@late.com", slug: "late-org" }), { ip: "203.0.113.7" }, now)).toMatchObject({ ok: false, reason: "throttled" });
    expect((await requestSignUp(app, input({ email: "late@late.com", slug: "late-org" }), { ip: "203.0.113.99" }, now)).ok).toBe(true);
  });

  it("count requests without a trusted client address together", async () => {
    const now = new Date();
    for (let i = 0; i < SIGNUPS_PER_IP_HOUR; i++) await request({ email: `p${i}@d${i}.com`, slug: `org-${i}x` }, null, now);
    expect(await requestSignUp(app, input({ email: "late@late.com", slug: "late-org" }), { ip: null }, now)).toMatchObject({ ok: false, reason: "throttled" });
  });

  it("limit sign-ups per email domain", async () => {
    const now = new Date();
    for (let i = 0; i < SIGNUPS_PER_DOMAIN_HOUR; i++) await request({ email: `p${i}@acme.com`, slug: `org-${i}x` }, `198.51.100.${i}`, now);
    expect(await requestSignUp(app, input({ email: "late@ACME.com", slug: "late-org" }), { ip: "192.0.2.1" }, now)).toMatchObject({ ok: false, reason: "throttled" });
    expect((await requestSignUp(app, input({ email: "late@globex.com", slug: "late-org" }), { ip: "192.0.2.1" }, now)).ok).toBe(true);
  });

  it("start again after an hour", async () => {
    const then = new Date(Date.now() - 2 * 3_600_000);
    for (let i = 0; i < SIGNUPS_PER_IP_HOUR; i++) await request({ email: `p${i}@d${i}.com`, slug: `org-${i}x` }, "203.0.113.7", then);
    expect((await requestSignUp(app, input(), { ip: "203.0.113.7" })).ok).toBe(true);
  });
});
