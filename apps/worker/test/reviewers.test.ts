import { businessUnits, customReviewers, organizations, reviewerLive, reviewerVersions, teams } from "@gustwork/db";
import { beforeAll, describe, expect, it } from "vitest";
import { livePrompt } from "../src/evals";
import { runReviewers } from "../src/reviewers";
import { testDb } from "./db";

/** Which reviewers a run asks for (gustwork#220): the workspace's, else its team's defaults, never another unit's or a leftover name. */
describe("runReviewers", () => {
  let db: Awaited<ReturnType<typeof testDb>>;
  const presets = new Set(["correctness", "security"]);
  const isPreset = async (name: string) => presets.has(name);
  let payments = "";
  let platform = "";

  beforeAll(async () => {
    db = await testDb();
    const [org] = await db.select({ id: organizations.id }).from(organizations).limit(1);
    const organizationId = org!.id;
    const [fin] = await db.insert(businessUnits).values({ organizationId, name: "Finance" }).returning();
    const [eng] = await db.insert(businessUnits).values({ organizationId, name: "Engineering" }).returning();
    const [t1] = await db.insert(teams).values({ organizationId, name: "Payments", unitId: fin!.id, defaults: { reviewers: ["pci", "security"] } }).returning();
    const [t2] = await db.insert(teams).values({ organizationId, name: "Platform", unitId: eng!.id, defaults: { reviewers: ["pci", "correctness"] } }).returning();
    payments = t1!.id;
    platform = t2!.id;
    await db.insert(customReviewers).values({ organizationId, name: "pci", unitId: fin!.id });
    // "old-unit" has versions but no saved reviewer: its unit (and so the reviewer) was deleted.
    const [v] = await db.insert(reviewerVersions).values({ organizationId, reviewer: "old-unit", version: 1, prompt: "Old prompt.", note: "" }).returning();
    await db.insert(reviewerLive).values({ organizationId, reviewer: "old-unit", versionId: v!.id });
    await db.insert(reviewerVersions).values({ organizationId, reviewer: "pci", version: 1, prompt: "PCI v1.", note: "" });
    await db.insert(reviewerVersions).values({ organizationId, reviewer: "pci", version: 2, prompt: "PCI v2.", note: "" });
    // Configuration reset it: nothing promoted.
    await db.insert(reviewerLive).values({ organizationId, reviewer: "pci", versionId: null });
  }, 120_000);

  it("uses the workspace's own reviewers", async () => {
    expect(await runReviewers(db, { teamId: payments, review: { reviewers: ["correctness", "pci"] } }, isPreset)).toEqual(["correctness", "pci"]);
  });

  it("falls back to the team's defaults when the workspace has none", async () => {
    expect(await runReviewers(db, { teamId: payments, review: {} }, isPreset)).toEqual(["pci", "security"]);
    expect(await runReviewers(db, { teamId: null, review: {} }, isPreset)).toEqual([]);
  });

  it("drops another unit's reviewer", async () => {
    expect(await runReviewers(db, { teamId: platform, review: { reviewers: ["pci", "security"] } }, isPreset)).toEqual(["security"]);
    expect(await runReviewers(db, { teamId: platform, review: {} }, isPreset)).toEqual(["correctness"]);
  });

  it("drops a name that is neither a preset nor a saved reviewer, though versions are left under it", async () => {
    expect(await runReviewers(db, { teamId: payments, review: { reviewers: ["old-unit", "security"] } }, isPreset)).toEqual(["security"]);
  });

  it("runs a saved reviewer's newest version when none is promoted, as it has no file", async () => {
    expect(await livePrompt(db)("pci")).toBe("PCI v2.");
    // A preset with nothing promoted still loads its file (livePrompt answers nothing).
    expect(await livePrompt(db)("security")).toBeUndefined();
  });
});
