# Monitoring Gustwork

Gustwork's web app and worker expose health probes, Prometheus metrics,
OpenTelemetry traces and structured logs. All of it lives in
`packages/telemetry`; this page is for whoever runs Gustwork.

## Health probes

| Endpoint | Process | 200 means | Use for |
| --- | --- | --- | --- |
| `GET /api/health/live` | web (`:3000`) | the server answers | liveness |
| `GET /api/health/ready` | web | database reachable, migrations current | readiness, compose healthcheck |
| `GET /api/health` | web | database reachable (`{ "ok": true }`) | the installer and `gustwork doctor`; kept as it was |
| `GET /health/live` | worker (`:9464`, `GUSTWORK_WORKER_HTTP_PORT`) | the process answers | liveness |
| `GET /health/ready` | worker | database reachable, migrations current, sandbox provider answers (Docker, Kubernetes or Firecracker), job queue running | readiness, compose healthcheck |

A failing readiness probe answers `503` with the check that failed:

```json
{ "status": "fail", "checks": { "database": { "ok": true, "ms": 2 }, "migrations": { "ok": false, "ms": 9, "detail": "database schema is behind: 1 migrations not applied" } } }
```

"Migrations current" is the same check web and worker make at start-up
(docs/upgrading.md): every migration this release ships is in the database's
`gustwork_migrations` table. A database *ahead* of the code (a newer release
migrated it) is still ready.

Liveness never touches the database: a database outage should take Gustwork out
of rotation, not restart it in a loop.

`docker-compose.yml` and `deploy/compose.server.yml` use the readiness probes
as healthchecks, and the Helm chart (`docker/helm/gustwork`) uses both probes on
web and worker. The worker's pod exposes them on its `metrics` port (9464);
scrape the pods (for example with a PodMonitor), and name your Prometheus
namespace in `networkPolicy.metricsFrom`.

## Metrics

