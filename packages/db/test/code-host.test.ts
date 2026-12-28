/** gustwork#212: one install, several code hosts. A webhook finds only the workspaces on its own host. */
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { onCodeHost, recordDefaultCodeHost, recordedCodeHost } from "../src/code-host";
import { recordDeployment, recordMerge } from "../src/deploys";
import { organizations, pullRequests, runs, users, workspaces } from "../src/schema";
import { migratedPglite, pglitePool, pgliteSystemDb } from "../src/testing";
import { scopedDb } from "../src/tenancy";
import type { Db } from "../src/index";

describe("workspaces on a code host (Postgres)", () => {
  let db: Db;
  let pg: Awaited<ReturnType<typeof migratedPglite>>;
  let org: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    pg = await migratedPglite();
    db = pgliteSystemDb(pg);
    [{ id: org }] = (await db.insert(organizations).values({ name: "Acme" }).returning({ id: organizations.id })) as [{ id: string }];
    const [me] = await db.insert(users).values({ organizationId: org, name: "Sam", email: "sam@example.com" }).returning();
    // The same path on three hosts: one made before gustwork#212 (no host), one on GitLab, one on Bitbucket Data Center.
    // Each has a pull request open: `pull_requests` is still unique per repository path and number, so they differ.
    let number = 6;
    for (const [name, codeHost] of [["legacy", null], ["gitlab", "gitlab"], ["bitbucket", "bitbucket-dc"]] as const) {
      const [ws] = await db.insert(workspaces).values({ name, repo: "acme/shop", codeHost }).returning();
      ids[name] = ws!.id;
      const [run] = await db.insert(runs).values({ workspaceId: ws!.id, blueprint: "implement-plan", model: "m", harness: "auto", createdBy: me!.id }).returning();
      await db.insert(pullRequests).values({ runId: run!.id, workspaceId: ws!.id, repo: "acme/shop", number: number++, url: "u", title: name, base: "main", head: `gustwork/${name}` });
      ids[`${name}:run`] = run!.id;
    }
  }, 60_000);

  const names = async (kind: Parameters<typeof onCodeHost>[0]["kind"], fallback: Parameters<typeof onCodeHost>[0]["fallback"]) =>
    (await db.select({ name: workspaces.name }).from(workspaces).where(onCodeHost({ kind, fallback })).orderBy(workspaces.name)).map((w) => w.name);

  it("counts a workspace without a host as on the install's default", async () => {
    expect(await names("github", "github")).toEqual(["legacy"]);
    expect(await names("gitlab", "github")).toEqual(["gitlab"]);
    expect(await names("gitlab", "gitlab")).toEqual(["gitlab", "legacy"]);
  });

  it("treats Bitbucket Cloud and Data Center as one connection", async () => {
    expect(await names("bitbucket", "github")).toEqual(["bitbucket"]);
    expect(await names("bitbucket-dc", "github")).toEqual(["bitbucket"]);
  });

  it("records a merge on the host it happened on only", async () => {
    // #6 is the default host's: a GitLab merge with that number is someone else's merge request.
    expect(await recordMerge(db, { repo: "acme/shop", number: 6, mergeSha: "a".repeat(40), mergedAt: new Date() }, { kind: "gitlab", fallback: "github" })).toEqual({ runId: null, attached: 0 });
    const merged = await recordMerge(db, { repo: "acme/shop", number: 7, mergeSha: "b".repeat(40), mergedAt: new Date() }, { kind: "gitlab", fallback: "github" });
    expect(merged.runId).toBe(ids["gitlab:run"]);
    const shas = await db.select({ ws: pullRequests.workspaceId, sha: pullRequests.mergeSha }).from(pullRequests).where(sql`${pullRequests.mergeSha} is not null`);
    expect(shas).toEqual([{ ws: ids.gitlab, sha: "b".repeat(40) }]);
  });

  it("refuses a deploy from a host no workspace for the repository is on", async () => {
    const report = { repo: "acme/shop", sha: "c".repeat(40), environment: "production", status: "success" as const, url: null, logUrl: null, description: null, externalId: "x:1", pr: null };
    expect(await recordDeployment(db, org, report, "gitlab", { kind: "azure-devops", fallback: "github" })).toMatchObject({ recorded: false });
    expect(await recordDeployment(db, org, report, "gitlab", { kind: "gitlab", fallback: "github" })).toMatchObject({ recorded: true });
  });

  it("records the default host and pins the workspaces that name none to it", async () => {
    const scoped = scopedDb(pglitePool(pg), () => org);
    expect(await recordedCodeHost(scoped)).toBeNull();
    // Recording alone moves no workspace.
    expect(await recordDefaultCodeHost(scoped, "github", null)).toBe(0);
    expect(await recordedCodeHost(scoped)).toBe("github");
    expect(await names("github", "github")).toEqual(["legacy"]);
    // With a second host, the one that named none is pinned; a later default can't move it.
    expect(await recordDefaultCodeHost(scoped, null, "github")).toBe(1);
    expect(await names("github", "gitlab")).toEqual(["legacy"]);
    expect(await recordDefaultCodeHost(scoped, null, "github")).toBe(0);
  });
});
