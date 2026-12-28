/**
 * Connecting Bitbucket from Admin → Setup (gustwork#392): Bitbucket Cloud lists repositories by
 * workspace only, so the form asks which one. Against a real Postgres (PGlite) as a signed-in
 * owner, with a Bitbucket Cloud whose only workspace is `acme` and a token that may not read its own
 * account, as repository and project access tokens can't.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => (await import("@/test/admin-actions")).nextNavigation());
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());

const { audited, form, resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { POST } = await import("./route");
const { hostRepos } = await import("@/lib/setup");
const { bitbucketConnection } = await import("@/lib/code-host");

let owner: Awaited<ReturnType<typeof resetDb>>["acme"]["owner"];
let organizationId: string;
let asked: string[];

beforeAll(startDb, 120_000);
beforeEach(async () => {
  vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64"));
  for (const name of ["BITBUCKET_TOKEN", "BITBUCKET_URL", "BITBUCKET_WORKSPACE", "BITBUCKET_WEBHOOK_SECRET", "GITHUB_TOKEN", "GITHUB_APP_ID", "GITLAB_TOKEN", "AZURE_DEVOPS_ORG", "GUSTWORK_CODE_HOST", "GUSTWORK_URL"]) vi.stubEnv(name, "");
  asked = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = String(input);
    asked.push(url.replace("https://api.bitbucket.org/2.0", ""));
    if (url === "https://git.acme.test/rest/api/latest/application-properties") return Response.json({ version: "9.4.0", displayName: "Bitbucket" }, { headers: { "x-ausername": "svc_gustwork" } });
    if (url.endsWith("/user")) return Response.json({ type: "error", error: { message: "Your credentials lack one or more required privilege scopes." } }, { status: 403, headers: { "x-oauth-scopes": "repository:write, pullrequest:write, webhook" } });
    if (url.includes("/repositories/acme?")) return Response.json({ values: [{ full_name: "acme/api", mainbranch: { name: "main" } }] });
    return Response.json({ type: "error", error: { message: "Resource not found" } }, { status: 404 });
  });
  const { acme } = await resetDb();
  owner = acme.owner;
  organizationId = acme.org.id;
  await signInAs(owner);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Sends the form, and returns what the page then says: the notice or the error in the address it goes back to. */
async function connect(fields: Record<string, string>) {
  const res = await POST(new Request("https://gustwork.test/admin/setup/bitbucket/connect", { method: "POST", body: form({ token: "a-token", server: "", expiresAt: "", ...fields }) }));
  const to = new URL(res.headers.get("location")!);
  return to.searchParams.get("error") ?? to.searchParams.get("notice");
}
const stored = () => system().select({ scopePath: s.bitbucketConnections.scopePath, username: s.bitbucketConnections.username, webUrl: s.bitbucketConnections.webUrl, createdAt: s.bitbucketConnections.createdAt }).from(s.bitbucketConnections);
const before = (values: Partial<typeof s.bitbucketConnections.$inferInsert> = {}) =>
  system().insert(s.bitbucketConnections).values({ organizationId, webUrl: "https://bitbucket.org", username: "from before", tokenEnc: "x", webhookSecretEnc: "x", createdAt: new Date("2026-01-05T00:00:00Z"), ...values });

describe("connecting Bitbucket Cloud", { timeout: 30_000 }, () => {
  it("asks for the workspace, checks the token against it, and lists its repositories from then on", async () => {
    expect(await connect({ scope: "https://bitbucket.org/Acme/api" })).toBe("bitbucket-connected");
    expect(asked).toEqual(["/user", "/repositories/acme?pagelen=1"]);
    expect(await stored()).toMatchObject([{ scopePath: "acme", username: "access token" }]);
    expect((await audited("bitbucket.connected", owner)).data).toMatchObject({ scopePath: "acme" });
    expect(await bitbucketConnection()).toMatchObject({ workspace: "acme" });
    expect(await hostRepos("bitbucket")).toEqual({ repos: [{ fullName: "acme/api", defaultBranch: "main", private: false }], error: null });
  });

  it("says what is missing or wrong, and stores nothing", async () => {
    expect(await connect({ scope: "" })).toBe("Fill in the workspace: the part after bitbucket.org/ in its address.");
    expect(asked).toEqual([]);
    expect(await connect({ scope: "acmee" })).toContain('no workspace called "acmee"');
    expect(await stored()).toEqual([]);
  });

  it("Data Center has no workspaces", async () => {
    expect(await connect({ server: "https://git.acme.test" })).toBe("bitbucket-connected");
    expect(await stored()).toMatchObject([{ scopePath: "", username: "svc_gustwork", webUrl: "https://git.acme.test" }]);
  });
});

describe("a Bitbucket Cloud connection from before setup asked for the workspace", { timeout: 30_000 }, () => {
  it("is replaced by the one that names it, and stays as old as it was", async () => {
    await before();
    expect(await connect({ scope: "acme" })).toBe("bitbucket-connected");
    expect(await stored()).toMatchObject([{ scopePath: "acme", username: "access token", createdAt: new Date("2026-01-05T00:00:00Z") }]);
  });

  it("lists the workspaces Gustwork already works in, or says why it can't list any", async () => {
    vi.stubEnv("BITBUCKET_TOKEN", "a-token");
    expect(await hostRepos("bitbucket")).toEqual({ repos: null, error: expect.stringContaining("BITBUCKET_WORKSPACE") });
    await system().insert(s.workspaces).values({ organizationId, name: "API", repo: "acme/api" });
    expect((await hostRepos("bitbucket")).repos).toEqual([{ fullName: "acme/api", defaultBranch: "main", private: false }]);
  });
});

describe("connecting while another workspace is connected", { timeout: 30_000 }, () => {
  it("refuses while that connection works, and replaces one that can't be read any more", async () => {
    expect(await connect({ scope: "acme" })).toBe("bitbucket-connected");
    await system().update(s.bitbucketConnections).set({ scopePath: "other" });
    expect(await connect({ scope: "acme" })).toContain("disconnect it first");
    // A token sealed with a key this install no longer has: setup shows the form again, so it has to work.
    await system().update(s.bitbucketConnections).set({ tokenEnc: "x" });
    expect(await connect({ scope: "acme" })).toBe("bitbucket-connected");
    expect(await stored()).toMatchObject([{ scopePath: "acme" }]);
  });
});
