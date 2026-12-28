import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: [] as { href: string }[],
  baseUrl: null as string | null,
  headers: {} as Record<string, string>,
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers(state.headers) }));
vi.mock("@/lib/auth", () => ({
  currentUser: async () => ({ id: "u1" }),
  organization: async () => ({ id: "o1", baseUrl: state.baseUrl }),
}));
vi.mock("@/lib/db", () => ({
  db: { update: () => ({ set: () => ({ where: () => ({ returning: async () => state.rows }) }) }) },
}));

import { GET } from "./route";

/** Behind a proxy, the request URL is the address the server listens on. */
const open = async () => {
  const res = await GET(new Request("http://0.0.0.0:3000/inbox/n1"), { params: Promise.resolve({ id: "n1" }) });
  expect(res.status).toBe(307);
  return res.headers.get("location");
};

describe("opening an inbox item behind a proxy", () => {
  beforeEach(() => {
    state.rows = [{ href: "/w/w1/s/s1?plan=2" }];
    state.baseUrl = "https://gustwork.test";
    state.headers = {};
    vi.stubEnv("GUSTWORK_URL", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("goes to the address saved in Gustwork", async () => {
    vi.stubEnv("GUSTWORK_URL", "https://env.gustwork.test");
    expect(await open()).toBe("https://gustwork.test/w/w1/s/s1?plan=2");
  });

  it("uses GUSTWORK_URL when no address is saved", async () => {
    state.baseUrl = null;
    vi.stubEnv("GUSTWORK_URL", "https://env.gustwork.test");
    expect(await open()).toBe("https://env.gustwork.test/w/w1/s/s1?plan=2");
  });

  it("uses the proxy's forwarded address when neither is set", async () => {
    state.baseUrl = null;
    state.headers = { host: "0.0.0.0:3000", "x-forwarded-host": "proxy.gustwork.test", "x-forwarded-proto": "https" };
    expect(await open()).toBe("https://proxy.gustwork.test/w/w1/s/s1?plan=2");
  });

  it("goes to the inbox for an unknown item or a link out of Gustwork", async () => {
    state.rows = [];
    expect(await open()).toBe("https://gustwork.test/inbox");
    state.rows = [{ href: "//evil.example/x" }];
    expect(await open()).toBe("https://gustwork.test/inbox");
  });
});
