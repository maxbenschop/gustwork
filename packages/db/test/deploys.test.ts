/** HALL-5: following agent PRs past merge, on PGlite with Gustwork's schema (docs/deploys.md). */
import type { DeployReport } from "@gustwork/core";
import { eq, sql } from "drizzle-orm";
import { migratedPglite, pgliteSystemDb } from "../src/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { recordDeployment, recordMerge, refreshRunDeploys } from "../src/deploys";
import * as schema from "../src/schema";
import { deployments, organizations, pullRequests, runs, sessions, users, workspaces } from "../src/schema";
import type { Db } from "../src/index";

const sha = (c: string) => c.repeat(40);
const report = (over: Partial<DeployReport> = {}): DeployReport => ({
  repo: "acme/shop",
  sha: sha("a"),
  environment: "production",
  status: "success",
  url: null,
  logUrl: null,
  description: null,
  externalId: "github:1",
  pr: null,
  ...over,
});

describe("deploys (Postgres)", () => {
  let db: Db;
  let org: string;
  let runId: string;

  beforeAll(async () => {
    db = pgliteSystemDb(await migratedPglite());
    [{ id: org }] = (await db.insert(organizations).values({ name: "Acme" }).returning({ id: organizations.id })) as [{ id: string }];
    const [me] = await db.insert(users).values({ organizationId: org, name: "Sam", email: "sam@example.com" }).returning();
    // The workspace keeps GitHub's spelling; webhooks and the API arrive lower-cased.
    const [ws] = await db.insert(workspaces).values({ name: "Shop", repo: "Acme/Shop" }).returning();
    const [run] = await db.insert(runs).values({ workspaceId: ws!.id, blueprint: "implement-plan", model: "m", harness: "auto", createdBy: me!.id }).returning();
    runId = run!.id;
    await db.insert(pullRequests).values({ runId, workspaceId: ws!.id, repo: "Acme/Shop", number: 7, url: "https://github.com/Acme/Shop/pull/7", title: "T", base: "main", head: "gustwork/x" });
  }, 60_000);

  it("refuses deploys of repositories no workspace uses", async () => {
    expect(await recordDeployment(db, org, report({ repo: "acme/other" }), "github")).toEqual({ recorded: false, reason: "No workspace in Gustwork uses acme/other." });
  });

  it("keeps a deploy that arrives before the merge, and attaches it once the merge commit is known", async () => {
    const early = await recordDeployment(db, org, report({ status: "in_progress" }), "github");
    expect(early).toMatchObject({ recorded: true, runId: null });
    const merged = await recordMerge(db, { repo: "acme/shop", number: 7, mergeSha: sha("a"), mergedAt: new Date() });
    expect(merged).toEqual({ runId, attached: 1 });
    const [pr] = await db.select().from(pullRequests).where(eq(pullRequests.number, 7));
    expect(pr!.mergeSha).toBe(sha("a"));
  });

  it("ignores merges of pull requests Gustwork didn't open", async () => {
    expect(await recordMerge(db, { repo: "acme/shop", number: 99, mergeSha: sha("b"), mergedAt: new Date() })).toEqual({ runId: null, attached: 0 });
  });

  it("never moves a finished deploy back to in progress, but keeps every report in its history", async () => {
    await recordDeployment(db, org, report({ status: "failure", description: "Canary errors; rolled back" }), "github");
    const late = await recordDeployment(db, org, report({ status: "in_progress" }), "github");
    expect(late).toMatchObject({ recorded: true, runId, status: "failure" });
    const [row] = await db.select().from(deployments).where(eq(deployments.externalId, "github:1"));
    expect(row!.history.map((h) => h.status)).toEqual(["in_progress", "failure", "in_progress"]);
    expect(row!.description).toBe("Canary errors; rolled back");
  });

  it("tells the caller once when a run turns bad, and not again for the same status", async () => {
    const first = await refreshRunDeploys(db, runId);
    expect(first.status).toBe("failure");
    expect(first.turnedBad).toMatchObject({ run: { id: runId }, deploy: { environment: "production" } });
    const again = await refreshRunDeploys(db, runId);
    expect(again).toEqual({ status: "failure", sessionId: null, turnedBad: null });
    const [run] = await db.select({ deployStatus: runs.deployStatus }).from(runs).where(eq(runs.id, runId));
    expect(run!.deployStatus).toBe("failure");
  });

  it("returns the run's session on every refresh, so its page can be told about any deploy change", async () => {
    const [ws] = await db.select({ id: workspaces.id }).from(workspaces);
    const [s] = await db.insert(sessions).values({ workspaceId: ws!.id, title: "Checkout" }).returning({ id: sessions.id });
    await db.update(runs).set({ sessionId: s!.id }).where(eq(runs.id, runId));
    const r = await refreshRunDeploys(db, runId);
    expect(r).toMatchObject({ status: "failure", sessionId: s!.id, turnedBad: null });
    await db.update(runs).set({ sessionId: null }).where(eq(runs.id, runId));
  });

  it("adds no step for a repeated report, but takes the pull request and links it brings", async () => {
    const base = { sha: sha("d"), environment: "preview", externalId: null };
    const send = async (over: Partial<DeployReport>) => {
      await recordDeployment(db, org, report({ ...base, ...over }), "api");
      const [row] = await db.select().from(deployments).where(eq(deployments.sha, sha("d")));
      return row!;
    };
    const steps = (row: typeof deployments.$inferSelect) => row.history.map((h) => [h.status, h.description]);

    const first = await send({ description: "canary 10%" });
    expect(first.runId).toBeNull();
    const again = await send({ description: "canary 10%", pr: 7, url: "https://deploys.example.com/1" });
    expect(again.history).toEqual(first.history);
    expect(again.updatedAt).toEqual(first.updatedAt);
    expect(again).toMatchObject({ runId, url: "https://deploys.example.com/1" });
    // No description keeps the one it has, so nothing changed either.
    expect(steps(await send({}))).toEqual([["success", "canary 10%"]]);

    const more = await send({ description: "canary 100%" });
    expect(steps(more)).toEqual([["success", "canary 10%"], ["success", "canary 100%"]]);
    expect(more.updatedAt.getTime()).toBeGreaterThan(first.updatedAt.getTime());

    // Deploying again and ending the same way is a new attempt, not a repeat.
    await send({ status: "in_progress" });
    expect(steps(await send({ description: "canary 100%" })).map(([status]) => status)).toEqual(["success", "success", "in_progress", "success"]);
  });

  it("matches an API report that names the pull request directly", async () => {
    const r = await recordDeployment(db, org, report({ sha: sha("c"), environment: "staging", externalId: null, pr: 7, status: "success" }), "api");
    expect(r).toMatchObject({ recorded: true, runId, status: "success" });
  });
});