| Endpoint | Auth |
| --- | --- |
| web `GET /api/metrics` | `Authorization: Bearer $GUSTWORK_METRICS_TOKEN`. Without the variable the endpoint answers 404: the web port is public. |
| worker `GET :9464/metrics` | Same token when set. The port is meant to stay inside the cluster (compose doesn't publish it). |

```yaml
# prometheus.yml
scrape_configs:
  - job_name: gustwork-web
    authorization: { credentials: <GUSTWORK_METRICS_TOKEN> }
    metrics_path: /api/metrics
    static_configs: [{ targets: ["web:3000"] }]
  - job_name: gustwork-worker
    authorization: { credentials: <GUSTWORK_METRICS_TOKEN> }
    static_configs: [{ targets: ["worker:9464"] }]
```

Run counts and queue depth are read from the database at scrape time by each
worker, over every organization, so every worker reports the whole install;
use `max()` across instances, not `sum()`. (The web app doesn't report them: on
hosted its database role sees one organization at a time.) Counters and
histograms are per process; `sum()` them.

| Metric | Type | Labels | From |
| --- | --- | --- | --- |
| `gustwork_runs` | gauge | status, blueprint | database |
| `gustwork_run_queue_depth` | gauge | | database |
| `gustwork_run_queue_oldest_seconds` | gauge | | database |
| `gustwork_runs_enqueued_total` | counter | | web |
| `gustwork_runs_finished_total` | counter | blueprint, status | worker |
| `gustwork_run_queue_wait_seconds` | histogram | blueprint | worker |
| `gustwork_run_duration_seconds` | histogram | blueprint, status | worker |
| `gustwork_step_duration_seconds` | histogram | blueprint, kind, outcome | worker |
| `gustwork_ci_rounds_total` | counter | blueprint, result | worker |
| `gustwork_worker_jobs_active`, `gustwork_worker_concurrency` | gauge | | worker |
| `gustwork_sandboxes_active` | gauge | | worker |
| `gustwork_sandbox_starts_total` | counter | kind (`warm` from the pool, `cold`), outcome | worker |
| `gustwork_sandbox_start_seconds` | histogram | outcome | worker |
| `gustwork_egress_blocked_total` | counter | | worker |
| `gustwork_model_requests_total` | counter | provider, model, outcome (`ok`, `http_<status>`, `error`, `refused`) | worker |
| `gustwork_model_request_seconds` | histogram | provider, model | worker |
| `gustwork_model_tokens_total` | counter | provider, model, direction (`input`, `output`, `cache_read`, `cache_write`) | worker |
| `gustwork_model_cost_usd_total` | counter | provider, model | worker |
| `gustwork_model_fallbacks_total` | counter | | worker |
| `gustwork_run_budget_exceeded_total` | counter | | worker |
| `gustwork_check_up` | gauge | check | both, from the last readiness probe |
| `gustwork_build_info`, `gustwork_process_*`, `gustwork_metrics_collector_errors` | gauge | | both |

Model metrics come from the model gateway's call records, the same rows as
Admin > Usage: every call a run's agent, its reviewers or a reviewer eval made,
one sample per try sent to a provider. `refused` is a call the gateway answered
itself (over budget, another model, too many in flight); nothing reached the
provider. Cost uses the provider's prices (Admin > Models) or the built-in list
prices, so it is missing for models with neither.

Not yet exported: per-team labels (team names are free text and would make
labels unbounded; Admin > Usage has spend by team), docs sync and code index
lag, and webhook deliveries. Add them to `packages/telemetry/src/gustwork.ts`.

Label values pass through a filter that replaces anything secret-looking with
`redacted`, and labels never carry run ids, people, repositories or hosts.

## Traces

Set `OTEL_EXPORTER_OTLP_ENDPOINT` (for example `http://otel-collector:4318`)
and both processes export traces over OTLP/HTTP. The other standard variables
work too: `OTEL_EXPORTER_OTLP_HEADERS` for a Honeycomb or Datadog key,
`OTEL_SERVICE_NAME` to rename `gustwork-web` / `gustwork-worker`.

- web: Next.js traces every request, route handler, server action and render.
- worker: one `run <blueprint>` span per run attempt (with `gustwork.run_status`),
  a `step <id>` span per blueprint step, and a `model.call` span per reviewer
  call. The agent's own model calls go through the gateway inside the egress
  proxy and are metered, not traced.

Spans carry `gustwork.run_id`, `gustwork.org_id`, `gustwork.blueprint` and
`gustwork.step`, never prompts or outputs. Log lines written inside a span carry
its `traceId` and `spanId`.

## Logs

One JSON object per line in production (`NODE_ENV=production`), readable lines
in development; force either with `GUSTWORK_LOG_FORMAT=json|pretty`. Filter with
`GUSTWORK_LOG_LEVEL` (`debug`, `info`, `warn`, `error`).

```json
{"time":"2026-12-02T09:14:03.120Z","level":"info","service":"worker","msg":"run finished","runId":"…","sessionId":"…","orgId":"…","blueprint":"implement-plan","status":"succeeded","seconds":412,"traceId":"…","spanId":"…"}
```

Every web request gets an `x-request-id` (the load balancer's, if it sent one),
echoed on the response and on log lines written through `requestLog()`.

In the JSON format, lines the code still prints with `console` go through the
same logger: a leading `[pool]` becomes `"component":"pool"`, and the same
redaction applies.

What never reaches a log line or an exported span:

- fields named like credentials (`apiKey`, `authorization`, `token`, `password`…);
- values of environment variables named like credentials, the password in
  `DATABASE_URL`, and every model key the worker decrypts;
- token formats the push scanner knows (GitHub, Anthropic, OpenAI, AWS, Slack…);
- prompts, plans, diffs, messages, command output and run errors, unless
  `GUSTWORK_LOG_CONTENT=1`. Run errors are still on the run page and in
  Admin > System. A failed span carries the error's type, and its message only
  when the error marks it safe (a model call's HTTP status) or with
  `GUSTWORK_LOG_CONTENT=1`.

The readiness probe is unauthenticated, so a behind schema is reported as a
count; the pending migrations are in the log and on Admin > System.

`apps/worker/test/observe.test.ts` runs a blueprint with a model key, a GitHub
token and a database password in play, feeds it gateway call records whose
errors quote the key and the prompt, and asserts none of them shows up in logs,
metrics or spans (captured with an in-memory exporter).

## Dashboards and alerts

- [`grafana-dashboard.json`](grafana-dashboard.json): import into Grafana and
  pick your Prometheus data source.
- [`alerts.yml`](alerts.yml): Prometheus alerting rules for a backed-up queue,
  failing runs, provider errors, sandboxes failing to start, no worker, a
  failing readiness check, runs stopped by their budget and high model spend.
  Budgets nearing their limit are already reported in the app (inbox, email,
  Slack) at the thresholds under Admin > Usage.

## Admin > System

The same picture in the app, for people who may view System: version, running
workers and how many runs they take at once, running and queued runs with the
oldest wait, and the `gustwork doctor` checks (database, migrations, sandboxes,
GitHub and more) the worker runs every hour or on request.
