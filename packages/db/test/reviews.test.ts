/**
 * HALL-22: re-requesting a review must not erase another reviewer's "Changes requested".
 * Runs on PGlite (in process) with Gustwork's schema, so the real upsert is exercised.
 */
import { sql } from "drizzle-orm";
import { evaluateApproval, type ApprovalRule } from "@gustwork/core";
import { and, eq } from "drizzle-orm";
import { migratedPglite, pgliteSystemDb } from "../src/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { requestReviews } from "../src/reviews";
import { organizations, planReviews, planVersions, plans, sessions, users, workspaces } from "../src/schema";
import * as schema from "../src/schema";
import type { Db } from "../src/index";

const rule: ApprovalRule = { required: 1, authorCanApprove: false, allowOverride: false };

describe("requestReviews (Postgres)", () => {
  let db: Db;
  const ids = { ana: "", chen: "", dana: "", version: "" };

  async function reviews() {
    return db.select().from(planReviews).where(eq(planReviews.planVersionId, ids.version));
  }
  async function status() {
    const rows = await reviews();
    return evaluateApproval(rule, { number: 1, authorId: ids.ana }, rows.map((r) => ({ reviewerId: r.reviewerId, reviewerName: r.reviewerName, state: r.state, canApprove: true })));
  }
  async function verdict(reviewerId: string, name: string, state: "approved" | "changes_requested", body: string) {
    // As recordReview in apps/web/app/actions.ts writes it.
    await db
      .insert(planReviews)
      .values({ planVersionId: ids.version, reviewerId, reviewerName: name, state, body })
      .onConflictDoUpdate({ target: [planReviews.planVersionId, planReviews.reviewerId], set: { state, body, reviewerName: name, updatedAt: new Date() } });
  }
  const row = async (reviewerId: string) => (await db.select().from(planReviews).where(and(eq(planReviews.planVersionId, ids.version), eq(planReviews.reviewerId, reviewerId))))[0]!;

  beforeAll(async () => {
    db = pgliteSystemDb(await migratedPglite());
    const [org] = await db.insert(organizations).values({ name: "Test" }).returning();
    const [ana, chen, dana] = await db
      .insert(users)
      .values(["Ana", "Chen", "Dana"].map((name) => ({ organizationId: org!.id, name, email: `${name.toLowerCase()}@test.dev` })))
      .returning();
    const [ws] = await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork" }).returning();
    const [s] = await db.insert(sessions).values({ workspaceId: ws!.id, title: "Plan" }).returning();
    const [p] = await db.insert(plans).values({ sessionId: s!.id, title: "Payouts" }).returning();
    const [v] = await db.insert(planVersions).values({ planId: p!.id, version: 1, content: "# Plan", createdBy: ana!.id }).returning();
    Object.assign(ids, { ana: ana!.id, chen: chen!.id, dana: dana!.id, version: v!.id });
  }, 60_000);

  it("a first request creates a 'requested' row with the note kept apart from the reviewer's comment", async () => {
    const result = await requestReviews(db, { planVersionId: ids.version, reviewers: [{ id: ids.chen, name: "Chen" }, { id: ids.dana, name: "Dana" }], note: "Mostly section 3.", requestedBy: ids.ana });
    expect(result.map((r) => r.previous)).toEqual([null, null]);
    expect(await row(ids.dana)).toMatchObject({ state: "requested", requestNote: "Mostly section 3.", body: "" });
  });

  it("re-requesting keeps 'Changes requested' and its comment, so the hand-off stays blocked until Dana approves", async () => {
    // 1. Chen approves and Dana requests changes: blocked.
    await verdict(ids.chen, "Chen", "approved", "");
    await verdict(ids.dana, "Dana", "changes_requested", "Add a rollback step before step 4.");
    expect((await status()).met).toBe(false);

    // 2. The author re-requests Dana's review (and Chen's, whose approval must also stay).
    const result = await requestReviews(db, { planVersionId: ids.version, reviewers: [{ id: ids.chen, name: "Chen" }, { id: ids.dana, name: "Dana" }], note: "Fixed it, please look again.", requestedBy: ids.ana });
    expect(result).toEqual([
      { reviewerId: ids.chen, reviewerName: "Chen", previous: "approved" },
      { reviewerId: ids.dana, reviewerName: "Dana", previous: "changes_requested" },
    ]);

    // 3. Dana's verdict and comment survive; the request note sits beside them.
    expect(await row(ids.dana)).toMatchObject({ state: "changes_requested", body: "Add a rollback step before step 4.", requestNote: "Fixed it, please look again." });
    expect(await row(ids.chen)).toMatchObject({ state: "approved" });

    // 4. Still blocked: 1 approval, but Dana's changes are still requested.
    const blocked = await status();
    expect(blocked).toMatchObject({ met: false, approvals: 1, changesRequestedBy: ["Dana"] });

    // 5. Dana approves: unblocked.
    await verdict(ids.dana, "Dana", "approved", "");
    expect((await status()).met).toBe(true);
  });
});
