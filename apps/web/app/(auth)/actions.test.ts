/**
 * Signing in by email and claiming an install, as someone without an account sees it: the answers
 * don't show who is a member (gustwork#415), nobody can use up someone else's tries
 * (gustwork#365, gustwork#418), and setup can't lock out its own owner (gustwork#411). Against a real Postgres (PGlite with Gustwork's migrations and
 * row-level security).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ from: null as string | null, origin: null as string | null, sent: [] as { to: string; text: string }[], mailDown: false, later: [] as (() => unknown)[] }));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => ({
  ...(await import("@/test/admin-actions")).nextHeaders(),
  headers: async () => new Headers({ ...(state.from && { "x-forwarded-for": state.from }), ...(state.origin && { origin: state.origin }) }),
}));
vi.mock("next/navigation", async () => (await import("@/test/admin-actions")).nextNavigation());
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (work: () => unknown) => void state.later.push(work) }));
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());
vi.mock("@/lib/sign-in", async (orig) => ({
  ...(await orig<typeof import("@/lib/sign-in")>()),
  emailSignInAvailable: async () => true,
  mailer: () => ({
    send: async (m: { to: string; text: string }) => {
      if (state.mailDown) throw new Error("connect ECONNREFUSED");
      state.sent.push(m);
    },
  }),
}));

const { auditRows, form, harness, resetDb, s, startDb, system } = await import("@/test/admin-actions");
const { issueServerSignInLink, issueSetupCode, redeemSignInLink } = await import("@gustwork/auth");
const { db } = await import("@/lib/db");
const { finishSetup, sendSignInLink, signInWithCode, verifySetupCode } = await import("./actions");

type Seed = Awaited<ReturnType<typeof resetDb>>["acme"];
let acme: Seed;
let n = 0;
/** A client address nobody in this file has used yet: the limits live as long as the process. */
const newAddress = () => `203.0.${Math.floor(++n / 250)}.${n % 250}`;
/** What the page answers, and then what goes on after the answer. */
const ask = async (email: string) => {
  const answer = await sendSignInLink(null, form({ email }));
  for (const work of state.later.splice(0)) await work();
  return answer;
};
const type = (email: string, code: string) => signInWithCode(null, form({ email, code }));
const lastCode = () => /page: (\d{6})/.exec(state.sent.at(-1)!.text)![1]!;
const notThis = (code: string) => (code === "000000" ? "111111" : "000000");
const pass = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
/** Each test starts two hours after the one before, past every limit it used up. */
let clock = Date.now();

beforeAll(async () => {
  process.env.GUSTWORK_TRUSTED_PROXIES = "1";
  await startDb();
  return () => void delete process.env.GUSTWORK_TRUSTED_PROXIES;
}, 120_000);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date((clock += 7_200_000)) });
  ({ acme } = await resetDb());
  state.sent = [];
  state.mailDown = false;
  state.from = newAddress();
  state.origin = null;
  return () => vi.useRealTimers();
});

