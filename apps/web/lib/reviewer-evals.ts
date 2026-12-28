import "server-only";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { BUILTIN_VERSION, type EvalCaseType } from "@gustwork/core";
import { customReviewers, evalCases, evalResults, evalRuns, reviewerLive, reviewerVersions } from "@gustwork/db";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { visibleWorkspaceIds } from "./access";
import { organization } from "./auth";
import { db } from "./db";
import { reviewerPromptsDir } from "./repo-dirs";

/** Reviewer presets are the files in prompts/reviewers/; saved versions and the promoted one live in the database. */
const dir = reviewerPromptsDir;

export const isReviewerName = (name: string) => /^[a-z0-9][a-z0-9-]*$/.test(name);

/** The presets: files in prompts/reviewers/. */
export async function reviewerNames(): Promise<string[]> {
  const files = await readdir(dir()).catch(() => []);
  return files.filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).filter(isReviewerName).sort();
}

/**
 * A reviewer saved in Gustwork (gustwork#220), with the business unit that owns it; null for a
 * preset or no such reviewer. A preset's name always means the preset.
 */
export async function customReviewer(name: string) {
  if (!isReviewerName(name) || (await builtinPrompt(name)) !== null) return null;
  const [row] = await db.select().from(customReviewers).where(eq(customReviewers.name, name));
  return row ?? null;
}

/** The names of every reviewer saved in Gustwork, whoever owns it. */
export async function savedReviewerNames(): Promise<string[]> {
  return (await db.select({ name: customReviewers.name }).from(customReviewers)).map((r) => r.name);
}

/** Who owns a reviewer, for `checkIn`: its business unit, or the organization for presets. */
export async function reviewerOwner(name: string): Promise<{ unitId: string | null }> {
  return { unitId: (await customReviewer(name))?.unitId ?? null };
}

/** The prompt file for a reviewer, or null when there is no such preset. */
export async function builtinPrompt(name: string): Promise<string | null> {
  if (!isReviewerName(name)) return null;
  return readFile(resolve(dir(), `${name}.md`), "utf8").catch(() => null);
}

export interface ReviewerVersion {
  /** "builtin" or the saved version's id. */
  key: string;
  label: string;
  prompt: string;
  note: string;
  createdAt: Date | null;
  live: boolean;
}

/** Every version of a reviewer, built-in first, with the promoted one marked live. Null for an unknown reviewer. */
export async function reviewerVersionList(name: string): Promise<ReviewerVersion[] | null> {
  const builtin = await builtinPrompt(name);
  // A reviewer saved in Gustwork has no file: only saved versions, the promoted one (else the newest) live.
  if (builtin === null && !(await customReviewer(name))) return null;
  const org = await organization();
  const [saved, [live]] = await Promise.all([
    db.select().from(reviewerVersions).where(and(eq(reviewerVersions.organizationId, org.id), eq(reviewerVersions.reviewer, name))).orderBy(asc(reviewerVersions.version)),
    db.select().from(reviewerLive).where(and(eq(reviewerLive.organizationId, org.id), eq(reviewerLive.reviewer, name))),
  ]);
  const liveKey = saved.some((v) => v.id === live?.versionId) ? live!.versionId! : builtin === null ? (saved.at(-1)?.id ?? BUILTIN_VERSION) : BUILTIN_VERSION;
  return [
    ...(builtin === null ? [] : [{ key: BUILTIN_VERSION, label: "Built-in", prompt: builtin, note: `prompts/reviewers/${name}.md`, createdAt: null, live: liveKey === BUILTIN_VERSION }]),
    ...saved.map((v) => ({ key: v.id, label: `v${v.version}`, prompt: v.prompt, note: v.note, createdAt: v.createdAt, live: liveKey === v.id })),
  ];
}

/** Evals older than this no longer vouch for a reviewer. */
export const EVAL_FRESH_DAYS = 30;

export type Trust = { tone: "ok" | "warn" | "neutral"; label: string };

/**
 * The badge next to a reviewer: whether its live version has a recent eval behind it.
 * An eval only counts when at least one review of that version was scored (`scored`);
 * one where every model call failed says nothing about the reviewer.
 */
export function trustOf(liveKey: string, runs: { scored: string[]; status: string; finishedAt: Date | null }[], now = Date.now()): Trust {
  const last = runs.filter((r) => r.status === "finished" && r.finishedAt && r.scored.includes(liveKey)).sort((a, b) => b.finishedAt!.getTime() - a.finishedAt!.getTime())[0];
  if (!last) return { tone: "neutral", label: "Not evaluated" };
  const days = Math.floor((now - last.finishedAt!.getTime()) / 86_400_000);
  if (days > EVAL_FRESH_DAYS) return { tone: "warn", label: `Eval is ${days} days old` };
  return { tone: "ok", label: days === 0 ? "Evaluated today" : `Evaluated ${days} ${days === 1 ? "day" : "days"} ago` };
}

/** Recent evals, each with `scored`: the version keys that have at least one review that did not error. */
export async function reviewerRuns(name?: string) {
  const all = await db.select().from(evalRuns).orderBy(desc(evalRuns.createdAt)).limit(200);
  const rows = name ? all.filter((r) => r.reviewer === name) : all;
  const ok = rows.length
    ? await db
        .selectDistinct({ runId: evalResults.evalRunId, key: evalResults.versionKey })
        .from(evalResults)
        .where(and(eq(evalResults.status, "ok"), inArray(evalResults.evalRunId, rows.map((r) => r.id))))
    : [];
  return rows.map((r) => ({ ...r, scored: ok.filter((o) => o.runId === r.id).map((o) => o.key) }));
}

/** An import that has waited this long was probably never queued, so the row offers Re-import again. */
export const IMPORT_STUCK_MS = 2 * 60_000;

/** A case an eval can replay: imported, and with a culprit if it caused an incident. */
export const isRunnable = (c: { status: string; type: EvalCaseType; culprit: unknown }) => c.status === "ready" && (c.type === "clean" || !!c.culprit);

/**
 * The cases of a set, without their diffs, which are large. What a pull request changed is for the
 * people of its workspace (gustwork#412): those from workspaces the signed-in person can't open come
 * back in `hidden`, with what figures over the whole set need and nothing about the pull request.
 */
export async function evalCasesFor(evalSetId: string) {
  const [rows, visible] = await Promise.all([caseRows(evalSetId), visibleWorkspaceIds()]);
  const open = (c: { workspaceId: string }) => visible === null || visible.includes(c.workspaceId);
  return { cases: rows.filter(open), hidden: rows.filter((c) => !open(c)).map((c) => ({ id: c.id, type: c.type, runnable: isRunnable(c) })) };
}

function caseRows(evalSetId: string) {
  return db
    .select({
      id: evalCases.id,
      workspaceId: evalCases.workspaceId,
      prNumber: evalCases.prNumber,
      type: evalCases.type,
      incidentUrl: evalCases.incidentUrl,
      status: evalCases.status,
      error: evalCases.error,
      title: evalCases.title,
      prUrl: evalCases.prUrl,
      headSha: evalCases.headSha,
      culprit: evalCases.culprit,
      createdAt: evalCases.createdAt,
    })
    .from(evalCases)
    .where(eq(evalCases.evalSetId, evalSetId))
    .orderBy(asc(evalCases.type), desc(evalCases.prNumber));
}
