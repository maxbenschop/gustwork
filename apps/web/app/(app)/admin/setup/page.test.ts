/**
 * Admin → Setup says which code hosts are in beta (gustwork#397): every host except GitHub, wherever
 * its step is drawn. Against a real Postgres (PGlite), the page rendered to the text it would send.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => ({ ...(await import("@/test/admin-actions")).nextNavigation(), usePathname: () => "/", useRouter: () => ({ refresh: () => {} }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());

const { resetDb, signInAs, startDb } = await import("@/test/admin-actions");
const { pageText } = await import("@/test/page-text");
const { default: SetupPage } = await import("./page");

const VARS = ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_PRIVATE_KEY_PATH", "GITHUB_TOKEN", "GITLAB_TOKEN", "BITBUCKET_TOKEN", "BITBUCKET_URL", "BITBUCKET_WORKSPACE", "AZURE_DEVOPS_ORG", "AZURE_DEVOPS_TOKEN", "GUSTWORK_CODE_HOST"];
const setup = async (host?: string) => pageText(await SetupPage({ searchParams: Promise.resolve(host ? { host } : {}) }));
/** The names that carry the label: "Connect GitLab" for a step to finish, "GitLab" for a connected host. */
const beta = (text: string) => [...text.matchAll(/((?:Connect\s+)?(?:GitHub|GitLab|Bitbucket|Azure DevOps))\s+(?:badge\s+|neutral\s+)+Beta\b/g)].map((m) => m[1]!.replace(/\s+/g, " "));

beforeAll(startDb, 120_000);
beforeEach(async () => {
  for (const v of VARS) vi.stubEnv(v, "");
  // No code host answers (and none is asked again): what the page says about a host doesn't depend on its repositories.
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
  await signInAs((await resetDb()).acme.owner);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("which code hosts are in beta", { timeout: 30_000 }, () => {
  it("says nothing on GitHub's step", async () => {
    const text = await setup();
    expect(text).toContain("Create GitHub App");
    expect(beta(text)).toEqual([]);
  });

  it.each([
    ["gitlab", "GitLab"],
    ["bitbucket", "Bitbucket"],
    ["azure-devops", "Azure DevOps"],
  ])("labels the step of %s before anything is filled in", async (host, name) => {
    expect(beta(await setup(host))).toEqual([`Connect ${name}`]);
  });

  it("labels a connected host, and another one that is being added", async () => {
    vi.stubEnv("GITHUB_TOKEN", "t");
    vi.stubEnv("GITLAB_TOKEN", "t");
    expect(beta(await setup("bitbucket"))).toEqual(["GitLab", "Connect Bitbucket"]);
  });

  it("labels the default host, and not GitHub next to it", async () => {
    vi.stubEnv("GUSTWORK_CODE_HOST", "gitlab");
    vi.stubEnv("GITLAB_TOKEN", "t");
    vi.stubEnv("GITHUB_TOKEN", "t");
    expect(beta(await setup())).toEqual(["Connect GitLab"]);
  });
});
