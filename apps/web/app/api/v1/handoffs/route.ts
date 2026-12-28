import { runs } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { api, baseUrl, body, json } from "@/lib/api";
import { findWorkspace, runJson } from "@/lib/cli";
import { hostTerms } from "@/lib/code-host";
import { db } from "@/lib/db";
import { resolveModelChoice } from "@/lib/policy";
import { handOffTextFor } from "@/lib/work";

/**
 * `gustwork handoff plan.md [--stack] [--base release/2.4]`: hands a local plan to an agent, one pull
 * request unless --stack, against the workspace's base branch unless --base names another one on the host.
 * The plan meets the workspace's approval rule like any other: when it asks for approvals, the plan is
 * saved for review instead (202, with `blocked` saying what is missing, `url` where to review it, and `base`,
 * the base branch it was asked for: it is kept with the plan and proposed when the plan is handed off).
 */
export const POST = api(async (actor, req) => {
  const b = await body<{ workspace: string; plan: string; title: string; stack: boolean; model: string; environment: string; base: string }>(req);
  const plan = typeof b.plan === "string" ? b.plan : "";
  if (!plan.trim()) return json({ error: "invalid", message: "The plan is empty." }, 400);
  if (plan.length > 200_000) return json({ error: "invalid", message: "The plan is longer than 200,000 characters." }, 400);
  const ws = await findWorkspace(actor, b.workspace);
  const model = await resolveModelChoice(actor, ws, typeof b.model === "string" ? b.model : undefined);
  const r = await handOffTextFor(
    actor,
    ws.id,
    {
      plan,
      title: typeof b.title === "string" ? b.title : undefined,
      model,
      stacked: b.stack === true,
      base: typeof b.base === "string" ? b.base : undefined,
      environmentId: typeof b.environment === "string" ? b.environment : null,
    },
    "cli",
  );
  const base = await baseUrl(req);
  const url = `${base}/w/${ws.id}/s/${r.session.id}`;
  if (!r.run) return json({ run: null, blocked: r.blocked, base: r.base, url, session: { id: r.session.id, title: r.session.title }, workspace: { id: ws.id, name: ws.name } }, 202);
  const [run] = await db.select().from(runs).where(eq(runs.id, r.run.id));
  return json({ run: runJson(run!, ws, r.session, base, await hostTerms(ws)) }, 201);
});
