/** Who gets past the proxy without a session: sign-in pages and signed webhooks, nothing else. */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ setUp: true, session: false, hosted: false, org: "00000000-0000-4000-8000-000000000001" as string | null, block: null as string | null, deleting: false }));

vi.mock("@gustwork/auth", () => ({
  SESSION_COOKIE: "gustwork_session",
  organizationFor: async () => state.org,
  isSetUp: async () => state.setUp,
  validateSession: async () => (state.session ? { userId: "u" } : null),
}));
vi.mock("@gustwork/db", () => ({
  orgDb: () => ({}), resolverDb: () => ({}), isHosted: () => state.hosted, blockMessage: (s: { message: string } | null) => s?.message ?? null,
  organizationState: async () => (state.block ? { message: state.block, deletionRequestedAt: state.deleting ? new Date() : null } : null),
}));

const { proxy } = await import("./proxy");

const request = (path: string, method = "GET", host = "gustwork.test") => new NextRequest(`https://${host}${path}`, { method, headers: { host } });
/** NextResponse.next() marks the response; anything else answered the request itself. */
const passed = (res: Response) => res.headers.get("x-middleware-next") === "1";

beforeEach(() => {
  state.setUp = true;
  state.session = false;
  state.hosted = false;
  state.org = "00000000-0000-4000-8000-000000000001";
  state.block = null;
  state.deleting = false;
  delete process.env.GUSTWORK_HOSTED;
  delete process.env.GUSTWORK_HOSTED_DOMAIN;
  delete (globalThis as { __gustworkSetUp?: Set<string> }).__gustworkSetUp;
});

