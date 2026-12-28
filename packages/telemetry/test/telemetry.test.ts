import { afterEach, describe, expect, it } from "vitest";
import {
  addKnownSecret,
  createLogger,
  gustworkMetrics,
  metricsAuthorized,
  Registry,
  redactFields,
  redactString,
  resetKnownSecrets,
  runChecks,
  safeLabel,
} from "../src/index";

const capture = () => {
  const lines: string[] = [];
  const log = createLogger({ service: "test", format: "json", level: "debug", write: (l) => lines.push(l) });
  return { log, lines, parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
};

afterEach(() => {
  resetKnownSecrets();
  delete process.env.GUSTWORK_LOG_CONTENT;
  delete process.env.GUSTWORK_METRICS_TOKEN;
});

describe("logger", () => {
  it("writes one JSON object per line with level, service and context ids", () => {
    const { log, parsed } = capture();
    log.child({ runId: "r1", sessionId: "s1" }).info("run started", { requestId: "req-1", queuedSeconds: 3 });
    expect(parsed()[0]).toMatchObject({ level: "info", service: "test", msg: "run started", runId: "r1", sessionId: "s1", requestId: "req-1", queuedSeconds: 3 });
  });

  it("drops lines below the level", () => {
    const lines: string[] = [];
    const log = createLogger({ service: "t", format: "json", level: "warn", write: (l) => lines.push(l) });
    log.info("quiet");
    log.warn("loud");
    expect(lines).toHaveLength(1);
  });

  it("serializes errors with a redacted message", () => {
    addKnownSecret("hunter2-but-longer");
    const { log, parsed } = capture();
    log.error("boom", { err: new Error("auth failed for hunter2-but-longer") });
    expect(JSON.stringify(parsed()[0])).not.toContain("hunter2-but-longer");
    expect((parsed()[0]!.err as { message: string }).message).toContain("[REDACTED]");
  });
});

describe("redaction", () => {
  it("hides secret fields whatever their value, and keeps token counts", () => {
    expect(redactFields({ apiKey: "x", authorization: "Bearer y", githubToken: "z", password: "p", inputTokens: 12 })).toEqual({
      apiKey: "[redacted]",
      authorization: "[redacted]",
      githubToken: "[redacted]",
      password: "[redacted]",
      inputTokens: 12,
    });
  });

  it("leaves out prompt contents unless GUSTWORK_LOG_CONTENT=1", () => {
    expect(redactFields({ prompt: "fix the payout bug" })).toEqual({ prompt: "[18 chars]" });
    process.env.GUSTWORK_LOG_CONTENT = "1";
    expect(redactFields({ prompt: "fix the payout bug" })).toEqual({ prompt: "fix the payout bug" });
  });

  it("finds credentials from the environment, including the database password", () => {
    process.env.GUSTWORK_TEST_API_KEY = "env-secret-value-123";
    process.env.GUSTWORK_TEST_DB_URL = "postgres://gustwork:db-pass-word-9@db:5432/gustwork";
    resetKnownSecrets();
    const out = JSON.stringify(redactFields({ note: "env-secret-value-123 and db-pass-word-9" }));
    expect(out).not.toContain("env-secret-value-123");
    expect(out).not.toContain("db-pass-word-9");
    delete process.env.GUSTWORK_TEST_API_KEY;
    delete process.env.GUSTWORK_TEST_DB_URL;
  });

  it("keeps the app's own address that Next.js puts in __NEXT_PRIVATE_ORIGIN, and still hides real keys", () => {
    const env = {
      __NEXT_PRIVATE_ORIGIN: "http://localhost:3000",
      GUSTWORK_SECRET_KEY: "gustwork-secret-key-value-1",
      GITHUB_APP_PRIVATE_KEY: "github-private-key-value-2",
    };
    Object.assign(process.env, env);
    resetKnownSecrets();
    try {
      expect(redactString("Open http://localhost:3000/setup")).toBe("Open http://localhost:3000/setup");
      const out = redactString("a gustwork-secret-key-value-1 b github-private-key-value-2");
      expect(out).not.toContain("gustwork-secret-key-value-1");
      expect(out).not.toContain("github-private-key-value-2");
    } finally {
      for (const k of Object.keys(env)) delete process.env[k];
    }
  });

  it("turns secret-looking label values into 'redacted'", () => {
    addKnownSecret("sk-live-known-model-key");
    expect(safeLabel("sk-live-known-model-key")).toBe("redacted");
    expect(safeLabel(`ghp_${"a".repeat(36)}`)).toBe("redacted");
    expect(safeLabel("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(safeLabel("x".repeat(500))).toHaveLength(100);
  });
});

describe("metrics", () => {
  it("renders counters, gauges and histograms in the Prometheus text format", async () => {
    const r = new Registry();
    r.counter("t_total", "A counter.", ["status"]).inc({ status: "ok" }, 2);
    r.gauge("t_depth", "A gauge.").set({}, 5);
    const h = r.histogram("t_seconds", "A histogram.", ["step"], [1, 5]);
    h.observe({ step: "plan" }, 0.5);
    h.observe({ step: "plan" }, 3);
    const text = await r.render();
    expect(text).toContain("# TYPE t_total counter\nt_total{status=\"ok\"} 2");
    expect(text).toContain("t_depth 5");
    expect(text).toContain('t_seconds_bucket{step="plan",le="1"} 1');
    expect(text).toContain('t_seconds_bucket{step="plan",le="5"} 2');
    expect(text).toContain('t_seconds_bucket{step="plan",le="+Inf"} 2');
    expect(text).toContain('t_seconds_count{step="plan"} 2');
  });

  it("escapes label values", async () => {
    const r = new Registry();
    r.counter("e_total", "E.", ["v"]).inc({ v: 'a"b\\c' });
    expect(await r.render()).toContain('e_total{v="a\\"b\\\\c"} 1');
  });

  it("keeps scraping when a collector fails, and reports it", async () => {
    const r = new Registry();
    r.onCollect(() => {
      throw new Error("db down");
    });
    expect(await r.render()).toContain("gustwork_metrics_collector_errors 1");
  });

  it("defines every Gustwork metric once", () => {
    const m = gustworkMetrics();
    expect(() => gustworkMetrics(m.registry)).not.toThrow();
  });
});

describe("health", () => {
  it("passes when every check passes, and names the one that fails", async () => {
    const ok = await runChecks({ a: async () => "fine" });
    expect(ok).toMatchObject({ status: "ok", checks: { a: { ok: true, detail: "fine" } } });
    const bad = await runChecks({ a: async () => {}, b: async () => Promise.reject(new Error("unreachable")) });
    expect(bad.status).toBe("fail");
    expect(bad.checks.b).toMatchObject({ ok: false, detail: "unreachable" });
  });

  it("times out a hanging check", async () => {
    const r = await runChecks({ slow: () => new Promise(() => {}) }, 20);
    expect(r.checks.slow).toMatchObject({ ok: false, detail: "timed out after 20 ms" });
  });

  it("redacts secrets from check errors", async () => {
    addKnownSecret("pg-password-123456");
    const r = await runChecks({ db: async () => Promise.reject(new Error("login failed: pg-password-123456")) });
    expect(r.checks.db!.detail).not.toContain("pg-password-123456");
  });

  it("only accepts the configured metrics token", () => {
    expect(metricsAuthorized("Bearer abc")).toBe(false); // no token configured
    process.env.GUSTWORK_METRICS_TOKEN = "s3cret-scrape-token";
    expect(metricsAuthorized("Bearer s3cret-scrape-token")).toBe(true);
    expect(metricsAuthorized("Bearer s3cret-scrape-tokem")).toBe(false);
    expect(metricsAuthorized(null)).toBe(false);
  });
});

describe("captureConsole", () => {
  it("turns console lines into JSON log lines, with the [name] prefix as a component", async () => {
    const { captureConsole, createLogger } = await import("../src/logger");
    const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    const lines: string[] = [];
    try {
      captureConsole(createLogger({ service: "worker", format: "json", write: (l) => lines.push(l) }), "json");
      console.warn("[pool] no pool for", "acme/api");
      console.error("[notify]", new Error("smtp down"));
      console.log("plain line");
    } finally {
      Object.assign(console, saved);
    }
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed[0]).toMatchObject({ level: "warn", component: "pool", msg: "no pool for acme/api" });
    expect(parsed[1]).toMatchObject({ level: "error", component: "notify", msg: "smtp down", err: { message: "smtp down" } });
    expect(parsed[2]).toMatchObject({ level: "info", msg: "plain line" });
  });

  it("leaves the console alone outside the JSON format", async () => {
    const { captureConsole, createLogger } = await import("../src/logger");
    const before = console.log;
    captureConsole(createLogger({ service: "worker", format: "pretty" }), "pretty");
    expect(console.log).toBe(before);
  });
});
