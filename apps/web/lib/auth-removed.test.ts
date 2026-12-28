/**
 * Who the current person is (#3): the person behind a valid session, read from the database on
 * every request. Removing someone takes effect on their next request; the session rules themselves are tested
 * against real SQL in packages/auth/test/sessions.test.ts.
 */
import { getTableName, type Table } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[][]>,
  actAs: undefined as string | undefined,
  session: null as null | { sessionId: string; userId: string; organizationId: string },
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "gustwork_act_as" && state.actAs ? { value: state.actAs } : name === "gustwork_session" ? { value: "cookie" } : undefined) }),
  headers: async () => new Headers({ "x-gustwork-path": "/runs" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock("./audit", () => ({ audit: async () => {} }));
vi.mock("@gustwork/auth", async (orig) => ({
  ...(await orig<typeof import("@gustwork/auth")>()),
  organizationRow: async () => ORG,
  validateSession: async () => state.session,
}));

/** Answers each select with the next queued result for the table it reads. React's `cache` doesn't memoize outside a request, so lookups repeat. */
vi.mock("./db", () => {
  const query = (table?: string): object =>
    new Proxy(() => {}, {
      get: (_t, prop) => {
        if (prop === "then") return (resolve: (v: unknown) => void) => resolve(table ? (state.rows[table]?.shift() ?? []) : []);
        if (prop === "catch") return () => query(table);
        return (...args: unknown[]) => (prop === "from" ? query(getTableName(args[0] as Table)) : query(table));
      },
    });
  return { db: query(), currentOrganizationId: async () => "org", requestOrganizationId: async () => "org" };
});

const ORG = { id: "org", name: "Acme", createdAt: new Date(), setupCompletedAt: new Date(), baseUrl: null, sessionDays: 14 };
const auth = await import("./auth");
const person = (id: string, role: string, status: "active" | "removed") => ({ id, org: ORG.id, organizationId: ORG.id, name: id, email: `${id}@acme.com`, role, status, lastActiveAt: new Date() });
const signedInAs = (userId: string) => (state.session = { sessionId: "s", userId, organizationId: ORG.id });

beforeEach(() => {
  state.rows = {};
  state.actAs = undefined;
  state.session = null;
  process.env.GUSTWORK_ALLOW_ACT_AS = "1";
});

describe("current person", () => {
  it("is nobody without a session: the request goes to sign-in and comes back", async () => {
    await expect(auth.currentUser()).rejects.toThrow("redirect /sign-in?next=%2Fruns");
  });

  it("is the signed-in person", async () => {
    signedInAs("ana");
    state.rows = { users: [[person("ana", "member", "active")]], team_members: [[]], roles: [[]] };
    expect((await auth.currentUser()).id).toBe("ana");
  });

  it("is refused once removed, even with a session that is still in the database", async () => {
    signedInAs("ana");
    state.rows = { users: [[person("ana", "member", "removed")]], team_members: [[]], roles: [[]] };
    await expect(auth.currentUser()).rejects.toThrow("redirect /sign-in");
  });

  it("never becomes a removed person through View as", async () => {
    signedInAs("sam");
    state.actAs = "ana";
    state.rows = { users: [[person("ana", "member", "removed")], [person("sam", "owner", "active")]], team_members: [[]], roles: [[]] };
    expect((await auth.currentUser()).id).toBe("sam");
  });

  it("can view as an active person in development, while signed in", async () => {
    signedInAs("sam");
    state.actAs = "ana";
    state.rows = { users: [[person("ana", "member", "active")], [person("ana", "member", "active")]], team_members: [[]], roles: [[]] };
    expect((await auth.currentUser()).id).toBe("ana");
  });
});
