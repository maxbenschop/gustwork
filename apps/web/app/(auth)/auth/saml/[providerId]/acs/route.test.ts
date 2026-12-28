/**
 * The owner's "Test sign-in" for a SAML provider. The IdP comes back with a cross-site POST, which
 * carries no SameSite=Lax session cookie, so the ACS must not depend on the session: the owner who
 * started the test (a same-site GET, with the session) is named in the encrypted state cookie.
 */
import { resolveRole } from "@gustwork/core";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = { id: "org-1", baseUrl: "https://g.acme.com" };
const OWNER = { id: "u-owner", name: "Olu", email: "olu@acme.com", organizationId: ORG.id, role: resolveRole("owner"), teams: [], leads: [] };
const MEMBER = { ...OWNER, id: "u-member", role: resolveRole("member") };

const state = vi.hoisted(() => ({
  session: null as unknown,
  actors: {} as Record<string, unknown>,
  updates: [] as unknown[],
  audits: [] as unknown[],
  assertions: new Set<string>(),
  signIns: 0,
  provider: { id: "p-1", kind: "saml", organizationId: "org-1", name: "Okta", enabled: false, issuer: "http://www.okta.com/x" } as Record<string, unknown>,
}));

vi.mock("server-only", () => ({}));
vi.mock("@gustwork/db", async (orig) => ({
  ...(await orig<typeof import("@gustwork/db")>()),
  encryptSecret: (v: string) => Buffer.from(v).toString("base64url"),
  decryptSecret: (v: string) => {
    if (!v) throw new Error("empty");
    return Buffer.from(v, "base64url").toString();
  },
}));
vi.mock("@gustwork/auth", async (orig) => ({
  ...(await orig<typeof import("@gustwork/auth")>()),
  beginSaml: async (_s: unknown, _sp: unknown, p: Record<string, unknown>) => ({ url: "https://idp.example.com/sso", pending: { providerId: "p-1", requestId: "_req1", ...p } }),
  finishSaml: async () => ({
    claims: { sub: "olu@acme.com", email: "olu@acme.com", emailVerified: true, name: "Olu", raw: {} },
    assertionId: `_a${state.assertions.size}`,
    expiresAt: new Date(Date.now() + 600_000),
    idpInitiated: false,
    nameIdFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
  }),
  recordAssertion: async (_db: unknown, _p: string, id: string) => (state.assertions.has(id) ? false : (state.assertions.add(id), true)),
}));
vi.mock("@/lib/auth", () => ({
  requestOrganization: async () => ORG,
  // Like the real one: no session cookie means a redirect to the sign-in page.
  currentUser: async () => {
    if (!state.session) throw new Error("NEXT_REDIRECT /sign-in");
    return state.session;
  },
  actorFor: async (id: string) => state.actors[id] ?? null,
}));
vi.mock("@/lib/db", () => ({
  db: { update: () => ({ set: (v: unknown) => ({ where: async () => void state.updates.push(v) }) }) },
}));
vi.mock("@/lib/audit", () => ({ audit: async (_a: unknown, e: unknown) => void state.audits.push(e) }));
vi.mock("@/lib/identity-providers", () => ({ loadProvider: async () => state.provider, samlSettings: () => ({ providerId: "p-1", name: "Okta" }) }));
vi.mock("@/lib/sso", () => ({ completeSsoSignIn: async () => (state.signIns++, { ok: true }) }));
vi.mock("@/lib/sign-in", () => ({
  baseUrl: async () => ORG.baseUrl,
  cookieSecure: async () => true,
  SAML_COOKIE: "gustwork_saml",
  SIGN_IN_ERROR_COOKIE: "gustwork_sign_in_error",
}));

const begin = await import("../route");
const acs = await import("./route");
const params = Promise.resolve({ providerId: "p-1" });

/** Starts a test as whoever has the session, and returns the state cookie the browser would keep. */
async function startTest(): Promise<string> {
  const res = await begin.GET(new NextRequest("https://g.acme.com/auth/saml/p-1?test=1"), { params });
  expect(res.headers.get("location")).toBe("https://idp.example.com/sso");
  const cookie = res.cookies.get("gustwork_saml");
  expect(cookie?.sameSite).toBe("none");
  return cookie!.value;
}

/** The IdP's cross-site POST: the state cookie (SameSite=None) comes along, the session cookie doesn't. */
async function postFromIdp(samlCookie: string) {
  state.session = null;
  const body = new URLSearchParams({ SAMLResponse: "PHNhbWxwOlJlc3BvbnNlLz4=" });
  const req = new NextRequest("https://g.acme.com/auth/saml/p-1/acs", {
    method: "POST",
    body,
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: `gustwork_saml=${samlCookie}` },
  });
  return acs.POST(req, { params });
}

beforeEach(() => {
  state.session = null;
  state.actors = { [OWNER.id]: OWNER, [MEMBER.id]: MEMBER };
  state.updates = [];
  state.audits = [];
  state.assertions = new Set();
  state.signIns = 0;
});

describe("SAML test sign-in", () => {
  it("succeeds when the IdP posts back cross-site without the session cookie", async () => {
    state.session = OWNER;
    const res = await postFromIdp(await startTest());
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://g.acme.com/admin/security?tested=p-1");
    expect(state.updates).toEqual([{ testedAt: expect.any(Date) }]);
    expect(state.audits).toMatchObject([{ action: "sso.provider_tested" }]);
    expect(state.signIns).toBe(0);
  });

  it("refuses to start a test for someone who can't manage sign-in", async () => {
    state.session = MEMBER;
    const res = await begin.GET(new NextRequest("https://g.acme.com/auth/saml/p-1?test=1"), { params });
    expect(res.headers.get("location")).toBe("https://g.acme.com/admin/security");
    expect(res.cookies.get("gustwork_saml")).toBeUndefined();
  });

  it("refuses when the owner who started it is no longer an owner by the time the IdP answers", async () => {
    state.session = OWNER;
    const cookie = await startTest();
    state.actors[OWNER.id] = { ...OWNER, role: resolveRole("member") };
    const res = await postFromIdp(cookie);
    expect(res.headers.get("location")).toBe("https://g.acme.com/admin/security");
    expect(res.cookies.get("gustwork_sign_in_error")?.value).toBe("Only the owner can test single sign-on.");
    expect(state.updates).toEqual([]);
  });

  it("refuses when the owner was removed in the meantime", async () => {
    state.session = OWNER;
    const cookie = await startTest();
    delete state.actors[OWNER.id];
    const res = await postFromIdp(cookie);
    expect(res.cookies.get("gustwork_sign_in_error")?.value).toBe("Only the owner can test single sign-on.");
    expect(state.updates).toEqual([]);
  });
});
