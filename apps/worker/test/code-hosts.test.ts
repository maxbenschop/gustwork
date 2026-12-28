import { organizations, scopedDb, workspaces } from "@gustwork/db";
import { migratedPglite, pglitePool, pgliteSystemDb } from "@gustwork/db/testing";
import { sql } from "drizzle-orm";
import { GitHubForge } from "@gustwork/forge-github";
import { GitLabForge } from "@gustwork/forge-gitlab";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { codeHosts } from "../src/code-hosts";
import { NotConnected } from "../src/scope";

/*
 * Which code host the worker reaches and how (HALL-151: split out of index.ts), against PGlite with the
 * real migrations. The handle is scoped to the organization, as the worker's is, so what it records lands there.
 */
const pg = await migratedPglite();
const system = pgliteSystemDb(pg);
const [org] = await system.insert(organizations).values({ name: "Acme" }).returning();
const db = Object.assign(scopedDb(pglitePool(pg, { role: null }), async () => org!.id), {
  reset: async () => void (await system.execute(sql`truncate workspaces cascade`)),
});
afterAll(async () => {
  await pg.close();
});

/** A worker's code hosts with only `env`, self-hosted, and its log lines. */
function hostsWith(env: Record<string, string>) {
  const lines: string[] = [];
  const log = { log: (...a: unknown[]) => void lines.push(a.map(String).join(" ")), warn: (...a: unknown[]) => void lines.push(a.map(String).join(" ")) };
  return { hosts: codeHosts({ db, env, hosted: () => false, log }), lines };
}

describe("code hosts", () => {
  beforeEach(async () => {
    await db.reset();
    await system.update(organizations).set({ defaultCodeHost: null });
  });

  it("with nothing connected: GitHub is the default, nothing is connected, and asking for a forge says how to connect one", async () => {
    const { hosts, lines } = hostsWith({});
    const timer = await hosts.start(60_000);
    clearInterval(timer);
    expect(hosts.kind()).toBe("github");
    expect(hosts.connected()).toBe(false);
    expect(hosts.connected("github")).toBe(false);
    expect(() => hosts.forgeFor("github")).toThrow(NotConnected);
    expect(() => hosts.forgeFor("github")).toThrow("GitHub isn't connected. An owner can connect it under Admin → Setup.");
    expect(() => hosts.syncForge()).toThrow(NotConnected);
    expect(() => hosts.codeHost()).toThrow(NotConnected);
    // Links still have somewhere to point.
    expect(hosts.hostWeb()).toBe("https://github.com");
    expect(lines).toContain("[github] not connected yet; runs fail until an owner connects GitHub under Admin → Setup.");
  });

  it("with GITHUB_TOKEN: GitHub is connected, warns about the personal token, and keeps one sync forge while the connection stays", async () => {
    const { hosts, lines } = hostsWith({ GITHUB_TOKEN: "ghp_test" });
    clearInterval(await hosts.start(60_000));
    expect(hosts.connected()).toBe(true);
    expect(hosts.forgeFor("github")).toBeInstanceOf(GitHubForge);
    expect(hosts.syncForge()).toBe(hosts.syncForge());
    expect(lines.some((l) => l.startsWith("[github] using GITHUB_TOKEN"))).toBe(true);
    // Re-reading an unchanged connection keeps the same object, so long-lived forges keep their caches.
    const before = hosts.connections().github;
    await hosts.refresh();
    expect(hosts.connections().github).toBe(before);
  });

  it("with GITLAB_TOKEN: GitLab is the default and is recorded as the organization's default host", async () => {
    const { hosts } = hostsWith({ GITLAB_TOKEN: "glpat-test", GITLAB_URL: "https://gitlab.example.com/" });
    await hosts.refresh();
    expect(hosts.kind()).toBe("gitlab");
    expect(hosts.connected("gitlab")).toBe(true);
    expect(hosts.forgeFor("gitlab")).toBeInstanceOf(GitLabForge);
    expect(hosts.hostWeb()).toBe("https://gitlab.example.com");
    // GitHub is not one of this install's hosts at all.
    expect(hosts.connected("github")).toBe(false);
    const [org] = await db.select({ kind: organizations.defaultCodeHost }).from(organizations);
    expect(org?.kind).toBe("gitlab");
  });

  it("hostOf: a workspace's own host, else the default", async () => {
    const { hosts } = hostsWith({ GITLAB_TOKEN: "glpat-test" });
    await hosts.refresh();
    expect(hosts.hostOf({ codeHost: null })).toBe("gitlab");
    expect(hosts.hostOf({ codeHost: "github" })).toBe("github");
  });

  it("with two hosts, pins the workspaces that name none to the default", async () => {
    await db.insert(workspaces).values({ organizationId: org!.id, name: "API", repo: "acme/api" });
    const { hosts, lines } = hostsWith({ GITHUB_TOKEN: "ghp_test", GITLAB_TOKEN: "glpat-test", GUSTWORK_CODE_HOST: "github" });
    await hosts.refresh();
    expect(hosts.kinds()).toEqual(expect.arrayContaining(["github", "gitlab"]));
    const [ws] = await db.select({ codeHost: workspaces.codeHost }).from(workspaces);
    expect(ws?.codeHost).toBe(hosts.kind());
    expect(lines.some((l) => l.includes("1 workspace kept on"))).toBe(true);
  });

  it("start never throws: a broken connection is said and retried", async () => {
    const lines: string[] = [];
    const broken = codeHosts({
      db: { select: () => { throw new Error("database down"); } } as never,
      env: {},
      hosted: () => false,
      log: { log: () => {}, warn: (...a: unknown[]) => void lines.push(a.map(String).join(" ")) },
    });
    clearInterval(await broken.start(60_000));
    expect(lines.some((l) => l.includes("[code host]") && l.includes("database down"))).toBe(true);
  });
});
