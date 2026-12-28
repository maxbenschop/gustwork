import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { repoFromRemote } from "../src/git";
import { main } from "../src/main";
import { fit, makeOut, type Out } from "../src/output";
import { exitCodeFor, formatEvent } from "../src/watch";

const capture = (json = false): Out & { lines: string[]; errors: string[] } => {
  const lines: string[] = [];
  const errors: string[] = [];
  return { json, color: false, tty: false, width: 80, lines, errors, write: (l) => void lines.push(l), error: (l) => void errors.push(l) };
};

/** A fake Gustwork server: routes are "METHOD /path" → handler returning [status, body]. */
type Route = (body: Record<string, unknown>, url: URL, headers: Headers) => [number, unknown];
const server = (routes: Record<string, Route>) => {
  const seen: { method: string; path: string; body: Record<string, unknown>; auth: string | null }[] = [];
  const fetchImpl = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const headers = new Headers(init.headers);
    seen.push({ method, path: url.pathname + url.search, body, auth: headers.get("authorization") });
    const route = routes[`${method} ${url.pathname}`];
    const [status, data] = route ? route(body, url, headers) : [404, { error: "not_found", message: `no route ${url.pathname}` }];
    return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
};

const RUN = "11111111-2222-4333-8444-555555555555";
const run = (status: string, extra: Record<string, unknown> = {}) => ({
  id: RUN,
  status,
  statusLabel: { succeeded: "Succeeded", failed: "Failed", needs_human: "Needs you", running: "Running", queued: "Queued", cancelled: "Cancelled" }[status],
  blueprint: "plan",
  blueprintLabel: "Plan",
  workspace: { id: "w", name: "Payments" },
  session: { id: "s", title: "Fix JPY rounding" },
  branch: null,
  prUrl: null,
  error: null,
  url: "https://gustwork.test/w/w/s/s",
  createdAt: "2026-12-01T00:00:00Z",
  finishedAt: null,
  ...extra,
});

let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  env = { XDG_CONFIG_HOME: await mkdtemp(join(tmpdir(), "gustwork-cli-")), GUSTWORK_URL: "https://gustwork.test", GUSTWORK_TOKEN: `gustwork_${"x".repeat(43)}` };
});
const noSleep = async () => {};

describe("repoFromRemote", () => {
  it.each([
    ["git@github.com:acme/api.git", "acme/api"],
    ["https://github.com/acme/api", "acme/api"],
    ["https://github.com/acme/api.git\n", "acme/api"],
    ["ssh://git@ghe.acme.com:22/acme/web.app.git", "acme/web.app"],
    ["https://gitlab.com/group/sub/api.git", "sub/api"],
    ["https://acme@dev.azure.com/acme/Payments/_git/api", "acme/Payments/api"],
    ["https://ado.acme.com/tfs/DefaultCollection/Payments/_git/api", "DefaultCollection/Payments/api"],
    ["git@ssh.dev.azure.com:v3/acme/Payments/api", "acme/Payments/api"],
  ])("%s → %s", (remote, repo) => expect(repoFromRemote(remote)).toBe(repo));

  it("returns null for something else", () => expect(repoFromRemote("/tmp/local-repo")).toBeNull());
});

describe("output", () => {
  it("turns color off for NO_COLOR and when not a TTY", () => {
    const tty = { isTTY: true, columns: 120, write: () => true } as unknown as NodeJS.WriteStream;
    expect(makeOut({ json: false, stream: tty, env: {} }).color).toBe(true);
    expect(makeOut({ json: false, stream: tty, env: { NO_COLOR: "1" } }).color).toBe(false);
    expect(makeOut({ json: false, stream: { ...tty, isTTY: false } as NodeJS.WriteStream, env: {} }).color).toBe(false);
  });

  it("cuts long lines to the width", () => {
    expect(fit("x".repeat(100), 80)).toHaveLength(80);
    expect(fit("a\nb", 80)).toBe("a b");
  });
});

