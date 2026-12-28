import { parseBlueprint, runBlueprint, type EngineDeps, type ModelAccess, type RunEvent, type Sandbox } from "@gustwork/core";
import { HttpChatModel, type CallRecord } from "@gustwork/gateway";
import { addKnownSecret, createLogger, gustworkMetrics, resetKnownSecrets, withSpan } from "@gustwork/telemetry";
import { context, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";
import { afterEach, describe, expect, it } from "vitest";
import { observeModelCall, observeRun } from "../src/observe";

/**
 * Acceptance test for HALL-57: a run with a real model key, a GitHub token in
 * the environment and private prompt contents leaves none of them in the
 * worker's log lines, its Prometheus output or the spans it exports.
 */

const MODEL_KEY = "sk-ant-api03-THIS-IS-THE-MODEL-KEY-0123456789";
const GITHUB_TOKEN = `ghp_${"T".repeat(36)}`;
const DB_PASSWORD = "very-private-db-password";
const PROMPT_SECRET = "the board meeting is on the 14th";

const bp = parseBlueprint(`
name: implement
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone, createBranch: true }
  - { id: build, kind: agent, prompt: "@agents/implement.md" }
  - { id: push, kind: push }
  - { id: pr, kind: open_pr, title: "Do the thing" }
  - { id: ci, kind: ci_loop, maxRounds: 2 }
  - { id: review, kind: review, reviewers: [security] }
`);

function fakeDeps(): Omit<EngineDeps, "chat"> {
  const sandbox: Sandbox = {
    id: "sandbox-0123456789abcdef",
    async exec(cmd) {
      if (cmd === "git diff --cached --quiet") return { exitCode: 1, stdout: "", stderr: "" };
      if (cmd === "git rev-parse HEAD") return { exitCode: 0, stdout: "abc", stderr: "" };
      if (cmd.includes("git diff")) return { exitCode: 0, stdout: `+// ${PROMPT_SECRET}`, stderr: "" };
      if (cmd.startsWith("cat .gustwork/question.md")) return { exitCode: 1, stdout: "", stderr: "" };
      if (cmd.startsWith("git ls-remote")) return { exitCode: 2, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    readFile: async () => "",
    writeFile: async () => {},
    destroy: async () => {},
  };
  const ci = ["failure", "success"] as const;
  let round = 0;
  return {
    sandboxes: { create: async () => sandbox },
    harness: { name: "fake", run: async () => ({ exitCode: 0, stdout: `done: ${PROMPT_SECRET} with ${MODEL_KEY}`, stderr: "" }) },
    forge: {
      reviewThreads: async () => [],
      replyToReviewThread: async () => {},
      gitRemote: async () => ({ url: "https://github.com/acme/api.git", headers: { authorization: `Bearer ${GITHUB_TOKEN}` } }),
      openPullRequest: async () => ({ number: 7, url: "https://github.com/acme/api/pull/7" }),
      ciStatus: async () => ({ state: ci[Math.min(round++, 1)]!, failures: `token ${GITHUB_TOKEN} leaked in test output` }),
      postReview: async () => {},
      pullRequestStatus: async () => ({ state: "open", review: { state: "none", by: [] }, additions: 0, deletions: 0, base: "main", mergeable: "clean", headSha: "abc" }),
      findPullRequest: async () => undefined,
      updatePullRequestBase: async () => {},
      setDraft: async () => {},
      closePullRequest: async () => {},
      deleteBranch: async () => false,
      readFiles: async () => [],
      requestReviewers: async ({ reviewers }) => ({ requested: reviewers, problems: [] }),
      reviewHistory: async () => [],
      pullRequest: async () => {
        throw new Error("not used");
      },
    },
    origin: () => ({ url: "http://git.gustwork.internal/acme/api.git", gitConfig: { "http.proxy": "http://lease:lease-secret-0123@proxy:3128" } }),
    prompts: async () => `Implement: {{plan}}`,
    clock: { sleep: async () => {}, now: () => 0 },
  };
}

let provider: NodeTracerProvider | undefined;

/** Registers a tracer provider that keeps finished spans in memory, as the OTLP exporter would send them. */
function captureSpans() {
  const exporter = new InMemorySpanExporter();
  provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  provider.register();
  return exporter;
}

afterEach(async () => {
  await provider?.shutdown();
  provider = undefined;
  trace.disable();
  context.disable();
  delete process.env.GUSTWORK_LOG_CONTENT;
  resetKnownSecrets();
  delete process.env.GITHUB_TOKEN;
  delete process.env.DATABASE_URL;
});

describe("worker telemetry", () => {
  it("never puts secret values or prompt contents in logs, metric labels or spans", async () => {
    const spans = captureSpans();
    process.env.GITHUB_TOKEN = GITHUB_TOKEN;
    process.env.DATABASE_URL = `postgres://gustwork:${DB_PASSWORD}@db:5432/gustwork`;
    resetKnownSecrets();
    addKnownSecret(MODEL_KEY); // what the worker does once it decrypts the provider key

    const lines: string[] = [];
    const log = createLogger({ service: "worker", format: "json", level: "debug", write: (l) => lines.push(l) });
    const metrics = gustworkMetrics();
    const model: ModelAccess = { model: "claude-sonnet-5-5", protocol: "anthropic", baseUrl: "http://llm", apiKey: MODEL_KEY };
    // The provider is named after its key by mistake: the label must not carry it.
    const o = observeRun({ runId: "run-1", orgId: "org-1", blueprint: "implement", provider: MODEL_KEY, model: model.model }, metrics, log.child({ runId: "run-1" }));

    // The provider answers once, then fails with an error body that echoes the key and the prompt.
    let calls = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      calls++;
      expect(String(init.body)).toContain(PROMPT_SECRET); // the prompt does reach the model
      if (calls > 1) return new Response(`invalid key ${MODEL_KEY} for prompt ${PROMPT_SECRET}`, { status: 401 });
      return Response.json({ content: [{ type: "text", text: "LGTM" }], usage: { input_tokens: 120, output_tokens: 8 } });
    }) as typeof fetch;
    const chat = o.chat(new HttpChatModel(fetchImpl));
    const deps = fakeDeps();

    const emit = (e: RunEvent) => {
      o.onEvent(e);
      log.info("event", { event: e });
    };
    const result = await runBlueprint(bp, { repo: "acme/api", base: "main", branch: "gustwork/x", plan: PROMPT_SECRET }, model, {
      ...deps,
      chat,
      sandboxes: { create: (opts) => o.sandbox(() => deps.sandboxes.create(opts)) },
      forge: o.forge(deps.forge),
    }, emit);
    o.close();
    expect(result.status).toBe("succeeded");

    // A failing call, logged the way the worker logs errors.
    await chat.complete({ model, system: "s", user: PROMPT_SECRET }).catch((err) => log.error("model call failed", { err, prompt: PROMPT_SECRET }));
    // What the model gateway records for the run's calls: one served, one refused by the provider
    // with a reply that echoes the key and the prompt, one the gateway refused itself.
    const call: CallRecord = {
      runId: "run-1",
      userId: null,
      providerId: "p1",
      model: model.model,
      requestedModel: model.model,
      path: "/v1/messages",
      status: 200,
      usage: { inputTokens: 120, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
      costUsd: 0.0005,
      latencyMs: 850,
      attempt: 1,
      fallback: false,
    };
    // The provider is named after its key by mistake: the label must not carry it.
    observeModelCall(metrics, log, call, MODEL_KEY);
    observeModelCall(metrics, log, { ...call, status: 401, costUsd: null, usage: { ...call.usage, inputTokens: 0, outputTokens: 0 }, error: `invalid key ${MODEL_KEY} for prompt ${PROMPT_SECRET}` }, MODEL_KEY);
    observeModelCall(metrics, log, { ...call, status: 402, attempt: 0, error: `over budget for ${PROMPT_SECRET}` }, MODEL_KEY);
    log.info("config", { databaseUrl: process.env.DATABASE_URL, headers: { authorization: `Bearer ${GITHUB_TOKEN}` } });

    const logs = lines.join("\n");
    const prom = await metrics.registry.render();
    const finished = spans.getFinishedSpans();
    const exported = JSON.stringify(finished.map((s) => ({ name: s.name, status: s.status, attributes: s.attributes, events: s.events })));
    for (const secret of [MODEL_KEY, GITHUB_TOKEN, DB_PASSWORD, "lease-secret-0123", PROMPT_SECRET]) {
      expect(logs, `log lines contain ${secret}`).not.toContain(secret);
      expect(prom, `metrics contain ${secret}`).not.toContain(secret);
      expect(exported, `spans contain ${secret}`).not.toContain(secret);
    }

    // The failed model call is traced with the safe message only.
    const failed = finished.filter((s) => s.name === "model.call" && s.status.code === 2);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.status.message).toBe("model call failed: 401");
    expect(failed[0]!.attributes["gustwork.run_id"]).toBe("run-1");
    expect(finished.some((s) => s.name === "step review")).toBe(true);

    // And the telemetry is actually there.
    expect(prom).toContain('gustwork_model_requests_total{provider="redacted",model="claude-sonnet-5-5",outcome="ok"} 1');
    expect(prom).toContain('gustwork_model_requests_total{provider="redacted",model="claude-sonnet-5-5",outcome="http_401"} 1');
    expect(prom).toContain('gustwork_model_requests_total{provider="redacted",model="claude-sonnet-5-5",outcome="refused"} 1');
    expect(prom).toContain('gustwork_model_cost_usd_total{provider="redacted",model="claude-sonnet-5-5"} 0.0005');
    expect(prom).toContain('gustwork_model_tokens_total{provider="redacted",model="claude-sonnet-5-5",direction="input"} 120');
    expect(prom).toContain('gustwork_ci_rounds_total{blueprint="implement",result="failure"} 1');
    expect(prom).toContain('gustwork_ci_rounds_total{blueprint="implement",result="success"} 1');
    expect(prom).toContain('gustwork_sandbox_starts_total{kind="cold",outcome="ok"} 1');
    expect(prom).toContain("gustwork_sandboxes_active 0");
    expect(prom).toContain('gustwork_step_duration_seconds_count{blueprint="implement",kind="review",outcome="ok"} 1');
    expect(lines.some((l) => JSON.parse(l).msg === "step finished")).toBe(true);
    expect(lines.every((l) => JSON.parse(l).runId === "run-1")).toBe(false); // the plain logger lines carry no run id
  });

  it("exports an error's own message on a span only with GUSTWORK_LOG_CONTENT=1", async () => {
    const spans = captureSpans();
    const fail = () => withSpan("job", {}, async () => {
      throw new Error(`command failed: ${PROMPT_SECRET}`);
    }).catch(() => {});
    await fail();
    process.env.GUSTWORK_LOG_CONTENT = "1";
    await fail();
    const [hidden, shown] = spans.getFinishedSpans();
    expect(hidden!.status).toEqual({ code: 2 });
    expect(hidden!.attributes["error.type"]).toBe("Error");
    expect(shown!.status.message).toBe(`command failed: ${PROMPT_SECRET}`);
  });
});
