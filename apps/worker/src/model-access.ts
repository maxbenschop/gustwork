import { redactSecrets, usesAgent, type Blueprint, type RunEvent } from "@gustwork/core";
import { evalCases, explicitOrganization, modelCallBodies, modelCalls, openSecret, providers, ridingOut, runs, workspaces, type Db } from "@gustwork/db";
import { LatestFailure, type CallRecord, type HttpChatModel, type ModelGateway, type Route } from "@gustwork/gateway";
import { addKnownSecret, type GustworkMetrics, type Logger } from "@gustwork/telemetry";
import { eq } from "drizzle-orm";
import { NO_TEAM, type Budgets } from "./budgets";
import { dataSettings, MODEL_BODY_LIMIT } from "./data-settings";
import type { EvalRunRow } from "./evals";
import { observeModelCall } from "./observe";
import { resolveRoutes } from "./routes";
import { runBudget } from "./run-cap";
import type { RunChecks } from "./run-checks";

type Run = typeof runs.$inferSelect;
type Workspace = typeof workspaces.$inferSelect;
type ProviderRow = typeof providers.$inferSelect;
type Emit = (e: RunEvent) => Promise<void>;

/** Whether a blueprint calls a model, for an agent or for its reviewers. One that doesn't, like a restack, gets no model key. */
export const usesModel = (bp: Blueprint) => usesAgent(bp) || bp.steps.some((s) => s.kind === "review");

/** For blueprints that never call a model: no key exists, and a stray call fails loudly. */
export function noModel(name: string) {
  return {
    model: { model: name, protocol: "openai" as const, baseUrl: "", apiKey: "" },
    chat: {
      complete: async (): Promise<string> => {
        throw new Error("this blueprint has no model access");
      },
    },
    halt: undefined,
    modelFailure: undefined,
    providerKeys: undefined,
    revoke: () => {},
    setPhase: (_phase: string) => {},
    provider: "none",
  };
}

export interface ModelAccessDeps {
  db: Db;
  gateway: ModelGateway;
  /** Only ever calls this worker's own model gateway on loopback: the gateway makes the request to the provider's URL. */
  http: HttpChatModel;
  /** Where sandboxes reach the gateway (the egress proxy's address); the worker's own calls use loopback on the same port. */
  egress: { host: string; port: number };
  /** The install's per-run caps (gustwork#197). */
  installCaps: Parameters<typeof runBudget>[1];
  /** Sandboxes may reach any address (GUSTWORK_SANDBOX_EGRESS=open), so their models' providers may too. Unset, neither may (gustwork#407). */
  openNetwork?: boolean;
  budgets: Pick<Budgets, "preflight" | "sendAlerts">;
  checks: Pick<RunChecks, "billingOf" | "runAccess">;
  metrics: GustworkMetrics;
  log: Logger;
}

export type ModelAccessor = ReturnType<typeof modelAccessor>;

/*
 * Provider keys stay in this process (docs/security.md). The model gateway is served on the
 * egress proxy's port: each run gets a virtual key that is valid for its model, while it runs
 * and within its budget, and every call is recorded in model_calls.
 */