describe("watch", () => {
  it("maps final statuses to exit codes", () => {
    expect(exitCodeFor("succeeded")).toBe(0);
    expect(exitCodeFor("failed")).toBe(1);
    expect(exitCodeFor("cancelled")).toBe(1);
    expect(exitCodeFor("needs_human")).toBe(3);
  });

  it("leads each event line with its status word", () => {
    expect(formatEvent({ type: "question", text: "Round down?" })?.text).toBe("Needs you  The agent has a question: Round down?");
    expect(formatEvent({ type: "pr.opened", number: 4, url: "https://github.com/a/b/pull/4" })?.text).toBe("PR opened  https://github.com/a/b/pull/4");
    expect(formatEvent({ type: "work.unfinished", step: "implement", branch: "gustwork/fix-rounding", commit: "abc" })?.text).toBe("Unfinished work pushed to gustwork/fix-rounding");
  });

  for (const [status, code] of [["succeeded", 0], ["failed", 1], ["needs_human", 3]] as const) {
    it(`streams events and exits ${code} when the run ends ${status}`, async () => {
      let polls = 0;
      const { fetchImpl } = server({
        [`GET /api/v1/runs/${RUN}`]: (_b, url) => {
          polls++;
          const after = Number(url.searchParams.get("after"));
          return after === 0
            ? [200, { run: run("running"), events: [{ id: 1, event: { type: "step.started", step: "plan", kind: "agent" } }], question: null, continuedBy: null }]
            : [200, { run: run(status), events: [], question: status === "needs_human" ? { id: "q", text: "Round down?", answered: false } : null, continuedBy: null }];
        },
      });
      const out = capture();
      expect(await main(["watch", RUN], { out, env, fetch: fetchImpl, sleep: noSleep })).toBe(code);
      expect(polls).toBe(2);
      expect(out.lines[0]).toBe("Step plan started");
      if (status === "needs_human") expect(out.lines).toContain(`Answer with: gustwork answer ${RUN} "<answer>"`);
    });
  }

  it("writes one JSON object per line with --json", async () => {
    const { fetchImpl } = server({ [`GET /api/v1/runs/${RUN}`]: () => [200, { run: run("succeeded"), events: [{ id: 1, event: { type: "log", step: "s", message: "hi" } }], question: null, continuedBy: null }] });
    const out = capture(true);
    expect(await main(["watch", RUN, "--json"], { out, env, fetch: fetchImpl, sleep: noSleep })).toBe(0);
    expect(out.lines.map((l) => JSON.parse(l).type)).toEqual(["event", "run"]);
  });
});

