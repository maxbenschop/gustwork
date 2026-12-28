import { BLUEPRINT_SYNC_QUEUE, CODE_INDEX_QUEUE, type CodeHost, type CodeHostKind } from "@gustwork/core";
import { bitbucketConnections, codeRepos, encryptSecret, organizations, withOrganization, workspaces } from "@gustwork/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeHosts, type CodeHosts } from "../src/code-hosts";
import { codeIndex } from "../src/code-index";
import { scopedTestDb } from "./scoped-db";

/* The code search jobs' wiring (HALL-151: split out of index.ts): discovery over every connected host, and indexing one repository. */

process.env.GUSTWORK_SECRET_KEY ??= Buffer.alloc(32, 7).toString("base64");
const { db, system, orgId, close } = await scopedTestDb();
afterAll(close);

const host = (repos: string[]): CodeHost => ({
  web: "https://github.com",
  repos: async () => repos.map((repo) => ({ repo, defaultBranch: "main" })),
  head: async () => ({ defaultBranch: "main", commit: "a".repeat(40) }),
  files: async function* () {},
});

function setup(connected: CodeHostKind[], repos: string[] = ["acme/api"]) {
  const sent: { queue: string; data: Record<string, unknown>; key: string }[] = [];
  const lines: string[] = [];
  const hosts = {
    kind: () => "github",
    kinds: () => ["github", "gitlab"],
    connected: (k?: CodeHostKind) => (k ? connected.includes(k) : connected.length > 0),
    codeHost: () => host(repos),
  } as unknown as CodeHosts;
  const index = codeIndex({
    db,
    hosts,
    send: async (queue, data, opts) => void sent.push({ queue, data: data as Record<string, unknown>, key: opts.singletonKey }),
    log: { log: (...a: unknown[]) => void lines.push(a.map(String).join(" ")), warn: (...a: unknown[]) => void lines.push(a.map(String).join(" ")) },
  });
  return { index, sent, lines };
}

describe("code index jobs", () => {
  beforeEach(async () => {
    await system.execute(sql`truncate code_repos cascade`);
  });

  it("with no code host connected: says so once per start, indexes nothing, and doesn't fail the job", async () => {
    const { index, sent, lines } = setup([]);
    await index.handle({ discover: true });
    await index.handle({ discover: true });
    expect(lines.filter((l) => l.startsWith("[code-search] no code host is connected"))).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it("discovery on a connected host records its repositories and queues each for the organization in scope", async () => {
    const { index, sent, lines } = setup(["github"]);
    await withOrganization(orgId, () => index.handle({ discover: true }));
    expect((await system.select({ repo: codeRepos.repo }).from(codeRepos)).map((r) => r.repo)).toEqual(["acme/api"]);
    expect(sent).toEqual([{ queue: CODE_INDEX_QUEUE, data: expect.objectContaining({ repo: "acme/api", organizationId: orgId }), key: expect.stringContaining(`${orgId}:`) }]);
    expect(lines.some((l) => l.includes("GitHub: 1 new"))).toBe(true);
  });

  it("indexing a repository whose host was disconnected since it was queued does nothing", async () => {
    await system.insert(codeRepos).values({ organizationId: orgId, repo: "acme/api", defaultBranch: "main", codeHost: "gitlab" });
    const { index, lines } = setup(["github"]);
    await index.handle({ repo: "acme/api" });
    expect(lines).toEqual([]);
  });

  describe("on Bitbucket Cloud, which lists repositories by workspace only (gustwork#392)", () => {
    const COMMIT = "b".repeat(40);
    beforeEach(async () => {
      await system.execute(sql`truncate workspaces, bitbucket_connections cascade`);
      await system.update(organizations).set({ defaultCodeHost: null });
    });
    afterEach(() => vi.unstubAllGlobals());

    /** One sweep of an install with `env`, against a Bitbucket that has the workspace `acme`. Returns the addresses asked for, the repositories indexed and the ones queued. */
    async function sweep(env: Record<string, string>) {
      const asked: string[] = [];
      vi.stubGlobal("fetch", async (input: string | URL) => {
        const path = String(input).replace("https://api.bitbucket.org/2.0", "");
        asked.push(path.split("?")[0]!);
        if (path.startsWith("/repositories/acme?")) return Response.json({ values: ["acme/api", "acme/web"].map((full_name) => ({ full_name, mainbranch: { name: "main", target: { hash: COMMIT } } })) });
        return Response.json({ type: "error", error: { message: "Resource not found" } }, { status: 404 });
      });
      const log = { log: () => {}, warn: () => {} };
      const hosts = codeHosts({ db, env, hosted: () => false, log });
      const sent: string[] = [];
      const index = codeIndex({ db, hosts, send: async (_queue, data) => void sent.push((data as { repo: string }).repo), log });
      await withOrganization(orgId, async () => {
        await hosts.refresh();
        await index.handle({ discover: true });
      });
      return { asked, sent, indexed: (await system.select({ repo: codeRepos.repo }).from(codeRepos).orderBy(codeRepos.repo)).map((r) => r.repo) };
    }

    it("lists the workspaces its repositories are in, on an install that names none", async () => {
      await system.insert(workspaces).values([{ organizationId: orgId, name: "API", repo: "acme/api" }, { organizationId: orgId, name: "Site", repo: "elsewhere/site" }]);
      expect(await sweep({ BITBUCKET_TOKEN: "t" })).toEqual({ asked: ["/repositories/acme", "/repositories/elsewhere"], sent: ["acme/api", "acme/web"], indexed: ["acme/api", "acme/web"] });
    });

    it("lists the one the connection names, whether BITBUCKET_WORKSPACE says it or setup stored it", async () => {
      expect(await sweep({ BITBUCKET_TOKEN: "t", BITBUCKET_WORKSPACE: "acme" })).toMatchObject({ asked: ["/repositories/acme"], indexed: ["acme/api", "acme/web"] });
      await system.insert(bitbucketConnections).values({ organizationId: orgId, webUrl: "https://bitbucket.org", scopePath: "acme", username: "bot", tokenEnc: encryptSecret("t"), webhookSecretEnc: "x" });
      expect(await sweep({})).toMatchObject({ asked: ["/repositories/acme"], indexed: ["acme/api", "acme/web"] });
    });

    it("asks for nothing more about a repository indexed at its newest commit", async () => {
      await sweep({ BITBUCKET_TOKEN: "t", BITBUCKET_WORKSPACE: "acme" });
      await system.update(codeRepos).set({ status: "ready", commitSha: COMMIT }).where(eq(codeRepos.repo, "acme/api"));
      await system.update(codeRepos).set({ status: "ready", commitSha: "a".repeat(40) }).where(eq(codeRepos.repo, "acme/web"));
      expect(await sweep({ BITBUCKET_TOKEN: "t", BITBUCKET_WORKSPACE: "acme" })).toMatchObject({ asked: ["/repositories/acme"], sent: ["acme/web"] });
    });
  });

  it("asks for a workspace's blueprints, one sync per workspace", async () => {
    const { index, sent } = setup(["github"]);
    await withOrganization(orgId, () => index.enqueueBlueprintSync("ws-1"));
    expect(sent).toEqual([{ queue: BLUEPRINT_SYNC_QUEUE, data: { workspaceId: "ws-1", organizationId: orgId }, key: "ws-1" }]);
  });
});