export function modelAccessor({ db, gateway, http, egress, installCaps, openNetwork, budgets, checks, metrics, log }: ModelAccessDeps) {
  const routeOf = async (p: ProviderRow, model: string): Promise<Route> => ({
    providerId: p.id,
    providerName: p.name,
    model,
    protocol: p.protocol,
    kind: p.kind,
    settings: p.settings,
    baseUrl: p.baseUrl,
    // A key must never reach a log line, span or metric label: the redaction layer cuts it out of every string.
    apiKey: knownSecret(p.apiKeyEnc ? await openSecret(db, p.organizationId, p.apiKeyEnc, `The saved key of ${p.name}`) : ""),
    prices: p.prices,
  });

  /** Metrics for one gateway call; `routes` gives the provider's name for its id. */
  const meterCall = (routes: Route[]) => (c: CallRecord) => observeModelCall(metrics, log, c, routes.find((r) => r.providerId === c.providerId)?.providerName ?? "unknown");

  /**
   * `evalRunId`: the call was made by a reviewer eval, whose id the gateway carries as the run's.
   * `organizationId`: whose call it is, named when the grant was made.
   * Errors and, when the organization keeps them, bodies are redacted before they are written (docs/data.md).
   */
  async function recordCall(c: CallRecord & { evalRunId?: string }, organizationId?: string) {
    const settings = await dataSettings(db, organizationId);
    const [row] = await db
      .insert(modelCalls)
      .values({
        runId: c.evalRunId ? null : c.runId,
        evalRunId: c.evalRunId ?? null,
        userId: c.userId,
        providerId: c.providerId,
        model: c.model,
        // Whatever the sandbox wrote there.
        requestedModel: settings.redact(c.requestedModel).slice(0, 200),
        fallback: c.fallback,
        attempt: c.attempt,
        path: c.path,
        status: c.status,
        inputTokens: c.usage.inputTokens,
        outputTokens: c.usage.outputTokens,
        cacheReadTokens: c.usage.cacheReadTokens,
        cacheWriteTokens: c.usage.cacheWriteTokens,
        costUsd: c.costUsd,
        latencyMs: Math.round(c.latencyMs),
        phase: c.phase?.slice(0, 200) ?? null,
        error: c.error ? settings.redact(c.error).slice(0, 2000) : null,
      })
      .returning({ id: modelCalls.id, organizationId: modelCalls.organizationId });
    if (c.bodies && settings.storeModelCallBodies && row) {
      await db.insert(modelCallBodies).values({ callId: row.id, organizationId: row.organizationId, request: settings.redact(c.bodies.request), response: settings.redact(c.bodies.response), truncated: c.bodies.truncated });
    }
  }

  /** The run's model and its provider's fallbacks (routes.ts), each one the run's teams may use. */
  async function runRoutes(run: Run, ws: Workspace, emit: Emit, agent: boolean) {
    const { routes, skipped } = await resolveRoutes(db, run.providerId, run.model, await checks.runAccess(run, ws), routeOf, agent);
    if (skipped.length) {
      const reason = `Fallback ${skipped.join(", ")} left out: the team's access doesn't include ${skipped.length === 1 ? "that provider" : "those providers"}.`;
      await emit({ type: "log", step: "model", message: reason }).catch(() => {});
    }
    return routes;
  }

  /** A run's model, through a per-run virtual key on the gateway, and a chat client for reviewers. `agent` is false for a run that only reviews. */
  async function forRun(run: Run, ws: Workspace, emit: Emit, agent = true) {
    const routes = await runRoutes(run, ws, emit, agent);
    const billed = await checks.billingOf(run, ws);
    const metered = meterCall(routes);
    const organizationId = explicitOrganization() ?? undefined;
    const { storeModelCallBodies } = await dataSettings(db, organizationId);
    const providerKeys = routes.map((r) => r.apiKey);
    const latest = new LatestFailure();
    const grant = gateway.grant({
      runId: run.id,
      userId: run.createdBy,
      routes,
      budget: await runBudget(db, installCaps, organizationId, run),
      openNetwork,
      onLeftOut: (what, why) => void emit({ type: "log", step: "model", message: `Left ${what} out of the agent's calls: ${why}` }).catch(() => {}),
      ...(storeModelCallBodies ? { captureBodies: MODEL_BODY_LIMIT } : {}),
      // An agent waits for the answers of these two: a Postgres that is away for a moment must not turn that into an
      // error, or leave a call unrecorded (gustwork#370). Not even when the run is another execution's by now.
      record: async (c) => {
        // First, and without waiting: the agent may already be giving up on this call.
        latest.saw({ ...c, error: c.error && redactSecrets(c.error, providerKeys) }, routes.find((r) => r.providerId === c.providerId)?.providerName ?? "The provider");
        metered(c);
        await ridingOut(() => recordCall(c, organizationId));
        if (c.costUsd) void budgets.sendAlerts(ws.id, billed, c.providerId);
      },
      onFallback: (f) => void emit({ type: "model.fallback", ...f }).catch(() => {}),
      onBudgetExceeded: (reason) => void emit({ type: "budget.exceeded", reason }).catch(() => {}),
      preflight: (route) => ridingOut(() => budgets.preflight(route, billed)),
    });
    addKnownSecret(grant.key);
    // Sandboxes reach the gateway at the proxy's address (listed in NO_PROXY); the worker's own calls use loopback.
    const model = grant.access(`http://${egress.host}:${egress.port}`);
    const local = grant.access(`http://127.0.0.1:${egress.port}`);
    const chat = { complete: (i: Parameters<HttpChatModel["complete"]>[0]) => http.complete({ ...i, model: { ...i.model, baseUrl: local.baseUrl } }) };
    return { model, chat, halt: grant.exceeded, modelFailure: (said: string) => latest.explain(said), providerKeys, revoke: grant.revoke, setPhase: grant.setPhase, provider: routes[0]!.providerName };
  }

  /**
   * Reviewer evals: an eval gets a key on the model gateway like a run does, so its calls are logged in
   * `model_calls` (under `eval_run_id`), priced, and stopped by org and provider budgets.
   */
  async function forEval(run: EvalRunRow) {
    // An eval belongs to no team, and only admins start one on a provider they pick: team Access doesn't apply.
    const { routes } = await resolveRoutes(db, run.providerId, run.model, "unchecked", routeOf);
    const metered = meterCall(routes);
    // Budget alerts land in an inbox, which needs a workspace: any workspace of the set will do.
    const [ws] = await db.select({ id: evalCases.workspaceId }).from(evalCases).where(eq(evalCases.evalSetId, run.evalSetId)).limit(1);
    const organizationId = explicitOrganization() ?? undefined;
    const { storeModelCallBodies } = await dataSettings(db, organizationId);
    const grant = gateway.grant({
      runId: run.id,
      userId: run.createdBy,
      routes,
      budget: await runBudget(db, installCaps, organizationId),
      ...(storeModelCallBodies ? { captureBodies: MODEL_BODY_LIMIT } : {}),
      record: async (c) => {
        metered(c);
        await recordCall({ ...c, evalRunId: run.id }, organizationId);
        if (c.costUsd && ws) void budgets.sendAlerts(ws.id, NO_TEAM, c.providerId);
      },
      preflight: (route) => budgets.preflight(route, NO_TEAM),
    });
    addKnownSecret(grant.key);
    grant.setPhase(`eval: ${run.reviewer}`);
    const model = grant.access(`http://127.0.0.1:${egress.port}`);
    return { model, chat: http, halt: grant.exceeded, revoke: grant.revoke };
  }

  return { routeOf, recordCall, forRun, forEval };
}

/** A key must never reach a log line, span or metric label: the redaction layer cuts it out of every string. */
function knownSecret(value: string) {
  addKnownSecret(value);
  return value;
}
