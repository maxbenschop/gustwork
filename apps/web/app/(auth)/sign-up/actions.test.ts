/**
 * HALL-49 review: the sign-up email link and the address stored for a new organization come from
 * configuration, never from headers a client can set (X-Forwarded-Host, X-Forwarded-Proto, Host).
 * Otherwise a forged header would send a victim's verification link to another site, or store a
 * wrong scheme or port as the organization's address for good.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  headers: {} as Record<string, string>,
  sent: [] as { to: string; text: string }[],
  orgUrls: [] as string[],
  terms: null as { termsUrl: string; privacyUrl: string; version: string } | null,
  requests: [] as { termsVersion?: string | null }[],
  audits: [] as { data?: Record<string, unknown> }[],
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT ${to}`), { digest: "NEXT_REDIRECT", to });
  },
  notFound: () => {
    throw Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_NOT_FOUND" });
  },
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers(state.headers) }));
vi.mock("@/lib/db", () => ({ db: {}, requestOrganizationId: async () => null }));
vi.mock("@/lib/audit", () => ({ audit: async (_who: unknown, e: { data?: Record<string, unknown> }) => void state.audits.push(e) }));
vi.mock("@/lib/auth", () => ({ activeMember: async () => ({ userId: "u1" }) }));
vi.mock("@/lib/sign-in", () => ({
  emailSignInAvailable: () => true,
  mailer: () => ({ send: async (m: { to: string; text: string }) => void state.sent.push(m) }),
}));
vi.mock("@gustwork/db", () => ({
  isHosted: () => process.env.GUSTWORK_HOSTED === "1",
  withOrganization: async (_id: string, fn: () => unknown) => fn(),
  hostedTerms: () => state.terms,
}));
vi.mock("@gustwork/auth", () => ({
  SIGNUP_CODE_MINUTES: 30,
  requestSignUp: async (_db: unknown, values: { email: string }, meta: { termsVersion?: string | null }) => {
    state.requests.push(meta);
    return { ok: true, email: values.email, token: "tok", code: "123456" };
  },
  signUpEmail: ({ link }: { link: string }) => ({ subject: "Sign up", text: link }),
  completeSignUp: async (_db: unknown, _proof: unknown, opts: { orgUrl: (slug: string) => string }) => {
    state.orgUrls.push(opts.orgUrl("acme"));
    return { ok: true, slug: "acme", organizationId: "o1", userId: "u1", email: "ada@acme.test", orgName: "Acme", termsVersion: state.terms?.version ?? null };
  },
  issueServerSignInLink: async () => ({ ok: true, token: "signin" }),
}));

const { startSignUp, verifySignUpCode } = await import("./actions");

const FORGED = { host: "gustwork.test", "x-forwarded-host": "evil.example", "x-forwarded-proto": "http" };

const form = (fields: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
};

beforeEach(() => {
  process.env.GUSTWORK_HOSTED = "1";
  process.env.GUSTWORK_HOSTED_DOMAIN = "gustwork.test";
  delete process.env.GUSTWORK_URL;
  state.sent = [];
  state.orgUrls = [];
  state.terms = null;
  state.requests = [];
  state.audits = [];
});
afterEach(() => {
  delete process.env.GUSTWORK_HOSTED;
  delete process.env.GUSTWORK_HOSTED_DOMAIN;
  delete process.env.GUSTWORK_URL;
});

describe("sign-up addresses", () => {
  it("email a link on the configured sign-up host, whatever the forwarded headers say", async () => {
    state.headers = FORGED;
    const r = await startSignUp(null, form({ ownerName: "Ada", email: "ada@acme.test", orgName: "Acme", slug: "acme" }));
    expect(r?.sent).toBe("ada@acme.test");
    expect(state.sent[0]!.text).toBe("https://gustwork.test/sign-up/verify?token=tok");
  });

  it("store and redirect to the organization's address from configuration, not forwarded headers", async () => {
    state.headers = { ...FORGED, "x-forwarded-host": "gustwork.test:8443" };
    const err = await verifySignUpCode(null, form({ email: "ada@acme.test", code: "123456" })).catch((e) => e);
    expect(state.orgUrls).toEqual(["https://acme.gustwork.test"]);
    expect(err.to).toBe("https://acme.gustwork.test/auth/email?token=signin");
  });

  it("take the scheme and port from GUSTWORK_URL when it names the sign-up host (local work)", async () => {
    process.env.GUSTWORK_URL = "http://gustwork.test:3000";
    state.headers = FORGED;
    await startSignUp(null, form({ ownerName: "Ada", email: "ada@acme.test", orgName: "Acme", slug: "acme" }));
    expect(state.sent[0]!.text).toBe("http://gustwork.test:3000/sign-up/verify?token=tok");
    await verifySignUpCode(null, form({ email: "ada@acme.test", code: "123456" })).catch(() => {});
    expect(state.orgUrls).toEqual(["http://acme.gustwork.test:3000"]);
  });
});

describe("sign-up regions (HALL-54)", () => {
  afterEach(() => {
    delete process.env.GUSTWORK_REGIONS;
    delete process.env.GUSTWORK_REGION;
  });

  it("sends a sign-up for another region to that region's deployment before emailing anything", async () => {
    process.env.GUSTWORK_REGIONS = "eu=https://gustwork.test,us=https://us.gustwork.test";
    state.headers = { host: "gustwork.test" };
    const err = await startSignUp(null, form({ ownerName: "Ada", email: "ada@acme.test", orgName: "Acme", slug: "acme", region: "us" })).catch((e) => e);
    expect(err.to).toBe("https://us.gustwork.test/sign-up?orgName=Acme&slug=acme");
    expect(state.sent).toEqual([]);
  });

  it("refuses a region that isn't listed, and signs up here for this region", async () => {
    process.env.GUSTWORK_REGIONS = "eu=https://gustwork.test,us=https://us.gustwork.test";
    state.headers = { host: "gustwork.test" };
    const bad = await startSignUp(null, form({ ownerName: "Ada", email: "ada@acme.test", orgName: "Acme", slug: "acme", region: "mars" }));
    expect(bad).toMatchObject({ field: "region" });
    const here = await startSignUp(null, form({ ownerName: "Ada", email: "ada@acme.test", orgName: "Acme", slug: "acme", region: "eu" }));
    expect(here?.sent).toBe("ada@acme.test");
  });
});

describe("sign-up terms (HALL-55)", () => {
  const ada = { ownerName: "Ada", email: "ada@acme.test", orgName: "Acme", slug: "acme" };

  it("asks nothing when no terms are configured", async () => {
    state.headers = { host: "gustwork.test" };
    expect((await startSignUp(null, form(ada)))?.sent).toBe("ada@acme.test");
    expect(state.requests[0]!.termsVersion).toBeUndefined();
  });

  it("refuses the form without the box ticked, and emails nothing", async () => {
    state.terms = { termsUrl: "https://gustwork.test/terms", privacyUrl: "https://gustwork.test/privacy", version: "2027-01-15" };
    state.headers = { host: "gustwork.test" };
    const r = await startSignUp(null, form(ada));
    expect(r).toMatchObject({ field: "terms", values: { email: "ada@acme.test" } });
    expect(state.sent).toEqual([]);
    expect(state.requests).toEqual([]);
  });

  it("records the accepted version with the request and in the audit log", async () => {
    state.terms = { termsUrl: "https://gustwork.test/terms", privacyUrl: "https://gustwork.test/privacy", version: "2027-01-15" };
    state.headers = { host: "gustwork.test" };
    expect((await startSignUp(null, form({ ...ada, terms: "on" })))?.sent).toBe("ada@acme.test");
    expect(state.requests[0]!.termsVersion).toBe("2027-01-15");
    await verifySignUpCode(null, form({ email: "ada@acme.test", code: "123456" })).catch(() => {});
    expect(state.audits[0]!.data).toMatchObject({ via: "sign_up", termsVersion: "2027-01-15" });
  });
});
