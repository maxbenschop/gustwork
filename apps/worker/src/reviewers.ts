import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { effectiveReviewers, parseTeamDefaults, type ReviewerChoice } from "@gustwork/core";
import { customReviewers, teams, type Db } from "@gustwork/db";
import { eq } from "drizzle-orm";

/** Whether `name` is a preset: a file in `<promptsDir>/reviewers/`. */
export const presetIn = (promptsDir: string) => async (name: string) =>
  /^[a-z0-9][a-z0-9-]*$/.test(name) &&
  (await access(resolve(promptsDir, "reviewers", `${name}.md`)).then(
    () => true,
    () => false,
  ));

/**
 * The reviewers a run in `ws` asks for (gustwork#220), before the organization's required ones:
 * the workspace's own choice, else its team's default. A reviewer another business unit owns is
 * dropped, in case the workspace moved to another team since it was chosen. A name that is
 * neither a preset nor a saved reviewer is dropped too: it was deleted, or never existed, and
 * versions left under its name must not run as the organization's.
 */
export async function runReviewers(db: Db, ws: { teamId: string | null; review: { reviewers?: string[] } }, isPreset: (name: string) => Promise<boolean>): Promise<string[]> {
  const [[team], saved] = await Promise.all([
    ws.teamId ? db.select({ defaults: teams.defaults, unitId: teams.unitId }).from(teams).where(eq(teams.id, ws.teamId)) : Promise.resolve([]),
    db.select({ name: customReviewers.name, unitId: customReviewers.unitId }).from(customReviewers),
  ]);
  const fromTeam = parseTeamDefaults(team?.defaults).reviewers;
  const names = [...new Set([...(ws.review.reviewers ?? []), ...(fromTeam ?? [])])];
  const all: ReviewerChoice[] = [];
  for (const name of names) {
    // A preset's name always means the preset, as in the web app's customReviewer.
    const known = (await isPreset(name)) ? { name, unitId: null } : saved.find((r) => r.name === name);
    if (known) all.push(known);
  }
  return effectiveReviewers(ws.review.reviewers, fromTeam, all, team?.unitId ?? null);
}
