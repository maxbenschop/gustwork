import { authSessions, organizations, users } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createSession, listSessions, revokeAllSessions, revokeOtherSessions, revokeSession, validateSession } from "../src/sessions";
import { hashToken } from "../src/tokens";
import { testDb } from "./db";

const db = await testDb();
const DAY = 86_400_000;
let ana: string;
let ben: string;

beforeEach(async () => {
  await db.reset();
  const [org] = await db.insert(organizations).values({ name: "Acme", setupCompletedAt: new Date(), sessionDays: 14 }).returning();
  const rows = await db
    .insert(users)
    .values([
      { organizationId: org!.id, name: "Ana", email: "ana@acme.com", role: "owner" },
      { organizationId: org!.id, name: "Ben", email: "ben@acme.com", role: "member" },
    ])
    .returning();
  ana = rows[0]!.id;
  ben = rows[1]!.id;
});

describe("sessions", () => {
  it("store only a hash of the cookie", async () => {
    const { token } = await createSession(db, ana, { userAgent: "UA", ip: "10.0.0.1" });
    const rows = await db.select().from(authSessions);
    expect(rows[0]!.tokenHash).toBe(hashToken(token));
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it("resolve to the signed-in person", async () => {
    const { token, sessionId } = await createSession(db, ana);
    expect(await validateSession(db, token)).toMatchObject({ sessionId, userId: ana });
    expect(await validateSession(db, `${token}x`)).toBeNull();
    expect(await validateSession(db, "")).toBeNull();
  });

  it("end after the organization's idle limit, and are deleted", async () => {
    const start = new Date("2026-12-01T00:00:00Z");
    const { token } = await createSession(db, ana, {}, start);
    expect(await validateSession(db, token, new Date(start.getTime() + 13 * DAY))).not.toBeNull();
    // Activity on day 13 keeps it going past day 14...
    expect(await validateSession(db, token, new Date(start.getTime() + 20 * DAY))).not.toBeNull();
    // ...but 14 quiet days end it.
    expect(await validateSession(db, token, new Date(start.getTime() + 35 * DAY))).toBeNull();
    expect(await db.select().from(authSessions)).toEqual([]);
  });

  it("follow a shorter session length set by the owner", async () => {
    await db.update(organizations).set({ sessionDays: 1 });
    const start = new Date();
    const { token } = await createSession(db, ana, {}, start);
    expect(await validateSession(db, token, new Date(start.getTime() + 2 * DAY))).toBeNull();
  });

  it("end at 30 days however active", async () => {
    const start = new Date("2026-12-01T00:00:00Z");
    const { token } = await createSession(db, ana, {}, start);
    for (let d = 7; d < 30; d += 7) expect(await validateSession(db, token, new Date(start.getTime() + d * DAY))).not.toBeNull();
    expect(await validateSession(db, token, new Date(start.getTime() + 30 * DAY))).toBeNull();
  });

  it("can be signed out one at a time, only by their owner", async () => {
    const a = await createSession(db, ana);
    await revokeSession(db, ben, a.sessionId);
    expect(await validateSession(db, a.token)).not.toBeNull();
    await revokeSession(db, ana, a.sessionId);
    expect(await validateSession(db, a.token)).toBeNull();
  });

  it("can sign out every other device", async () => {
    const here = await createSession(db, ana);
    const laptop = await createSession(db, ana);
    const bens = await createSession(db, ben);
    await revokeOtherSessions(db, ana, here.sessionId);
    expect(await validateSession(db, here.token)).not.toBeNull();
    expect(await validateSession(db, laptop.token)).toBeNull();
    expect(await validateSession(db, bens.token)).not.toBeNull();
    expect((await listSessions(db, ana)).map((s) => s.id)).toEqual([here.sessionId]);
  });

  it("end on the next request once the person is removed", async () => {
    const { token } = await createSession(db, ana);
    await db.update(users).set({ status: "removed" }).where(eq(users.id, ana));
    expect(await validateSession(db, token)).toBeNull();
    expect(await db.select().from(authSessions)).toEqual([]);
  });

  it("all end when someone is signed out everywhere or removed", async () => {
    const one = await createSession(db, ana);
    const two = await createSession(db, ben);
    expect(await revokeAllSessions(db, ana)).toBe(1);
    expect(await validateSession(db, one.token)).toBeNull();
    await db.delete(users).where(eq(users.id, ben));
    expect(await validateSession(db, two.token)).toBeNull();
  });
});
