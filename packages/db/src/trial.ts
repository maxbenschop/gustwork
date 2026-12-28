/**
 * Hosted trials (HALL-56, docs/hosted.md section 2). A new hosted organization runs nothing until
 * its owner has proved a GitHub account, and one GitHub account starts at most one trial, so
 * signing up again with a new email or organization doesn't give the same person a fresh one.
 *
 * The record (`github_trials`) spans organizations, so it is reached only through two SECURITY
 * DEFINER functions that act on the handle's own scoped organization. Pass a scoped handle.
 */
import { sql } from "drizzle-orm";
import type { Db } from "./index";
import { planOf, sandboxHoursProblem } from "./limits";
import { isHosted } from "./tenancy";

interface Exec {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
}

export interface Trial {
  githubLogin: string;
  startedAt: Date;
}

/** The scoped organization's trial, or null when it hasn't started one. */
export async function trialOf(db: Exec): Promise<Trial | null> {
  const res = (await db.execute(sql`select github_login, started_at from gustwork_trial()`)) as { rows: { github_login: string; started_at: Date | string }[] };
  const row = res.rows[0];
  return row ? { githubLogin: row.github_login, startedAt: new Date(row.started_at) } : null;
}

export type StartTrialResult = "started" | "already" | "used";

/**
 * Starts the scoped organization's trial with a GitHub account its owner has just proved (the
 * GitHub App's user authorization). `already`: the organization has a trial; `used`: this GitHub
 * account started another organization's trial, including one since deleted.
 */
export async function startTrial(db: Exec, github: { id: number; login: string }, byUserId: string | null): Promise<StartTrialResult> {
  if (!Number.isSafeInteger(github.id) || github.id <= 0 || !github.login) throw new Error("Not a GitHub account");
  const res = (await db.execute(sql`select gustwork_start_trial(${github.id}::bigint, ${github.login}, ${byUserId}::uuid) as result`)) as { rows: { result: StartTrialResult }[] };
  return res.rows[0]!.result;
}

export const TRIAL_NEEDS_GITHUB =
  "Your trial starts when an owner of this organization verifies their GitHub account under Admin → Setup. Until then Gustwork can't start runs.";

/**
 * Why the organization can't start a run, or null. Only hosted organizations on the trial plan
 * need a trial; one the operator moved to a paid plan (organization_plans) doesn't, and a
 * self-hosted install never does.
 */
export async function trialProblem(db: Db, hosted = isHosted()): Promise<string | null> {
  if (!hosted) return null;
  if ((await planOf(db)).period !== "trial") return null;
  return (await trialOf(db)) ? null : TRIAL_NEEDS_GITHUB;
}

/**
 * Why the organization can't start new work, or null: no trial started yet, or its plan's sandbox
 * hours used up (a trial's allowance, or this month's). The web app checks it before queueing a run,
 * the worker before starting one and before each further PR of a stack (decision 4). Hosted only.
 */
export async function planProblem(db: Db, hosted = isHosted()): Promise<string | null> {
  return (await trialProblem(db, hosted)) ?? (await sandboxHoursProblem(db, { hosted }));
}
