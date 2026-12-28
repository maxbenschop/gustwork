import { runs } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { api, ApiError, baseUrl, body, json } from "@/lib/api";
import { findWorkspace, runJson } from "@/lib/cli";
import { hostTerms } from "@/lib/code-host";
import { db } from "@/lib/db";
import { resolveModelChoice } from "@/lib/policy";
import { startSessionFor } from "@/lib/work";

/** What a caller may ask for. Without a `mode`, a session starts with a plan. */
const MODES = ["plan", "research"] as const;

/** `gustwork start "<request>"`: starts a session, planning first unless asked only to research. */
export const POST = api(async (actor, req) => {
  const b = await body<{ workspace: string; request: string; mode: string; model: string }>(req);
  const request = typeof b.request === "string" ? b.request.trim() : "";
  if (!request) return json({ error: "invalid", message: "Say what you want done: gustwork start \"<request>\"." }, 400);
  const mode = b.mode === undefined ? "plan" : MODES.find((m) => m === b.mode);
  if (!mode) return json({ error: "invalid", message: `The mode must be one of: ${MODES.join(", ")}. Leave it out to start with a plan.` }, 400);
  const ws = await findWorkspace(actor, b.workspace);
  const model = await resolveModelChoice(actor, ws, typeof b.model === "string" ? b.model : undefined);
  const { session, runId } = await startSessionFor(actor, ws.id, { mode, question: request, model }, "cli");
  // A new session's agent is always free, so its first turn starts at once unless it couldn't be queued.
  const [run] = runId ? await db.select().from(runs).where(eq(runs.id, runId)) : [];
  if (!run) throw new ApiError(500, "The session was created, but its run couldn't be queued. Open it in Gustwork to retry.", "internal");
  return json({ run: runJson(run, ws, session, await baseUrl(req), await hostTerms(ws)) }, 201);
});
