import "server-only";
import { assertAllowed, check, type CodeHostTerms } from "@gustwork/core";
import { messages, runEvents, runs, sessions, workspaces } from "@gustwork/db";
import { and, asc, desc, eq, gt, sql, type SQL } from "drizzle-orm";
import { inVisibleWorkspaces } from "./access";
import { ApiError } from "./api";
import type { CurrentUser } from "./auth";
import { hostTerms } from "./code-host";
import { db } from "./db";
import { blueprintLabel, REVIEW_CAP_LABEL, STATUS_LABEL } from "./labels";
import { inServiceWorkspaces, type ServiceCaller } from "./service-accounts";

/** The workspaces `actor` may see (their teams', or all with Manage workspaces), oldest first. */
export async function visibleWorkspaces(actor: CurrentUser) {
  assertAllowed(check(actor, "view_workspaces"));
  return db.select().from(workspaces).where(await inVisibleWorkspaces(workspaces.id, actor)).orderBy(asc(workspaces.createdAt));
}

/**
 * Finds a workspace `actor` may see by id, name or repository ("owner/name"), ignoring case.
 * The CLI reads the last two parts of a clone's remote, so a GitLab project in subgroups
 * ("group/sub/api") is also found by "sub/api" when only one workspace ends that way.
 * One they can't see is reported as not found, so names of other teams' workspaces don't leak.
 */
export async function findWorkspace(actor: CurrentUser, ref: string | undefined) {
  return matchWorkspace(() => visibleWorkspaces(actor), ref);
}

/** `findWorkspace`, among the workspaces `list` returns (a service account token's, for one). */
export async function matchWorkspace<W extends { id: string; name: string; repo: string }>(list: () => Promise<W[]>, ref: string | undefined): Promise<W> {
  const value = ref?.trim();
  if (!value) throw new ApiError(400, "Pick a workspace with --workspace <name>, or run this inside a clone of a workspace's repository.", "invalid");
  const all = await list();
  const lower = value.toLowerCase();
  const ws = all.find((w) => w.id === value) ?? all.find((w) => w.name.toLowerCase() === lower) ?? all.find((w) => w.repo.toLowerCase() === lower) ?? onlyOne(all.filter((w) => lower.includes("/") && w.repo.toLowerCase().endsWith(`/${lower}`)));
  if (!ws) throw new ApiError(404, `No workspace matches "${value}". Run gustwork workspaces to see them.`, "not_found");
  return ws;
}

const onlyOne = <T,>(rows: T[]): T | undefined => (rows.length === 1 ? rows[0] : undefined);

type RunRow = typeof runs.$inferSelect;

/** `terms` are the code host's words (`hostTerms()`), so the CLI shows an "MR review" on GitLab. */
export function runJson(run: RunRow, ws: { id: string; name: string } | undefined, session: { id: string; title: string } | null | undefined, base: string, terms?: Pick<CodeHostTerms, "abbr">) {
  return {
    id: run.id,
    status: run.status,
    statusLabel: run.status === "queued" && run.heldForReviewAt ? REVIEW_CAP_LABEL : STATUS_LABEL[run.status],
    waitingForReview: run.status === "queued" && !!run.heldForReviewAt,
    blueprint: run.blueprint,
    blueprintLabel: blueprintLabel(run.blueprint, terms),
    workspace: ws ? { id: ws.id, name: ws.name } : null,
    session: session ? { id: session.id, title: session.title } : null,
    branch: run.branch,
    prUrl: run.prUrl,
    error: run.error,
    url: session && ws ? `${base}/w/${ws.id}/s/${session.id}` : `${base}/runs/${run.id}`,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt,
  };
}

/** `actor`'s runs (or, with `all`, everyone's) in the workspaces they may see. */
export async function listRuns(actor: CurrentUser, opts: { all?: boolean; limit?: number }, base: string) {
  assertAllowed(check(actor, "view_workspaces"));
  const visible = await inVisibleWorkspaces(runs.workspaceId, actor);
  return runsWhere(and(visible, opts.all ? undefined : eq(runs.createdBy, actor.id)), opts.limit, base);
}

