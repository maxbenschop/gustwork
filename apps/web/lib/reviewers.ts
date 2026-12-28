import { readdir } from "node:fs/promises";
import { offeredReviewers, type ReviewerChoice } from "@gustwork/core";
import { customReviewers } from "@gustwork/db";
import { asc } from "drizzle-orm";
import { cache } from "react";
import { db } from "./db";
import { reviewerPromptsDir } from "./repo-dirs";

/** The reviewer presets in prompts/reviewers/, by name ("correctness", "security", ...). */
export async function reviewerPresets(): Promise<string[]> {
  const files = await readdir(reviewerPromptsDir()).catch(() => [] as string[]);
  return files.filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
}

/** What the review-pr blueprint runs when a workspace picks no reviewers. */
export const DEFAULT_REVIEWERS = ["correctness", "tests", "security", "api-design"];

/**
 * Every reviewer in the organization: the presets (the organization's), then the ones saved in
 * Gustwork (gustwork#220), each with the business unit that owns it. A saved one never shares a
 * preset's name (`createReviewer`), so names are unique.
 */
export const reviewerChoices = cache(async (): Promise<ReviewerChoice[]> => {
  const [presets, saved] = await Promise.all([reviewerPresets(), db.select({ name: customReviewers.name, unitId: customReviewers.unitId }).from(customReviewers).orderBy(asc(customReviewers.name))]);
  return [...presets.map((name) => ({ name, unitId: null })), ...saved.filter((r) => !presets.includes(r.name))];
});

/** The reviewers a workspace (or a team) in `unitId` may pick: the organization's and its own unit's. */
export async function reviewersFor(unitId: string | null | undefined): Promise<ReviewerChoice[]> {
  return offeredReviewers(await reviewerChoices(), unitId);
}
