import { runs, sessions, workspaces } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { api, baseUrl, body, json } from "@/lib/api";
import { runJson, runQuestion } from "@/lib/cli";
import { hostTerms } from "@/lib/code-host";
import { db } from "@/lib/db";
import { answerQuestionFor } from "@/lib/work";

/**
 * `gustwork answer <run> "text"`: answers the run's question. `run` is the run that continues with the
 * answer, or null while it waits for the agent's current turn in that session.
 */
export const POST = api(async (actor, req, ctx: { params: Promise<{ runId: string }> }) => {
  const { runId } = await ctx.params;
  const b = await body<{ text: string }>(req);
  const text = typeof b.text === "string" ? b.text.trim() : "";
  if (!text) return json({ error: "invalid", message: "The answer is empty." }, 400);
  const q = await runQuestion(actor, runId);
  const r = await answerQuestionFor(actor, q.id, { text }, "cli");
  if (!r.ok) return json({ error: "conflict", message: `${r.answeredFirstBy} answered this question first, so your answer wasn't sent.` }, 409);
  const [row] = r.runId
    ? await db.select({ run: runs, ws: workspaces, session: sessions }).from(runs).innerJoin(workspaces, eq(runs.workspaceId, workspaces.id)).leftJoin(sessions, eq(runs.sessionId, sessions.id)).where(eq(runs.id, r.runId))
    : [];
  return json({ run: row ? runJson(row.run, row.ws, row.session, await baseUrl(req), await hostTerms(row?.ws)) : null }, 201);
});
