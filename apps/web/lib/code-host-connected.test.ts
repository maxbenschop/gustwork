/**
 * gustwork#340: whether anything connects a workspace's code host, asked before a session starts,
 * against a real Postgres (PGlite). Installs configured in .env or from Admin → Setup pass.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ org: "", pg: null as unknown }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => {}, delete: () => {}, has: () => false }),
  headers: async () => new Headers({ host: "gustwork.test" }),
}));
vi.mock("@/lib/db", async () => {
  const { contextDb } = await import("@gustwork/db");
  const { pglitePool } = await import("@gustwork/db/testing");
  const pool = { connect: () => pglitePool(state.pg as PGlite).connect() };
  return { db: contextDb(() => state.org, pool), currentOrganizationId: async () => state.org, requestOrganizationId: async () => state.org };
});

const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
const { schema: s } = await import("@gustwork/db");
const { assertConnected, notConnected } = await import("./code-host");
const { UserError } = await import("./result");

const onDefault = { codeHost: null };
const VARS = ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_PRIVATE_KEY_PATH", "GITHUB_TOKEN", "GITLAB_TOKEN", "BITBUCKET_TOKEN", "BITBUCKET_URL", "AZURE_DEVOPS_ORG", "AZURE_DEVOPS_TOKEN", "GUSTWORK_CODE_HOST"];

beforeAll(async () => {
  state.pg = await migratedPglite();
  const [org] = await pgliteSystemDb(state.pg as PGlite).insert(s.organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning();
  state.org = org!.id;
}, 120_000);
beforeEach(() => {
  for (const v of VARS) vi.stubEnv(v, "");
});
afterEach(() => vi.unstubAllEnvs());

describe("notConnected", () => {
  it("says what to do on a fresh install, as an error the CLI and forms print as is", async () => {
    const why = "GitHub isn't connected. An owner can connect it under Admin → Setup.";
    expect(await notConnected(onDefault)).toBe(why);
    const err = await assertConnected(onDefault).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserError);
    expect((err as Error).message).toBe(why);
  });

  it.each([
    ["GITHUB_TOKEN", { GITHUB_TOKEN: "t" }],
    ["a GitHub App whose key only the worker can read", { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY_PATH: "/not/here.pem" }],
    ["GITLAB_TOKEN", { GITLAB_TOKEN: "t" }],
    ["BITBUCKET_TOKEN", { BITBUCKET_TOKEN: "t" }],
    ["Bitbucket Data Center", { BITBUCKET_TOKEN: "t", BITBUCKET_URL: "https://bitbucket.acme.com" }],
    ["Azure DevOps", { AZURE_DEVOPS_ORG: "acme", AZURE_DEVOPS_TOKEN: "t" }],
  ])("lets an install with %s start work", async (_name, env: Record<string, string>) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    expect(await notConnected(onDefault)).toBeNull();
    await expect(assertConnected(onDefault)).resolves.toBeUndefined();
  });

  it("asks about the workspace's own host, not the install's default", async () => {
    vi.stubEnv("GITHUB_TOKEN", "t");
    expect(await notConnected({ codeHost: "gitlab" })).toBe("GitLab isn't connected. An owner can connect it under Admin → Setup, or set GITLAB_TOKEN.");
    expect(await notConnected({ codeHost: "github" })).toBeNull();
  });

  it("counts a connection stored from Admin → Setup", async () => {
    await pgliteSystemDb(state.pg as PGlite).insert(s.githubApps).values({ organizationId: state.org, appId: "1", slug: "gustwork", name: "Gustwork", webUrl: "https://github.com", apiUrl: "https://api.github.com", htmlUrl: "https://github.com/apps/gustwork", owner: "acme", privateKeyEnc: "x" });
    expect(await notConnected(onDefault)).toBeNull();
  });
});
