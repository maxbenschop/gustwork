import { signInLinks, organizations, users } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { inspectSignInLink, issueServerSignInLink, issueSignInLink, redeemSignInCode, redeemSignInLink, type IssuedLink } from "../src/links";
import { testDb } from "./db";

const db = await testDb();
let org: string;
let ana: string;
const MIN = 60_000;

beforeEach(async () => {
  await db.reset();
  const [o] = await db.insert(organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning();
  org = o!.id;
  ana = (await db.insert(users).values({ organizationId: org, name: "Ana", email: "ana@acme.com", role: "member" }).returning())[0]!.id;
});

async function issue(email = "ana@acme.com", opts: { returnTo?: string } = {}, now = new Date()): Promise<IssuedLink> {
  const r = await issueSignInLink(db, org, email, opts, now);
  if (!r.ok) throw new Error(`not issued: ${r.reason}`);
  return r;
}
const wrongFor = (code: string) => (code === "000000" ? "111111" : "000000");

describe("email sign-in links", () => {
  it("are only issued to active people in the organization", async () => {
    expect(await issueSignInLink(db, org, "mallory@evil.com")).toEqual({ ok: false, reason: "not_member" });
    expect((await issue(" ANA@acme.com ")).user.id).toBe(ana);
    await db.update(users).set({ status: "removed" }).where(eq(users.id, ana));
    expect(await issueSignInLink(db, org, "ana@acme.com", {}, new Date(Date.now() + 2 * MIN))).toEqual({ ok: false, reason: "not_member" });
  });

  it("sign in once, and remember where you were going", async () => {
    const link = await issue("ana@acme.com", { returnTo: "/runs?status=failed" });
    expect(await inspectSignInLink(db, link.token)).toBe("valid");
    expect(await redeemSignInLink(db, link.token)).toEqual({ ok: true, userId: ana, returnTo: "/runs?status=failed" });
    expect(await redeemSignInLink(db, link.token)).toEqual({ ok: false, error: "expired" });
    expect(await inspectSignInLink(db, link.token)).toBe("expired");
  });

  it("never return somewhere off-site", async () => {
    const t0 = new Date(Date.now() - 20 * 60_000);
    for (const [i, evil] of ["//evil.com", "/\t/evil.com", "/\\/evil.com"].entries()) {
      const link = await issue("ana@acme.com", { returnTo: evil }, new Date(t0.getTime() + i * 2 * 60_000));
      expect(await redeemSignInLink(db, link.token, new Date(t0.getTime() + i * 2 * 60_000 + 1000))).toMatchObject({ returnTo: "/" });
    }
  });

  it("expire after 15 minutes", async () => {
    const sent = new Date(Date.now() - 20 * MIN);
    const link = await issue("ana@acme.com", {}, sent);
    const later = new Date(sent.getTime() + 15 * MIN);
    expect(await inspectSignInLink(db, link.token, later)).toBe("expired");
    expect(await redeemSignInLink(db, link.token, later)).toEqual({ ok: false, error: "expired" });
    expect(await redeemSignInCode(db, org, "ana@acme.com", link.code, later)).toEqual({ ok: false, error: "expired" });
  });

  it("stop working when a newer link is sent", async () => {
    const t0 = new Date(Date.now() - 10 * MIN);
    const first = await issue("ana@acme.com", {}, t0);
    await issue("ana@acme.com", {}, new Date(t0.getTime() + 2 * MIN));
    expect(await redeemSignInLink(db, first.token)).toEqual({ ok: false, error: "expired" });
  });

  it("stop working when the person is removed", async () => {
    const link = await issue();
    await db.update(users).set({ status: "removed" }).where(eq(users.id, ana));
    expect(await inspectSignInLink(db, link.token)).toBe("expired");
    expect(await redeemSignInLink(db, link.token)).toEqual({ ok: false, error: "expired" });
    expect(await redeemSignInCode(db, org, "ana@acme.com", link.code)).toEqual({ ok: false, error: "expired" });
  });

  it("can be used as a 6-digit code instead, once", async () => {
    const link = await issue();
    expect(await redeemSignInCode(db, org, "Ana@acme.com", link.code)).toMatchObject({ ok: true, userId: ana });
    expect(await redeemSignInCode(db, org, "ana@acme.com", link.code)).toEqual({ ok: false, error: "expired" });
    expect(await redeemSignInLink(db, link.token)).toEqual({ ok: false, error: "expired" });
  });

  it("take five codes, then only the link works: a stranger's wrong codes can't cancel it", async () => {
    const link = await issue();
    for (let i = 0; i < 5; i++) expect(await redeemSignInCode(db, org, "ana@acme.com", wrongFor(link.code))).toEqual({ ok: false, error: "invalid" });
    expect(await redeemSignInCode(db, org, "ana@acme.com", link.code)).toEqual({ ok: false, error: "expired" });
    expect(await inspectSignInLink(db, link.token)).toBe("valid");
    expect(await redeemSignInLink(db, link.token)).toMatchObject({ ok: true, userId: ana });
  });

  it("count every code tried at the same moment: 50 parallel guesses get 5 tries", async () => {
    const link = await issue();
    const results = await Promise.all(Array.from({ length: 50 }, () => redeemSignInCode(db, org, "ana@acme.com", wrongFor(link.code))));
    expect(results.filter((r) => !r.ok && r.error === "invalid")).toHaveLength(5);
    expect(results.filter((r) => !r.ok && r.error === "expired")).toHaveLength(45);
    const [row] = await db.select({ attempts: signInLinks.attempts }).from(signInLinks).where(eq(signInLinks.userId, ana));
    expect(row!.attempts).toBe(5);
    // Even the right code is refused now.
    expect(await redeemSignInCode(db, org, "ana@acme.com", link.code)).toEqual({ ok: false, error: "expired" });
  });

  it("are sent at most once a minute and ten times an hour, so asking again doesn't buy more guesses", async () => {
    const t0 = new Date(Date.now() - 30 * MIN);
    const at = (m: number) => new Date(t0.getTime() + m * MIN);
    await issue("ana@acme.com", {}, at(0));
    expect(await issueSignInLink(db, org, "ana@acme.com", {}, at(0.5))).toEqual({ ok: false, reason: "too_soon" });
    let guesses = 0;
    for (let m = 1; m < 30; m++) {
      const r = await issueSignInLink(db, org, "ana@acme.com", {}, at(m));
      if (!r.ok) {
        expect(r.reason).toBe("too_many");
        continue;
      }
      // An attacker who knows only the address: guess until the code stops, then ask for another.
      for (let i = 0; i < 10; i++) {
        const g = await redeemSignInCode(db, org, "ana@acme.com", wrongFor(r.code), at(m));
        if (!g.ok && g.error === "invalid") guesses++;
      }
    }
    // Ten links in the hour (one before the loop), each code stopping after five tries.
    expect(guesses).toBe(9 * 5);
  });
});

describe("links from the server (gustwork auth link)", () => {
  it("aren't throttled, and are only for active people", async () => {
    await issue();
    expect((await issueServerSignInLink(db, org, "ana@acme.com")).ok).toBe(true);
    expect(await issueServerSignInLink(db, org, "mallory@evil.com")).toEqual({ ok: false, reason: "not_member" });
  });

  it("have no code, so nothing typed on the sign-in page touches them", async () => {
    const link = await issueServerSignInLink(db, org, "ana@acme.com");
    if (!link.ok) throw new Error("not issued");
    for (const code of ["000000", "", "123456", "000000", "999999", "000000"]) expect(await redeemSignInCode(db, org, "ana@acme.com", code)).toEqual({ ok: false, error: "expired" });
    expect(await inspectSignInLink(db, link.token)).toBe("valid");
    expect(await redeemSignInLink(db, link.token)).toMatchObject({ ok: true, userId: ana });
    expect(await redeemSignInLink(db, link.token)).toEqual({ ok: false, error: "expired" });
  });

  it("outlive a link someone asks for by email, which works beside them", async () => {
    const printed = await issueServerSignInLink(db, org, "ana@acme.com", new Date(Date.now() - 2 * MIN));
    if (!printed.ok) throw new Error("not issued");
    const emailed = await issue();
    expect(await inspectSignInLink(db, printed.token)).toBe("valid");
    expect(await redeemSignInCode(db, org, "ana@acme.com", emailed.code)).toMatchObject({ ok: true, userId: ana });
    expect(await redeemSignInLink(db, printed.token)).toMatchObject({ ok: true, userId: ana });
  });

  it("replace every earlier link", async () => {
    const emailed = await issue("ana@acme.com", {}, new Date(Date.now() - 2 * MIN));
    const first = await issueServerSignInLink(db, org, "ana@acme.com", new Date(Date.now() - MIN));
    const second = await issueServerSignInLink(db, org, "ana@acme.com");
    if (!first.ok || !second.ok) throw new Error("not issued");
    expect(await inspectSignInLink(db, emailed.token)).toBe("expired");
    expect(await inspectSignInLink(db, first.token)).toBe("expired");
    expect(await inspectSignInLink(db, second.token)).toBe("valid");
  });
});
