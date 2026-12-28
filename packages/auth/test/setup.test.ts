import { organizations, teamMembers, teams, users } from "@gustwork/db";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkSetupCode, completeSetup, isSetUp, issueSetupCode, resetSetupThrottle, setupFromEnvironment } from "../src/install";
import { testDb } from "./db";

const db = await testDb();
const input = { ownerName: "Ana Ruiz", ownerEmail: "Ana@Acme.com", orgName: "Acme", baseUrl: "https://gustwork.acme.internal/" };

beforeAll(() => resetSetupThrottle());
beforeEach(async () => {
  await db.reset();
  resetSetupThrottle();
});

describe("a fresh install", () => {
  it("can't be claimed without the setup code", async () => {
    await issueSetupCode(db);
    const r = await completeSetup(db, "0000-0000", input);
    expect(r).toMatchObject({ ok: false, error: "invalid" });
    expect(await isSetUp(db)).toBe(false);
    expect(await db.select().from(users)).toEqual([]);
  });

  it("can't be claimed when no code was ever issued", async () => {
    expect(await completeSetup(db, "", input)).toMatchObject({ ok: false, error: "invalid" });
    expect(await isSetUp(db)).toBe(false);
  });

  it("can't be claimed with an expired code", async () => {
    const code = await issueSetupCode(db, new Date(Date.now() - 25 * 3_600_000));
    expect(await completeSetup(db, code, input)).toMatchObject({ ok: false, error: "invalid" });
  });

  it("is claimed with the code, creating the organization and its owner", async () => {
    const code = await issueSetupCode(db);
    expect(await checkSetupCode(db, code.replace("-", " "))).toBe("ok");
    const r = await completeSetup(db, code, input);
    expect(r.ok).toBe(true);
    const [org] = await db.select().from(organizations);
    expect(org).toMatchObject({ name: "Acme", baseUrl: "https://gustwork.acme.internal" });
    expect(org!.setupCompletedAt).toBeInstanceOf(Date);
    expect(await db.select({ name: users.name, email: users.email, role: users.role }).from(users)).toEqual([{ name: "Ana Ruiz", email: "ana@acme.com", role: "owner" }]);
  });

  it("starts with one team, named after the organization and led by the owner", async () => {
    const r = await setupFromEnvironment(db, input);
    const [team] = await db.select().from(teams);
    expect(team).toMatchObject({ name: "Acme", organizationId: r!.organizationId });
    expect(await db.select().from(teams)).toHaveLength(1);
    expect(await db.select().from(teamMembers)).toEqual([expect.objectContaining({ teamId: team!.id, userId: r!.userId, organizationId: r!.organizationId, lead: true })]);
  });

  it("leaves the teams of an install from before sign-in alone", async () => {
    const [org] = await db.insert(organizations).values({ name: "Gustwork" }).returning();
    await db.insert(teams).values({ organizationId: org!.id, name: "Payments" });
    expect(await setupFromEnvironment(db, input)).toMatchObject({ ok: true });
    expect(await db.select({ name: teams.name }).from(teams)).toEqual([{ name: "Payments" }]);
  });

  it("can only be claimed once, and the code stops working", async () => {
    const code = await issueSetupCode(db);
    expect((await completeSetup(db, code, input)).ok).toBe(true);
    expect(await completeSetup(db, code, { ...input, ownerEmail: "mallory@evil.com" })).toMatchObject({ ok: false, error: "already_set_up" });
    expect(await db.select({ email: users.email }).from(users)).toEqual([{ email: "ana@acme.com" }]);
  });

  it("throttles guessing per client address, so someone else's wrong codes don't keep the installer out", async () => {
    const code = await issueSetupCode(db);
    const wrong = (i: number) => `1234-${String(i).padStart(4, "0")}`;
    for (let i = 0; i < 10; i++) expect(await checkSetupCode(db, wrong(i), "203.0.113.9")).toBe("invalid");
    expect(await checkSetupCode(db, code, "203.0.113.9")).toBe("throttled");
    expect(await checkSetupCode(db, code, "198.51.100.4")).toBe("ok");
    expect(await completeSetup(db, code, input, "203.0.113.9")).toMatchObject({ ok: false, error: "throttled" });
    expect(await completeSetup(db, code, input, "198.51.100.4")).toMatchObject({ ok: true });
  });

  it("counts everyone together when client addresses aren't known", async () => {
    const code = await issueSetupCode(db);
    for (let i = 0; i < 10; i++) expect(await checkSetupCode(db, `1234-${String(i).padStart(4, "0")}`)).toBe("invalid");
    expect(await checkSetupCode(db, code)).toBe("throttled");
  });

  it("gives guesses made at the same moment ten tries, not one each", async () => {
    await issueSetupCode(db);
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => checkSetupCode(db, `1234-${String(i).padStart(4, "0")}`, "203.0.113.9")));
    expect(results.filter((r) => r === "invalid")).toHaveLength(10);
    expect(results.filter((r) => r === "throttled")).toHaveLength(30);
  });

  it("takes over the placeholder owner of an install from before sign-in", async () => {
    const [org] = await db.insert(organizations).values({ name: "Gustwork" }).returning();
    await db.insert(users).values({ organizationId: org!.id, name: "Owner", email: "owner@localhost", role: "owner" });
    const code = await issueSetupCode(db);
    expect((await completeSetup(db, code, input)).ok).toBe(true);
    expect(await db.select({ name: users.name, email: users.email }).from(users)).toEqual([{ name: "Ana Ruiz", email: "ana@acme.com" }]);
    expect(await db.select({ name: organizations.name }).from(organizations)).toEqual([{ name: "Acme" }]);
  });

  it("rejects incomplete details before checking the code", async () => {
    const code = await issueSetupCode(db);
    expect(await completeSetup(db, code, { ...input, ownerEmail: "ana" })).toMatchObject({ ok: false, error: "invalid_input" });
    expect(await completeSetup(db, code, { ...input, baseUrl: "gustwork" })).toMatchObject({ ok: false, error: "invalid_input" });
  });

  it("is set up from GUSTWORK_OWNER_EMAIL without a code, once", async () => {
    expect(await setupFromEnvironment(db, input)).toMatchObject({ ok: true });
    expect(await setupFromEnvironment(db, input)).toBeNull();
    expect(await isSetUp(db)).toBe(true);
  });
});
