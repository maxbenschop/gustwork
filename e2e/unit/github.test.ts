import { afterEach, describe, expect, it, vi } from "vitest";

// env.ts reads the environment when it is imported, so each case imports the modules fresh.
async function load(vars: Record<string, string>, answers: Record<string, number>) {
  vi.resetModules();
  for (const [k, v] of Object.entries({ GUSTWORK_E2E_REPO: "acme/product", GUSTWORK_E2E_GITHUB_TOKEN: "ghp_person", ...vars })) vi.stubEnv(k, v);
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: { method: string }) => {
    const path = new URL(url).pathname;
    calls.push(`${init.method} ${path}`);
    const status = answers[path] ?? 500;
    return new Response(JSON.stringify(status === 200 ? [] : { message: "no" }), { status });
  });
  return { ...(await import("../src/github")), calls };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const MARKER = "/repos/acme/product/contents/.gustwork-e2e-fixture";
const COMMITS = "/repos/acme/product/commits";

describe("before the fixture repository is reset", () => {
  it("goes ahead on a repository that has the fixture's marker file", async () => {
    const { assertFixtureTarget } = await load({}, { [MARKER]: 200 });
    await expect(assertFixtureTarget()).resolves.toBeUndefined();
  });
  it("goes ahead on a repository without commits: the first publish", async () => {
    const { assertFixtureTarget } = await load({}, { [MARKER]: 404, [COMMITS]: 409 });
    await expect(assertFixtureTarget()).resolves.toBeUndefined();
  });
  it("stops on any other repository, before closing or pushing anything", async () => {
    const { resetFixture, calls } = await load({}, { [MARKER]: 404, [COMMITS]: 200 });
    await expect(resetFixture()).rejects.toThrow(/acme\/product is not the fixture repository.*GUSTWORK_E2E_ADOPT_REPO=acme\/product/s);
    expect(calls).toEqual([`GET ${MARKER}`, `GET ${COMMITS}`]);
  });
  it("takes over a repository with commits only when it is named", async () => {
    const answers = { [MARKER]: 404, [COMMITS]: 200 };
    await expect((await load({ GUSTWORK_E2E_ADOPT_REPO: "acme/other" }, answers)).assertFixtureTarget()).rejects.toThrow(/not the fixture/);
    await expect((await load({ GUSTWORK_E2E_ADOPT_REPO: "Acme/Product" }, answers)).assertFixtureTarget()).resolves.toBeUndefined();
  });
  it("doesn't take a failed lookup for an empty repository", async () => {
    const { assertFixtureTarget } = await load({}, { [MARKER]: 401 });
    await expect(assertFixtureTarget()).rejects.toThrow(/401/);
  });
  it("ships the marker with the fixture, so a published fixture is recognised on the next run", async () => {
    const { FIXTURE_MARKER } = await load({}, {});
    const { existsSync } = await import("node:fs");
    const { paths } = await import("../src/env");
    expect(existsSync(`${paths.fixture}/${FIXTURE_MARKER}`)).toBe(true);
  });
});