describe("commands", () => {
  it("starts a session in the workspace of the git remote", async () => {
    const { fetchImpl, seen } = server({ "POST /api/v1/sessions": () => [201, { run: run("queued") }] });
    const out = capture();
    expect(await main(["start", "fix", "the JPY rounding"], { out, env, fetch: fetchImpl, repo: async () => "acme/payments" })).toBe(0);
    expect(seen[0]).toMatchObject({ body: { workspace: "acme/payments", request: "fix the JPY rounding", mode: "plan" }, auth: `Bearer ${env.GUSTWORK_TOKEN}` });
    expect(out.lines).toContain("https://gustwork.test/w/w/s/s");
  });

  it("hands off a plan from stdin as one PR unless --stack", async () => {
    const { fetchImpl, seen } = server({ "POST /api/v1/handoffs": () => [201, { run: run("queued", { blueprint: "implement-plan" }) }] });
    const deps = { out: capture(), env, fetch: fetchImpl, repo: async () => null, readStdin: async () => "# Plan\n\n1. Do it" };
    expect(await main(["handoff", "-", "-w", "Payments"], deps)).toBe(0);
    expect(await main(["handoff", "-", "-w", "Payments", "--stack"], deps)).toBe(0);
    expect(seen.map((s) => s.body.stack)).toEqual([false, true]);
    expect(seen[0]!.body).toMatchObject({ workspace: "Payments", plan: "# Plan\n\n1. Do it" });
  });

  it("names the base branch a plan waiting for approval was sent in for (gustwork#207)", async () => {
    const blocked = { run: null, blocked: "Needs 1 approval. Ask a teammate to review it.", base: "release/2.4", url: "https://gustwork.test/w/w/s/s" };
    const { fetchImpl, seen } = server({ "POST /api/v1/handoffs": () => [202, blocked] });
    const out = capture();
    const deps = { out, env, fetch: fetchImpl, repo: async () => null, readStdin: async () => "# Plan" };
    expect(await main(["handoff", "-", "-w", "Payments", "--base", "release/2.4"], deps)).not.toBe(0);
    expect(seen[0]!.body.base).toBe("release/2.4");
    expect(out.lines.join("\n")).toContain("Once approved, hand it off against release/2.4");
    // Without --base there is nothing to carry.
    out.lines.length = 0;
    await main(["handoff", "-", "-w", "Payments"], deps);
    expect(out.lines.join("\n")).not.toContain("hand it off against");
  });

  it("says what to do when nothing is in flight", async () => {
    const { fetchImpl } = server({ "GET /api/v1/runs": () => [200, []] });
    const out = capture();
    expect(await main(["ls"], { out, env, fetch: fetchImpl })).toBe(0);
    expect(out.lines).toEqual(["Nothing in flight. Run gustwork start to begin."]);
  });

  it("answers a question by run id prefix", async () => {
    const { fetchImpl, seen } = server({
      "GET /api/v1/runs": () => [200, [run("needs_human")]],
      [`POST /api/v1/runs/${RUN}/answer`]: () => [201, { run: { ...run("queued"), id: "99999999-2222-4333-8444-555555555555" } }],
    });
    const out = capture();
    expect(await main(["answer", RUN.slice(0, 8), "Round", "down"], { out, env, fetch: fetchImpl })).toBe(0);
    expect(seen.at(-1)!.body).toEqual({ text: "Round down" });
    expect(out.lines[0]).toMatch(/^Answer sent to the agent/);
  });

  it("tells you to log in", async () => {
    const out = capture();
    expect(await main(["ls"], { out, env: { XDG_CONFIG_HOME: env.XDG_CONFIG_HOME } })).toBe(1);
    expect(out.errors).toEqual(["Not logged in. Run gustwork login."]);
  });

  it("refuses unknown flags with exit code 2", async () => {
    const out = capture();
    expect(await main(["ls", "--nope"], { out, env })).toBe(2);
  });

  it("logs in with a device code and stores the token privately", async () => {
    let polls = 0;
    const token = `gustwork_${"t".repeat(43)}`;
    const { fetchImpl } = server({
      "POST /api/cli/device": () => [200, { device_code: "dev", user_code: "BCDF-GHJK", verification_uri: "u", verification_uri_complete: "https://gustwork.test/cli/authorize?code=BCDF-GHJK", interval: 2, expires_in: 600 }],
      "POST /api/cli/token": () => (++polls < 2 ? [400, { error: "authorization_pending", message: "waiting" }] : [200, { token, user: { email: "max@acme.com" } }]),
    });
    const out = capture();
    const loginEnv = { XDG_CONFIG_HOME: env.XDG_CONFIG_HOME };
    expect(await main(["login", "--url", "https://gustwork.test/"], { out, env: loginEnv, fetch: fetchImpl, sleep: noSleep })).toBe(0);
    expect(out.lines).toContain("Signed in as max@acme.com on https://gustwork.test");
    const file = join(env.XDG_CONFIG_HOME!, "gustwork", "config.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ url: "https://gustwork.test", token });
    expect((await stat(file)).mode & 0o077).toBe(0);
  });
});

describe("gustwork tests upload", () => {
  const map = { version: 1, tests: { "src/a.test.ts": ["src/a.ts"] } };
  const sha = "a".repeat(40);

  it("uploads the map for the checked-out commit of the current repo", async () => {
    const { fetchImpl, seen } = server({ "POST /api/v1/test-maps": () => [201, { workspace: { name: "Payments" }, commit: sha, tests: 1, files: 1 }] });
    const out = capture();
    const deps = { out, env, fetch: fetchImpl, repo: async () => "acme/payments", head: async () => sha, readStdin: async () => JSON.stringify(map) };
    expect(await main(["tests", "upload", "-"], deps)).toBe(0);
    expect(seen[0]).toMatchObject({ method: "POST", path: "/api/v1/test-maps", body: { workspace: "acme/payments", commit: sha, map } });
    expect(out.lines).toEqual(["Uploaded the coverage map for Payments at aaaaaaa: 1 tests over 1 files"]);
  });

  it("prefers --commit, and refuses a file that is not JSON before calling the server", async () => {
    const { fetchImpl, seen } = server({ "POST /api/v1/test-maps": () => [201, { workspace: { name: "P" }, commit: "b".repeat(40), tests: 1, files: 1 }] });
    const deps = { out: capture(), env, fetch: fetchImpl, repo: async () => null, head: async () => sha, readStdin: async () => JSON.stringify(map) };
    expect(await main(["tests", "upload", "-", "--commit", "b".repeat(40), "-w", "P"], deps)).toBe(0);
    expect(seen[0]!.body.commit).toBe("b".repeat(40));

    const bad = capture();
    expect(await main(["tests", "upload", "-"], { ...deps, out: bad, readStdin: async () => "nope" })).toBe(1);
    expect(bad.errors).toEqual(["stdin is not JSON."]);
    expect(seen).toHaveLength(1);
  });

  it("shows the server's reason for refusing a map", async () => {
    const { fetchImpl } = server({ "POST /api/v1/test-maps": () => [400, { error: "invalid", message: "That is not a valid coverage map: the map lists no tests" }] });
    const out = capture();
    const deps = { out, env, fetch: fetchImpl, repo: async () => "acme/payments", head: async () => sha, readStdin: async () => "{}" };
    expect(await main(["tests", "upload", "-"], deps)).toBe(1);
    expect(out.errors).toEqual(["That is not a valid coverage map: the map lists no tests"]);
  });
});

describe("gustwork config", () => {
  const FILE = "version: 1\nproviders:\n  - name: Anthropic\n    protocol: anthropic\n    baseUrl: https://api.anthropic.com\n    models: [claude-sonnet-5-5]\n    apiKey: { secretRef: anthropic-key }\n";
  const plan = (changes: unknown[], errors: string[] = []) => ({ plan: { changes, errors, missingSecrets: [], notes: [] }, text: changes.length ? "+ provider Anthropic\n\nPlan: 1 to create, 0 to update, 0 to delete." : "No changes. The install matches the configuration." });
  const CREATE = [{ section: "providers", action: "create", name: "Anthropic", fields: [], secrets: { apiKey: "set" } }];

  it("exports the configuration as YAML, to the terminal or a file", async () => {
    const { fetchImpl, seen } = server({ "GET /api/v1/admin/config": () => [200, { config: { version: 1 }, yaml: "version: 1\nteams: []\n" }] });
    const out = capture();
    expect(await main(["config", "export"], { out, env, fetch: fetchImpl })).toBe(0);
    expect(out.lines).toEqual(["version: 1\nteams: []"]);
    const file = join(env.XDG_CONFIG_HOME!, "gustwork.yaml");
    expect(await main(["config", "export", "-o", file, "--sections", "teams,roles"], { out: capture(), env, fetch: fetchImpl })).toBe(0);
    expect(await readFile(file, "utf8")).toBe("version: 1\nteams: []\n");
    expect(seen[1]!.path).toBe("/api/v1/admin/config?sections=teams%2Croles");
  });

  it("says on stderr which sections a plain export left out, keeping the YAML clean", async () => {
    const note = "Left out workspaces: Two workspaces are called API. Configuration identifies them by name: rename or remove one first.";
    const { fetchImpl } = server({ "GET /api/v1/admin/config": () => [200, { config: { version: 1 }, yaml: "version: 1\nteams: []\n", notes: [note] }] });
    const out = capture();
    expect(await main(["config", "export"], { out, env, fetch: fetchImpl })).toBe(0);
    expect(out.lines).toEqual(["version: 1\nteams: []"]);
    expect(out.errors).toEqual([note]);
  });

  it("plans without changing anything, sending the secrets it finds in the environment", async () => {
    const { fetchImpl, seen } = server({ "POST /api/v1/admin/config/plan": () => [200, plan(CREATE)] });
    const out = capture();
    const deps = { out, env: { ...env, GUSTWORK_CONFIG_SECRET_ANTHROPIC_KEY: "sk-ant-test" }, fetch: fetchImpl, readStdin: async () => FILE };
    expect(await main(["config", "plan", "-"], deps)).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.body).toEqual({ config: FILE, secrets: { "anthropic-key": "sk-ant-test" } });
    expect(out.lines[0]).toContain("+ provider Anthropic");
  });

  it("applies after showing the plan, and only once confirmed", async () => {
    const routes = { "POST /api/v1/admin/config/plan": () => [200, plan(CREATE)] as [number, unknown], "PUT /api/v1/admin/config": () => [200, { applied: true, plan: plan(CREATE).plan, summary: "1 created, 0 updated, 0 deleted" }] as [number, unknown] };
    const declined = server(routes);
    const out = capture();
    expect(await main(["config", "apply", "-"], { out, env, fetch: declined.fetchImpl, readStdin: async () => FILE, confirm: async () => false })).toBe(0);
    expect(declined.seen.map((s) => s.method)).toEqual(["POST"]);
    expect(out.lines.at(-1)).toBe("Nothing was applied.");

    const yes = server(routes);
    const applied = capture();
    expect(await main(["config", "apply", "-", "--yes"], { out: applied, env, fetch: yes.fetchImpl, readStdin: async () => FILE })).toBe(0);
    expect(yes.seen.map((s) => `${s.method} ${s.path}`)).toEqual(["POST /api/v1/admin/config/plan", "PUT /api/v1/admin/config"]);
    expect(applied.lines.at(-1)).toBe("Applied: 1 created, 0 updated, 0 deleted.");
  });

  it("does not apply unasked when nobody can be asked, when nothing differs, or when the plan has errors", async () => {
    const unattended = server({ "POST /api/v1/admin/config/plan": () => [200, plan(CREATE)] });
    const out = capture();
    expect(await main(["config", "apply", "-"], { out, env, fetch: unattended.fetchImpl, readStdin: async () => FILE })).toBe(2);
    expect(out.errors[0]).toMatch(/--yes/);

    const same = server({ "POST /api/v1/admin/config/plan": () => [200, plan([])] });
    const quiet = capture();
    expect(await main(["config", "apply", "-", "--yes"], { out: quiet, env, fetch: same.fetchImpl, readStdin: async () => FILE })).toBe(0);
    expect(quiet.lines).toEqual(["No changes. The install matches the configuration."]);

    const broken = server({ "POST /api/v1/admin/config/plan": () => [200, { ...plan(CREATE, ['The secret "anthropic-key" has no value.']), text: 'Error: The secret "anthropic-key" has no value.' }] });
    expect(await main(["config", "apply", "-", "--yes"], { out: capture(), env, fetch: broken.fetchImpl, readStdin: async () => FILE })).toBe(1);
    for (const s of [unattended, same, broken]) expect(s.seen.every((r) => r.method === "POST")).toBe(true);
  });

  it("shows the server's reason for refusing a configuration", async () => {
    const { fetchImpl } = server({ "POST /api/v1/admin/config/plan": () => [422, { error: "invalid_config", message: "The configuration is not valid:\n- colour: Unrecognized key" }] });
    const out = capture();
    expect(await main(["config", "plan", "-"], { out, env, fetch: fetchImpl, readStdin: async () => "colour: blue" })).toBe(1);
    expect(out.errors[0]).toContain("colour: Unrecognized key");
  });
});