/** The runs in the workspaces a service account token with `runs:read` reaches, newest first. */
export async function listRunsForService(caller: ServiceCaller, opts: { limit?: number }, base: string) {
  return runsWhere(inServiceWorkspaces(runs.workspaceId, caller), opts.limit, base);
}

async function runsWhere(where: SQL | undefined, limit: number | undefined, base: string) {
  const rows = await db
    .select({ run: runs, ws: workspaces, session: sessions })
    .from(runs)
    .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
    .leftJoin(sessions, eq(runs.sessionId, sessions.id))
    .where(where)
    .orderBy(desc(runs.createdAt))
    .limit(Math.min(Math.max(limit ?? 20, 1), 100));
  // Each run in its workspace's code host's words (gustwork#212).
  return Promise.all(rows.map(async (r) => runJson(r.run, r.ws, r.session, base, await hostTerms(r.ws))));
}

/** A run, its events after `after`, its question, and the run that continued it once the question was answered. */
export async function runDetail(actor: CurrentUser, runId: string, after: number, base: string) {
  assertAllowed(check(actor, "view_workspaces"));
  return runDetailWhere(await inVisibleWorkspaces(runs.workspaceId, actor), runId, after, base);
}

/** `runDetail` for a service account token with `runs:read`, in the workspaces it reaches. */
export async function runDetailForService(caller: ServiceCaller, runId: string, after: number, base: string) {
  return runDetailWhere(inServiceWorkspaces(runs.workspaceId, caller), runId, after, base);
}

async function runDetailWhere(visible: SQL | undefined, runId: string, after: number, base: string) {
  if (!/^[0-9a-f-]{36}$/i.test(runId)) throw new ApiError(404, `No run ${runId}.`, "not_found");
  const [row] = await db
    .select({ run: runs, ws: workspaces, session: sessions })
    .from(runs)
    .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
    .leftJoin(sessions, eq(runs.sessionId, sessions.id))
    .where(and(eq(runs.id, runId), visible));
  // A run in a workspace they can't see is "not found", like one that doesn't exist.
  if (!row) throw new ApiError(404, `No run ${runId}.`, "not_found");
  const [events, [question]] = await Promise.all([
    db.select().from(runEvents).where(and(eq(runEvents.runId, runId), gt(runEvents.id, after))).orderBy(asc(runEvents.id)).limit(500),
    db.select().from(messages).where(and(eq(messages.runId, runId), eq(messages.kind, "question"))).orderBy(desc(messages.createdAt)).limit(1),
  ]);
  return {
    run: runJson(row.run, row.ws, row.session, base, await hostTerms(row.ws)),
    events: events.map((e) => ({ id: e.id, event: e.event, createdAt: e.createdAt })),
    question: question ? { id: question.id, text: question.content, answered: !!(question.meta.answeredBy || question.meta.answeredById) } : null,
    continuedBy: question?.meta.answeredBy ?? null,
  };
}

/** The unanswered question a run asked, for `gustwork answer <run>`. answerQuestionFor checks the workspace again. */
export async function runQuestion(actor: CurrentUser, runId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(runId)) throw new ApiError(404, `No run ${runId}.`, "not_found");
  const [q] = await db
    .select({ m: messages })
    .from(messages)
    .innerJoin(runs, eq(messages.runId, runs.id))
    .where(
      and(
        eq(messages.runId, runId),
        eq(messages.kind, "question"),
        sql`${messages.meta}->>'answeredBy' is null`,
        sql`${messages.meta}->>'answeredById' is null`,
        await inVisibleWorkspaces(runs.workspaceId, actor),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(1);
  if (!q) throw new ApiError(404, "That run has no unanswered question.", "not_found");
  return q.m;
}
