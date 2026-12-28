import type { ChatModel, Forge, RunEvent, Sandbox } from "@gustwork/core";
import type { CallRecord } from "@gustwork/gateway";
import { failSpan, safeLabel, tracer, type GustworkMetrics, type Logger } from "@gustwork/telemetry";
import { context, SpanStatusCode, type Span } from "@opentelemetry/api";

/**
 * Instrumentation for one run, kept out of the engine (packages/core stays
 * pure): the worker watches the engine's events and wraps a few of its ports.
 *
 * - every blueprint step becomes a span and a duration sample;
 * - sandboxes a run gets are timed and counted (warm from the pool, or cold), and live ones tracked;
 * - each CI result the engine waits for counts as a CI round;
 * - reviewer calls get a span; every call through the model gateway (agent, reviewers)
 *   gets request, latency, token and cost metrics from its call record.
 *
 * Span attributes and metric labels carry ids and names, never prompts,
 * outputs or keys.
 */
export interface RunContext {
  runId: string;
  orgId?: string;
  blueprint: string;
  /** The run's provider, by name ("none" until the worker knows it). */
  provider: string;
  model: string;
}

export function observeRun(ctx: RunContext, m: GustworkMetrics, log: Logger) {
  const steps = new Map<string, { span: Span; kind: string; start: number }>();
  let currentStep: string | undefined;
  const attrs = { "gustwork.run_id": ctx.runId, "gustwork.blueprint": safeLabel(ctx.blueprint), ...(ctx.orgId ? { "gustwork.org_id": ctx.orgId } : {}) };
  // Span attributes are exported and indexed like metric labels, so names a person typed get the same treatment.
  // Read at call time: the worker learns the run's provider after it starts observing.
  const modelAttrs = () => ({ "gen_ai.request.model": safeLabel(ctx.model), "gustwork.provider": safeLabel(ctx.provider) });

  /** Call with every event the engine emits. */
  const onEvent = (e: RunEvent) => {
    if (e.type === "step.started") {
      currentStep = e.step;
      const span = tracer().startSpan(`step ${e.step}`, { attributes: { ...attrs, "gustwork.step": e.step, "gustwork.step_kind": e.kind } }, context.active());
      steps.set(e.step, { span, kind: e.kind, start: performance.now() });
      log.info("step started", { step: e.step, kind: e.kind });
    } else if (e.type === "step.finished") {
      const s = steps.get(e.step);
      if (!s) return;
      steps.delete(e.step);
      const seconds = (performance.now() - s.start) / 1000;
      m.stepDuration.observe({ blueprint: ctx.blueprint, kind: s.kind, outcome: e.ok ? "ok" : "failed" }, seconds);
      if (!e.ok) s.span.setStatus({ code: SpanStatusCode.ERROR });
      s.span.end();
      log[e.ok ? "info" : "warn"]("step finished", { step: e.step, ok: e.ok, seconds: Math.round(seconds * 10) / 10 });
    } else if (e.type === "egress.blocked") {
      m.egressBlocked.inc();
      log.warn("sandbox connection blocked by egress allowlist", { port: e.port });
    } else if (e.type === "model.fallback") {
      log.warn("model calls moved to another route", { from: safeLabel(e.from), to: safeLabel(e.to) });
    } else if (e.type === "budget.exceeded") {
      m.budgetExceeded.inc();
      log.warn("run went over its budget");
    } else if (e.type === "needs_human") {
      log.warn("run needs a human");
    } else if (e.type === "pr.opened") {
      log.info("pull request opened", { pr: e.number });
    }
  };

  /**
   * Wraps getting a sandbox for the run (the warm pool's claim, which starts one cold when the
   * pool has none). The returned sandbox's destroy is counted once, however often it is called.
   */
  const sandbox = async <S extends Sandbox & { warm?: boolean }>(get: () => Promise<S>): Promise<S> => {
    const stop = m.sandboxStart.startTimer();
    let sb: S;
    try {
      sb = await get();
    } catch (err) {
      stop({ outcome: "failed" });
      m.sandboxStarts.inc({ kind: "cold", outcome: "failed" });
      throw err;
    }
    const seconds = stop({ outcome: "ok" });
    const kind = sb.warm ? "warm" : "cold";
    m.sandboxStarts.inc({ kind, outcome: "ok" });
    m.sandboxesActive.inc();
    log.info("sandbox ready", { sandbox: sb.id.slice(0, 12), kind, seconds: Math.round(seconds * 10) / 10 });
    const destroy = sb.destroy.bind(sb);
    let destroyed = false;
    sb.destroy = async () => {
      if (!destroyed) {
        destroyed = true;
        m.sandboxesActive.dec();
      }
      await destroy();
    };
    return sb;
  };

  /** Counts CI rounds on the run's forge. Patches the instance: the forge is a class with many methods. */
  const forge = <F extends Forge>(inner: F): F => {
    const ciStatus = inner.ciStatus.bind(inner);
    inner.ciStatus = async (input) => {
      const status = await ciStatus(input);
      if (status.state !== "pending") m.ciRounds.inc({ blueprint: ctx.blueprint, result: status.state });
      return status;
    };
    return inner;
  };

  /** A span around each reviewer (non-agentic) model call. */
  const chat = (inner: ChatModel): ChatModel => ({
    complete: (input) =>
      tracer().startActiveSpan("model.call", { attributes: { ...attrs, ...modelAttrs(), ...(currentStep ? { "gustwork.step": currentStep } : {}) } }, async (span) => {
        try {
          return await inner.complete(input);
        } catch (err) {
          failSpan(span, err);
          throw err;
        } finally {
          span.end();
        }
      }),
  });

  /** Close any step spans still open (the run threw past the engine, or stopped). */
  const close = () => {
    for (const s of steps.values()) {
      s.span.setStatus({ code: SpanStatusCode.ERROR, message: "run ended before the step finished" });
      s.span.end();
    }
    steps.clear();
  };

  return { onEvent, sandbox, forge, chat, close, attrs };
}

/**
 * Metrics for one call the model gateway recorded, for a run or an eval. `provider` is the
 * route's provider name. Labels go through safeLabel: provider names and models are typed by people.
 */
export function observeModelCall(m: GustworkMetrics, log: Logger, c: CallRecord, provider: string) {
  const labels = { provider: safeLabel(provider), model: safeLabel(c.model) };
  const ok = c.status >= 200 && c.status < 300;
  const outcome = c.attempt === 0 ? "refused" : ok ? "ok" : c.status ? `http_${c.status}` : "error";
  m.modelRequests.inc({ ...labels, outcome });
  if (c.attempt === 0) return;
  m.modelLatency.observe(labels, c.latencyMs / 1000);
  const u = c.usage;
  if (u.inputTokens) m.modelTokens.inc({ ...labels, direction: "input" }, u.inputTokens);
  if (u.outputTokens) m.modelTokens.inc({ ...labels, direction: "output" }, u.outputTokens);
  if (u.cacheReadTokens) m.modelTokens.inc({ ...labels, direction: "cache_read" }, u.cacheReadTokens);
  if (u.cacheWriteTokens) m.modelTokens.inc({ ...labels, direction: "cache_write" }, u.cacheWriteTokens);
  if (c.costUsd) m.modelCost.inc(labels, c.costUsd);
  if (c.fallback && ok) m.modelFallbacks.inc();
  // `error` can quote the provider's reply (and so the prompt): only the status goes to the log.
  if (!ok) log.warn("model call failed", { runId: c.runId, provider: labels.provider, model: labels.model, status: c.status, attempt: c.attempt, ms: Math.round(c.latencyMs) });
}