describe("proxy", () => {
  it("lets a GitHub webhook delivery through to its route without a session", async () => {
    expect(passed(await proxy(request("/api/webhooks/github", "POST")))).toBe(true);
  });

  it("answers health checks without a session, before setup too", async () => {
    expect(passed(await proxy(request("/api/health")))).toBe(true);
    state.setUp = false;
    expect(passed(await proxy(request("/api/health")))).toBe(true);
    expect((await proxy(request("/api/healthz"))).headers.get("location")).toBe("https://gustwork.test/setup");
  });

  it("still refuses other requests without a session", async () => {
    const post = await proxy(request("/api/runs", "POST"));
    expect(post.status).toBe(401);
    // Only the webhooks folder is open, not paths that merely start like it.
    expect((await proxy(request("/api/webhooks-admin", "POST"))).status).toBe(401);
    const page = await proxy(request("/w/abc"));
    expect(page.headers.get("location")).toBe("https://gustwork.test/sign-in?next=%2Fw%2Fabc");
  });

  it("lets signed-in people through", async () => {
    state.session = true;
    expect(passed(await proxy(request("/w/abc")))).toBe(true);
  });

  it("enforces the policy with each request's own nonce, in the header the browser and Next.js both read", async () => {
    const send = async () => {
      const req = request("/sign-in");
      // A caller's own policy, in either header, must not reach Next.js.
      req.headers.set("content-security-policy-report-only", "script-src 'nonce-caller'");
      req.headers.set("x-nonce", "caller");
      const res = await proxy(req);
      const policy = res.headers.get("content-security-policy")!;
      expect(policy).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
      // It replaces next.config.ts's header, so it must refuse framing itself.
      expect(policy).toContain("frame-ancestors 'none'");
      expect(res.headers.get("content-security-policy-report-only")).toBeNull();
      const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(policy)![1];
      // How NextResponse.next() hands request headers on.
      expect(res.headers.get("x-middleware-request-content-security-policy")).toBe(policy);
      expect(res.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
      expect(res.headers.get("x-middleware-override-headers")!.split(",")).not.toContain("content-security-policy-report-only");
      return nonce;
    };
    const first = await send();
    expect(first).not.toBe("caller");
    expect(await send()).not.toBe(first);
  });

  it("doesn't serve sign-up on a self-hosted install", async () => {
    state.setUp = false;
    expect((await proxy(request("/sign-up"))).headers.get("location")).toBe("https://gustwork.test/setup");
    state.setUp = true;
    expect((await proxy(request("/sign-up"))).headers.get("location")).toBe("https://gustwork.test/sign-in?next=%2Fsign-up");
  });
});

describe("proxy on hosted", () => {
  beforeEach(() => {
    state.hosted = true;
    process.env.GUSTWORK_HOSTED = "1";
    process.env.GUSTWORK_HOSTED_DOMAIN = "gustwork.test";
  });

  it("serves sign-up, and only sign-up, on the bare hosted domain", async () => {
    state.org = null;
    expect(passed(await proxy(request("/sign-up")))).toBe(true);
    expect(passed(await proxy(request("/sign-up", "POST")))).toBe(true);
    expect(passed(await proxy(request("/sign-up/verify?token=x")))).toBe(true);
    expect((await proxy(request("/"))).headers.get("location")).toBe("https://gustwork.test/sign-up");
    expect((await proxy(request("/setup"))).status).toBe(404);
    expect((await proxy(request("/sign-in"))).status).toBe(404);
    expect((await proxy(request("/w/abc"))).status).toBe(404);
  });

  it("answers 404 at an address with no organization, or with another organization's session", async () => {
    state.org = null;
    expect((await proxy(request("/sign-up", "GET", "nobody.gustwork.test"))).status).toBe(404);
    expect((await proxy(request("/", "GET", "globex.gustwork.test"))).status).toBe(404);
  });

  it("serves the source page without a session, on the bare domain and an organization's address", async () => {
    expect(passed(await proxy(request("/source", "GET", "acme.gustwork.test")))).toBe(true);
    state.org = null;
    expect(passed(await proxy(request("/source")))).toBe(true);
  });

  it("closes an organization being deleted to everyone, signed in or not (HALL-54)", async () => {
    // A different organization id from the other tests, so the proxy's short cache doesn't answer.
    state.org = "00000000-0000-4000-8000-0000000000b1";
    state.session = true;
    state.block = "This organization is being deleted.";
    state.deleting = true;
    for (const path of ["/", "/sign-in", "/api/v1/runs", "/w/abc", "/admin/organization", "/admin/organization/export"]) {
      const res = await proxy(request(path, "GET", "acme.gustwork.test"));
      expect(res.status, path).toBe(403);
      expect(await res.text()).toMatch(/being deleted\.$/);
    }
  });

  it("closes a suspended organization except for signing in and Admin → Organization, so its owner can still leave", async () => {
    state.org = "00000000-0000-4000-8000-0000000000b2";
    state.block = "This organization is suspended. Contact Gustwork support.";
    for (const path of ["/", "/api/v1/runs", "/w/abc", "/admin/organizations"]) {
      const res = await proxy(request(path, "GET", "acme.gustwork.test"));
      expect(res.status, path).toBe(403);
      expect(await res.text()).toMatch(/suspended.*export or delete it at \/admin\/organization/);
    }
    expect(passed(await proxy(request("/sign-in", "GET", "acme.gustwork.test")))).toBe(true);
    expect(passed(await proxy(request("/auth/email?token=x", "GET", "acme.gustwork.test")))).toBe(true);
    // Admin → Organization still needs a session; the page itself checks manage_organization.
    expect((await proxy(request("/admin/organization/export", "GET", "acme.gustwork.test"))).headers.get("location")).toBe(
      "https://acme.gustwork.test/sign-in?next=%2Fadmin%2Forganization%2Fexport",
    );
    state.session = true;
    expect(passed(await proxy(request("/admin/organization", "GET", "acme.gustwork.test")))).toBe(true);
    expect(passed(await proxy(request("/admin/organization", "POST", "acme.gustwork.test")))).toBe(true);
    expect(passed(await proxy(request("/admin/organization/export", "GET", "acme.gustwork.test")))).toBe(true);
  });

  it("sends people at an organization's address to its sign-in page", async () => {
    expect((await proxy(request("/", "GET", "acme.gustwork.test"))).headers.get("location")).toBe("https://acme.gustwork.test/sign-in");
    state.session = true;
    expect(passed(await proxy(request("/", "GET", "acme.gustwork.test")))).toBe(true);
  });
});
