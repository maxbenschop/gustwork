import { Registry } from "./metrics";

/**
 * Every metric Gustwork exports, in one place so the Grafana dashboard and the
 * alerts in docs/monitoring/ have one list to follow. Web and worker share the
 * catalog; each fills in the series it can see.
 *
 * Labels are low-cardinality on purpose: blueprint, status, provider name,
 * model. Never a run id, user, repository or host.
 */
export function gustworkMetrics(registry = new Registry()) {
  return {
    registry,
    buildInfo: registry.gauge("gustwork_build_info", "Always 1; labels carry the version.", ["service", "version"]),
    processStart: registry.gauge("gustwork_process_start_time_seconds", "Unix time the process started."),
    memory: registry.gauge("gustwork_process_memory_bytes", "Process memory.", ["kind"]),

    // Runs (read from the database at scrape time, so any one web or worker instance reports the whole picture).
    runs: registry.gauge("gustwork_runs", "Runs by status and blueprint, from the database.", ["status", "blueprint"]),
    queueDepth: registry.gauge("gustwork_run_queue_depth", "Runs waiting for a worker."),
    queueOldest: registry.gauge("gustwork_run_queue_oldest_seconds", "Age of the oldest queued run (0 when the queue is empty)."),

    // Runs (observed by the process that does the work).
    runsEnqueued: registry.counter("gustwork_runs_enqueued_total", "Runs the web app put on the queue."),
    runsFinished: registry.counter("gustwork_runs_finished_total", "Runs this worker finished.", ["blueprint", "status"]),
    queueWait: registry.histogram("gustwork_run_queue_wait_seconds", "Time from enqueue to a worker starting the run.", ["blueprint"]),
    runDuration: registry.histogram("gustwork_run_duration_seconds", "Run duration, start to finish.", ["blueprint", "status"]),
    stepDuration: registry.histogram("gustwork_step_duration_seconds", "Blueprint step duration.", ["blueprint", "kind", "outcome"]),
    ciRounds: registry.counter("gustwork_ci_rounds_total", "Finished CI rounds (one per CI result the agent waited for).", ["blueprint", "result"]),
    jobsActive: registry.gauge("gustwork_worker_jobs_active", "Runs this worker is executing now."),
    concurrency: registry.gauge("gustwork_worker_concurrency", "Runs this worker executes at once at most."),
    egressBlocked: registry.counter("gustwork_egress_blocked_total", "Sandbox connections the egress proxy refused."),

    // Sandboxes. kind is "warm" when a run claimed one from the pool, "cold" when it had to start one.
    sandboxesActive: registry.gauge("gustwork_sandboxes_active", "Sandboxes this worker has running for runs."),
    sandboxStarts: registry.counter("gustwork_sandbox_starts_total", "Sandboxes runs got, from the warm pool or started cold.", ["kind", "outcome"]),
    sandboxStart: registry.histogram("gustwork_sandbox_start_seconds", "Time to start a sandbox.", ["outcome"], [0.25, 0.5, 1, 2, 5, 10, 30, 60, 120]),

    // Model gateway: every call a run's agent, reviewers or an eval made, one sample per try sent upstream
    // (outcome "refused" when the gateway answered itself: over budget, wrong model, too many in flight).
    modelRequests: registry.counter("gustwork_model_requests_total", "Model gateway calls.", ["provider", "model", "outcome"]),
    modelLatency: registry.histogram("gustwork_model_request_seconds", "Model gateway call latency.", ["provider", "model"]),
    modelTokens: registry.counter("gustwork_model_tokens_total", "Tokens reported by the provider.", ["provider", "model", "direction"]),
    modelCost: registry.counter("gustwork_model_cost_usd_total", "What model calls cost, in USD, at the provider's prices.", ["provider", "model"]),
    modelFallbacks: registry.counter("gustwork_model_fallbacks_total", "Calls served by a fallback model instead of the run's own."),
    budgetExceeded: registry.counter("gustwork_run_budget_exceeded_total", "Runs stopped for going over their token or USD budget."),

    // Health checks, so a dashboard shows which dependency is down.
    checkUp: registry.gauge("gustwork_check_up", "1 when the check passed on the last readiness probe.", ["check"]),
  };
}

export type GustworkMetrics = ReturnType<typeof gustworkMetrics>;

/** Process gauges, refreshed on every scrape. */
export function trackProcess(m: GustworkMetrics, service: string, version: string) {
  m.buildInfo.set({ service, version }, 1);
  m.processStart.set({}, Math.round(Date.now() / 1000 - process.uptime()));
  m.registry.onCollect(() => {
    const mem = process.memoryUsage();
    m.memory.set({ kind: "rss" }, mem.rss);
    m.memory.set({ kind: "heap_used" }, mem.heapUsed);
    m.memory.set({ kind: "heap_total" }, mem.heapTotal);
  });
}
