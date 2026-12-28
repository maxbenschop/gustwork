import { agentProblem, canUse, checkUse, modelAllowed, unitProviderProblem, type TeamAccess } from "@gustwork/core";
import { loadOrgPolicy, providers } from "@gustwork/db";
import type { Route } from "@gustwork/gateway";
import { eq, inArray } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

type ProviderRow = typeof providers.$inferSelect;

/**
 * Whose team Access a run's model routes follow: every team (`loadTeamAccess`) and the teams the run
 * speaks for (`accessTeams`). `"unchecked"` is for work that belongs to no team, such as reviewer evals,
 * whose own provider isn't checked against team Access either.
 */
export type RouteAccess = { teams: readonly TeamAccess[]; subject: readonly string[] } | "unchecked";

/**
 * The run's model first, then its provider's fallbacks that are enabled, still listed, speak the same
 * API, have the same owner, pass the organization's allowed models and its rules for business units'
 * providers (worker identity, approved endpoints; gustwork#185), and that the run's teams may use
 * by the same rule as the run's own provider (team Access and the unit's Sharing, docs/access-and-budgets.md).
 * A fallback the run may not use is left out, never called: `skipped` names them. For a run with an
 * `agent`, so is one agents can't run on: it could only fail, and hide why the run's own model did.
 */
export async function resolveRoutes(
  db: NodePgDatabase<any>,
  providerId: string | null,
  model: string,
  access: RouteAccess,
  routeOf: (p: ProviderRow, model: string) => Promise<Route>,
  agent = false,
): Promise<{ routes: Route[]; skipped: string[] }> {
  if (!providerId) throw new Error("run has no model provider");
  const [p] = await db.select().from(providers).where(eq(providers.id, providerId));
  if (!p || !p.enabled) throw new Error("model provider is missing or disabled");
  // The run's own provider was checked before it started (`refusal`); access can change while it runs.
  const own = access === "unchecked" ? null : checkUse(access.teams, access.subject, "models", p);
  if (own && !own.allowed) throw new Error(own.reason);
  const ids = [...new Set(p.fallbacks.map((f) => f.providerId))];
  const [others, policy] = await Promise.all([ids.length ? db.select().from(providers).where(inArray(providers.id, ids)) : Promise.resolve([]), loadOrgPolicy(db)]);
  // Every call, reviewer evals included: a policy tightened after the provider was saved stops it here.
  const problem = unitProviderProblem(policy, p);
  if (problem) throw new Error(problem.message);
  const byId = new Map([p, ...others].map((r) => [r.id, r]));
  const routes = [await routeOf(p, model)];
  const skipped: string[] = [];
  for (const f of p.fallbacks) {
    const q = byId.get(f.providerId);
    const same = q?.id === p.id && f.model === model;
    if (!q?.enabled || q.protocol !== p.protocol || !q.models.includes(f.model) || same || (agent && agentProblem(q))) continue;
    // A fallback never leaves the provider's owner (a unit's key isn't spent on another unit's run), nor the organization's allowed models.
    if (q.unitId !== p.unitId || !modelAllowed(policy, f.model) || unitProviderProblem(policy, q)) continue;
    // Nor the run's team Access: a team limited to a self-hosted provider never has its code sent to a cloud one.
    if (access !== "unchecked" && !canUse(access.teams, access.subject, "models", q)) {
      skipped.push(`${f.model} (${q.name})`);
      continue;
    }
    routes.push(await routeOf(q, f.model));
  }
  return { routes, skipped };
}
