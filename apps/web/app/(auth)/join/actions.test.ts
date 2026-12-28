/**
 * Accepting an invitation (gustwork#446): the link in the email signs the new person in, and the one that
 * whoever sent the invitation can copy doesn't. Against a real Postgres (PGlite with Gustwork's
 * migrations and row-level security), with invitations made on the People page.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mail = vi.hoisted(() => ({ sent: [] as { to: string; text: string }[], down: false }));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => (await import("@/test/admin-actions")).nextNavigation());
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());
vi.mock("@/lib/queue", () => ({}));
vi.mock("@/lib/sign-in", async (orig) => ({
  ...(await orig<typeof import("@/lib/sign-in")>()),
  mailer: () => ({
    send: async (m: { to: string; text: string }) => {
      if (mail.down) throw new Error("connect ECONNREFUSED");
      mail.sent.push(m);
    },
  }),
}));

const { form, resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { redeemSignInLink } = await import("@gustwork/auth");
const { and, eq } = await import("drizzle-orm");
const { db } = await import("@/lib/db");
const { createInvites, resendInvite } = await import("@/app/(app)/admin/people/actions");
const { acceptInvite, requestToJoin } = await import("./actions");

type Seed = Awaited<ReturnType<typeof resetDb>>["acme"];
let acme: Seed;
const NINA = "nina@acme.test";

/** Opens an invitation link and accepts it, as the invite page does. Where the browser goes next. */
async function accept(link: string): Promise<string> {
  const url = new URL(link, "http://localhost:3000");
  const r = await acceptInvite(url.pathname.split("/").at(-1)!, url.searchParams.get("mail") ?? "", form({ name: "Nina" })).catch((e: Error) => e.message);
  return typeof r === "string" ? r : JSON.stringify(r);
}
const nina = async () => (await system().select().from(s.users).where(and(eq(s.users.email, NINA), eq(s.users.organizationId, acme.org.id))))[0];
/** How Nina is signed in: once per browser. */
const signedIn = async () => (await system().select().from(s.authSessions).where(eq(s.authSessions.userId, (await nina())!.id))).map((r) => r.method);
/** An admin invites Nina: the link they can copy. */
async function invite() {
  await signInAs(acme.admin);
  const r = await createInvites(form({ emails: NINA, role: "member" }));
  if (!r.ok) throw new Error(r.error);
  return r.data.created[0]!;
}
const linkIn = (m: { text: string }) => /https?:\/\/\S+/.exec(m.text)![0];
const setUpEmail = () => system().insert(s.smtpSettings).values({ organizationId: acme.org.id, host: "mail.acme.test", port: 587, security: "starttls", fromAddress: "gustwork@acme.test" });

beforeAll(startDb, 120_000);
beforeEach(async () => {
  ({ acme } = await resetDb());
  mail.sent = [];
  mail.down = false;
});

describe("an invitation", { timeout: 30_000 }, () => {
  it("signs the new person in with the link from the email", async () => {
    await setUpEmail();
    await invite();
    expect(mail.sent.map((m) => m.to)).toEqual([NINA]);
    expect(await accept(linkIn(mail.sent[0]!))).toMatch(/^NEXT_REDIRECT \/add-passkey/);
    expect(await signedIn()).toEqual(["invite"]);
  });

  it("doesn't sign in whoever sent it: the invited address gets a sign-in link", async () => {
    await setUpEmail();
    const { path, emailed } = await invite();
    expect(emailed).toBe(true);
    // Neither as it is, nor with a guess at what the email adds.
    expect(linkIn(mail.sent[0]!)).toContain(`${path}?mail=`);
    expect(await accept(`${path}?mail=${path.split("/").at(-1)}`)).toBe(`NEXT_REDIRECT ${path}?done=check_email`);
    expect(await signedIn()).toEqual([]);

    expect(mail.sent.map((m) => m.to)).toEqual([NINA, NINA]);
    const token = new URL(linkIn(mail.sent[1]!)).searchParams.get("token")!;
    // They are asked for a passkey, as with the link from the invitation's email.
    expect(await redeemSignInLink(db, token)).toMatchObject({ ok: true, userId: (await nina())!.id, returnTo: expect.stringMatching(/^\/add-passkey/) });
  });

  it("works the same after Resend", async () => {
    await setUpEmail();
    await invite();
    const [inv] = await system().select().from(s.invitations);
    const again = await resendInvite(inv!.id);
    if (!again.ok) throw new Error(again.error);
    // The first email's link stopped working.
    expect(await accept(linkIn(mail.sent[0]!))).toMatch(/expired or was revoked/);
    expect(linkIn(mail.sent[1]!)).toContain(again.data.path);
    expect(await accept(again.data.path)).toBe(`NEXT_REDIRECT ${again.data.path}?done=check_email`);
    expect(await signedIn()).toEqual([]);
  });

  it("hands over the link that signs in when there is no email, or it couldn't be sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { path, emailed } = await invite();
    expect(emailed).toBeUndefined();
    expect(await accept(path)).toMatch(/^NEXT_REDIRECT \/add-passkey/);
    expect(await signedIn()).toEqual(["invite"]);

    await system().delete(s.users).where(eq(s.users.email, NINA));
    await setUpEmail();
    mail.down = true;
    const failed = await invite();
    expect(failed.emailed).toBe(false);
    expect(await accept(failed.path)).toMatch(/^NEXT_REDIRECT \/add-passkey/);
    expect(await signedIn()).toEqual(["invite"]);
  });

  it("says so when the sign-in link couldn't be sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await setUpEmail();
    const { path } = await invite();
    mail.down = true;
    expect(await accept(path)).toBe(`NEXT_REDIRECT ${path}?done=not_emailed`);
    expect(await signedIn()).toEqual([]);
  });
});

describe("the shared invite link", { timeout: 30_000 }, () => {
  const TOKEN = "shared-link-token";
  const ask = (email: string) => requestToJoin(TOKEN, form({ name: "Someone", email })).then((r) => JSON.stringify(r), (e: Error) => e.message);
  const open = () => system().update(s.organizations).set({ inviteLinkToken: TOKEN, inviteLinkEnabled: true, inviteDomains: ["acme.test"] }).where(eq(s.organizations.id, acme.org.id));
  const member = (email: string) => system().insert(s.users).values({ organizationId: acme.org.id, name: "Mo", email, role: "member" });

  it("answers a member's address as it does a new one, and sends both a sign-in link", async () => {
    await setUpEmail();
    await open();
    await member("mo@acme.test");
    const fresh = await ask(NINA);
    expect(fresh).toBe(`NEXT_REDIRECT /join/${TOKEN}?done=joined_check_email`);
    expect(await ask("mo@acme.test")).toBe(fresh);
    expect(mail.sent.map((m) => m.to)).toEqual([NINA, "mo@acme.test"]);
  });

  it("does so without email, and for an address outside the link's domains", async () => {
    await open();
    await member("mo@acme.test");
    await member("mo@partner.test");
    expect(await ask("mo@acme.test")).toBe(await ask(NINA));
    expect(await ask("mo@partner.test")).toBe(await ask("new@partner.test"));
    // Only the new address became a request: a member has nothing to ask for.
    expect((await system().select().from(s.joinRequests)).map((r) => r.email)).toEqual(["new@partner.test"]);
  });
});