describe("the sign-in code form", { timeout: 30_000 }, () => {
  it("signs in with the code from the email", async () => {
    expect(await ask(acme.member.email)).toEqual({ sent: acme.member.email });
    await expect(type(acme.member.email, lastCode())).rejects.toThrow("NEXT_REDIRECT /");
  });

  it("answers the same for a member with a live link, a member without one, and a stranger", async () => {
    await ask(acme.member.email);
    const answers = [];
    for (const email of [acme.member.email, acme.viewer.email, "mallory@evil.test"]) {
      state.from = newAddress();
      const r = await type(email, notThis(lastCode()));
      expect(r).toMatchObject({ sent: email });
      answers.push(r!.error);
    }
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toMatch(/isn't right or has expired/);
    // The audit log keeps the difference, for the people who run Gustwork.
    expect(Object.fromEntries((await auditRows("sign_in.failed")).map((r) => [r.targetName, r.data.reason]))).toEqual({ [acme.member.email]: "invalid", [acme.viewer.email]: "expired", "mallory@evil.test": "expired" });
  });

  it("stops an address after ten wrong codes in a minute, without stopping anyone else or the link in the email", async () => {
    await ask(acme.member.email);
    const link = /token=(\S+)/.exec(state.sent[0]!.text)![1]!;
    const right = lastCode();
    state.from = newAddress();
    for (let i = 0; i < 10; i++) expect((await type("mallory@evil.test", notThis(right)))!.error).toMatch(/isn't right/);
    // The eleventh try isn't looked at, whoever it is for.
    expect((await type(acme.member.email, right))!.error).toMatch(/Too many wrong codes/);
    expect(await auditRows("sign_in.failed")).toHaveLength(10);

    state.from = newAddress();
    for (let i = 0; i < 5; i++) await type(acme.member.email, notThis(right));
    state.from = newAddress();
    // Five wrong codes used up the code for everyone; the link still signs them in.
    expect((await type(acme.member.email, right))!.error).toMatch(/Open the link in the latest email/);
    expect(await redeemSignInLink(db, link)).toMatchObject({ ok: true, userId: acme.member.id });
  });
});

describe("asking for a sign-in link", { timeout: 30_000 }, () => {
  it("leaves a person their own links when a stranger keeps asking for their address", async () => {
    const stranger = state.from!;
    for (let i = 0; i < 12; i++) {
      state.from = stranger;
      await ask(acme.owner.email);
      pass(61_000);
    }
    expect(state.sent).toHaveLength(5);
    state.from = newAddress();
    expect(await ask(acme.owner.email)).toEqual({ sent: acme.owner.email });
    expect(state.sent).toHaveLength(6);
    pass(3_601_000);
    state.from = stranger;
    expect(await ask(acme.owner.email)).toEqual({ sent: acme.owner.email });
  });

  it("doesn't cancel the link the server printed", async () => {
    const printed = await issueServerSignInLink(db, acme.org.id, acme.owner.email);
    if (!printed.ok) throw new Error("not issued");
    pass(61_000);
    await ask(acme.owner.email);
    for (let i = 0; i < 6; i++) await type(acme.owner.email, "000000");
    expect(await redeemSignInLink(db, printed.token)).toMatchObject({ ok: true, userId: acme.owner.id });
  });

  it("answers before it sends, so a slow mail server doesn't show who is a member (gustwork#445)", async () => {
    expect(await sendSignInLink(null, form({ email: acme.member.email }))).toEqual({ sent: acme.member.email });
    // Nothing was looked up yet either.
    expect(await system().select().from(s.signInLinks)).toEqual([]);
    expect(state.sent).toEqual([]);
    for (const work of state.later.splice(0)) await work();
    expect(state.sent.map((m) => m.to)).toEqual([acme.member.email]);
  });

  it("answers the same when the mail server is down", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    state.mailDown = true;
    for (const email of [acme.member.email, "mallory@evil.test"]) expect(await ask(email)).toEqual({ sent: email });
    // The server log has it, for whoever runs Gustwork.
    expect(error.mock.calls).toEqual([["[gustwork] Couldn't send the sign-in email: connect ECONNREFUSED"]]);
    error.mockRestore();
  });

  it("answers the same when another web process already sent a link", async () => {
    // Another process issued one a moment ago; this process doesn't know.
    await issueServerSignInLink(db, acme.org.id, acme.member.email);
    expect(await ask(acme.member.email)).toEqual({ sent: acme.member.email });
    expect(await ask("mallory@evil.test")).toEqual({ sent: "mallory@evil.test" });
    expect(state.sent).toEqual([]);
  });
});

describe("the setup code", { timeout: 30_000 }, () => {
  it("can be entered while someone else keeps guessing", async () => {
    await system().delete(s.organizations);
    harness.org = "";
    const code = await issueSetupCode(system() as never);
    for (let i = 0; i < 10; i++) expect(await verifySetupCode(`1234-${String(i).padStart(4, "0")}`)).toMatchObject({ ok: false });
    expect(await verifySetupCode(code)).toMatchObject({ ok: false, error: expect.stringMatching(/Too many wrong codes/) });
    state.from = newAddress();
    expect(await verifySetupCode(code)).toEqual({ ok: true });
  });
});

describe("the address given at setup", { timeout: 30_000 }, () => {
  const finish = async (origin: string, baseUrl: string) => {
    await system().delete(s.organizations);
    await system().delete(s.setupCodes);
    harness.org = "";
    const code = await issueSetupCode(system() as never);
    state.origin = origin;
    return finishSetup(null, form({ code, ownerName: "Ana", ownerEmail: "ana@acme.test", orgName: "Acme", baseUrl }));
  };

  it("isn't https while the page is open over http, where its cookies would be dropped", async () => {
    const r = await finish("http://10.0.0.5:3000", "https://gustwork.acme.test");
    expect(r).toEqual({ error: expect.stringMatching(/^Open https:\/\/gustwork\.acme\.test\/setup in your browser and finish setup there/) });
    // Nothing is saved, and the code still works.
    expect(await system().select().from(s.organizations)).toEqual([]);
    expect(await system().select().from(s.setupCodes)).toHaveLength(1);
  });

  it.each([
    ["http://10.0.0.5:3000", "http://10.0.0.5:3000"],
    ["https://gustwork.acme.test", "https://gustwork.acme.test"],
  ])("from %s can be %s", async (origin, baseUrl) => {
    await expect(finish(origin, baseUrl)).rejects.toThrow("NEXT_REDIRECT");
    expect(await system().select().from(s.organizations)).toMatchObject([{ name: "Acme", baseUrl }]);
  });
});
