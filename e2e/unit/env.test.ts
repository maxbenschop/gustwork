import { afterEach, describe, expect, it, vi } from "vitest";

// env.ts reads the environment when it is imported, so each case imports it fresh.
const CI_SETS = ["GITHUB_URL", "GITHUB_API_URL", "GUSTWORK_E2E_GITHUB_URL", "GUSTWORK_E2E_GITHUB_API_URL", "GUSTWORK_E2E_REGISTRY"];
async function load(vars: Record<string, string>) {
  vi.resetModules();
  // A CI runner sets GITHUB_API_URL itself; the cases say what they start from.
  for (const key of CI_SETS) vi.stubEnv(key, "");
  for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v);
  return import("../src/env");
}
afterEach(() => vi.unstubAllEnvs());

describe("where GitHub is", () => {
  it("is github.com when nothing is set", async () => {
    const { env, githubUrls } = await load({});
    expect([env.githubWeb, env.githubApi]).toEqual(["https://github.com", "https://api.github.com"]);
    expect(githubUrls({}).fromSettings).toEqual({ web: false, api: false });
  });
  it("derives a GitHub Enterprise Server's API from its web URL", async () => {
    const { env } = await load({ GUSTWORK_E2E_GITHUB_URL: "https://ghe.internal/" });
    expect([env.githubWeb, env.githubApi]).toEqual(["https://ghe.internal", "https://ghe.internal/api/v3"]);
  });
  it("takes an API URL as given", async () => {
    const { env } = await load({ GUSTWORK_E2E_GITHUB_URL: "https://ghe.internal", GUSTWORK_E2E_GITHUB_API_URL: "https://api.ghe.internal/" });
    expect(env.githubApi).toBe("https://api.ghe.internal");
  });
  it("falls back to the names Gustwork reads", async () => {
    const { env } = await load({ GITHUB_URL: "https://ghe.internal", GITHUB_API_URL: "https://ghe.internal/api/v3" });
    expect([env.githubWeb, env.githubApi]).toEqual(["https://ghe.internal", "https://ghe.internal/api/v3"]);
    expect((await load({ GITHUB_URL: "https://ghe.internal" })).env.githubApi).toBe("https://ghe.internal/api/v3");
  });
  it("doesn't pair the suite's web URL with an API URL the runner set for another GitHub", async () => {
    const { env } = await load({ GUSTWORK_E2E_GITHUB_URL: "https://ghe.internal", GITHUB_API_URL: "https://api.github.com" });
    expect(env.githubApi).toBe("https://ghe.internal/api/v3");
  });
  it("keeps api.github.com for github.com spelled out", async () => {
    const { env } = await load({ GUSTWORK_E2E_GITHUB_URL: "https://github.com" });
    expect(env.githubApi).toBe("https://api.github.com");
  });
});

describe("the suite's own GitHub calls", () => {
  it("go to the configured server: REST, GraphQL and nothing on github.com", async () => {
    await load({ GUSTWORK_E2E_GITHUB_URL: "https://ghe.internal", GUSTWORK_E2E_REPO: "acme/fixture", GUSTWORK_E2E_GITHUB_TOKEN: "ghp_person" });
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response("[]", { status: 200 });
    });
    const { gh, graphqlUrl } = await import("../src/github");
    await gh("GET", "/repos/acme/fixture");
    expect(urls).toEqual(["https://ghe.internal/api/v3/repos/acme/fixture"]);
    expect(graphqlUrl()).toBe("https://ghe.internal/api/graphql");
    expect(graphqlUrl("https://api.github.com")).toBe("https://api.github.com/graphql");
    vi.unstubAllGlobals();
  });
});

describe("the image registry", () => {
  it("is unset by default, so the published docker-compose.yml decides", async () => {
    expect((await load({})).env.registry).toBeUndefined();
    expect((await load({ GUSTWORK_E2E_REGISTRY: "registry.internal/gustwork/" })).env.registry).toBe("registry.internal/gustwork");
  });
});
