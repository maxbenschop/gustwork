import { organizations, users } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { linkGitHubAccount, memberByGitHubId, organizationHasGitHubLinks, unlinkGitHubAccount } from "../src/github";
import { testDb } from "./db";

const db = await testDb();
let org: string;
let other: string;
let ana: string;
let bob: string;

beforeEach(async () => {
  await db.reset();
  org = (await db.insert(organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning())[0]!.id;
  other = (await db.insert(organizations).values({ name: "Globex", slug: "globex", setupCompletedAt: new Date() }).returning())[0]!.id;
  ana = (await db.insert(users).values({ organizationId: org, name: "Ana", email: "ana@acme.com" }).returning())[0]!.id;
  bob = (await db.insert(users).values({ organizationId: org, name: "Bob", email: "bob@acme.com" }).returning())[0]!.id;
});

describe("GitHub account links", () => {
  it("find the member by GitHub user id, never by login", async () => {
    expect(await organizationHasGitHubLinks(db, org)).toBe(false);
    expect(await linkGitHubAccount(db, { id: ana, organizationId: org }, { id: 1001, login: "ana-r" })).toEqual({ ok: true, previous: null });
    expect(await memberByGitHubId(db, org, 1001)).toMatchObject({ id: ana, email: "ana@acme.com" });
    expect(await organizationHasGitHubLinks(db, org)).toBe(true);
    // The login is recorded for CODEOWNERS routing, but a renamed or reused login proves nothing.
    expect((await db.select({ login: users.githubLogin }).from(users).where(eq(users.id, ana)))[0]!.login).toBe("ana-r");
    expect(await memberByGitHubId(db, org, 1002)).toBeNull();
  });

  it("never sign in an unlinked account, a removed member, or someone in another organization", async () => {
    await linkGitHubAccount(db, { id: ana, organizationId: org }, { id: 1001, login: "ana-r" });
    expect(await memberByGitHubId(db, other, 1001)).toBeNull();
    expect(await memberByGitHubId(db, org, 0)).toBeNull();
    expect(await memberByGitHubId(db, org, -1)).toBeNull();
    await db.update(users).set({ status: "removed" }).where(eq(users.id, ana));
    expect(await memberByGitHubId(db, org, 1001)).toBeNull();
  });

  it("belong to one active member at a time; a removed member's link is released", async () => {
    await linkGitHubAccount(db, { id: ana, organizationId: org }, { id: 1001, login: "ana-r" });
    expect(await linkGitHubAccount(db, { id: bob, organizationId: org }, { id: 1001, login: "ana-r" })).toEqual({ ok: false, reason: "taken" });
    await db.update(users).set({ status: "removed" }).where(eq(users.id, ana));
    expect(await linkGitHubAccount(db, { id: bob, organizationId: org }, { id: 1001, login: "ana-r" })).toEqual({ ok: true, previous: null });
    expect((await memberByGitHubId(db, org, 1001))?.id).toBe(bob);
  });

  it("can be replaced and unlinked", async () => {
    await linkGitHubAccount(db, { id: ana, organizationId: org }, { id: 1001, login: "ana-r" });
    expect(await linkGitHubAccount(db, { id: ana, organizationId: org }, { id: 2002, login: "ana-work" })).toEqual({ ok: true, previous: 1001 });
    expect(await memberByGitHubId(db, org, 1001)).toBeNull();
    expect(await unlinkGitHubAccount(db, ana)).toBe(2002);
    expect(await unlinkGitHubAccount(db, ana)).toBeNull();
    expect(await memberByGitHubId(db, org, 2002)).toBeNull();
  });
});
