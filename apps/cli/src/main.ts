import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { Api, CliError, NOT_LOGGED_IN, type RunDetail, type RunJson } from "./api";
import { clearToken, configPath, readConfig, writeConfig } from "./config";
import { currentRepo, headCommit } from "./git";
import { fit, makeOut, paint, spinner, type Out } from "./output";
import { EXIT, exitCodeFor, follow, printSummary, statusText } from "./watch";

export const HELP = `gustwork: start and follow Gustwork work from the terminal

Usage:
  gustwork login [--url <url>] [--no-browser]   Sign in with a code you confirm in the browser
  gustwork logout                               Forget the token on this machine
  gustwork whoami                               Who you are signed in as
  gustwork workspaces                           List workspaces
  gustwork start "<request>" [--research]       Start a session (plans first unless --research)
  gustwork handoff <plan.md|-> [--stack] [--base <branch>]
                                              Hand a local plan to an agent (one PR unless --stack)
  gustwork ls [--all]                           Your runs, newest first
  gustwork watch <run>                          Stream a run; exits 0 done, 1 failed, 3 needs you
  gustwork answer <run> "<text>"                Answer the agent's question
  gustwork attach <run>                         Watch, and answer questions as they come
  gustwork cancel <run>                         Cancel a queued or running run
  gustwork blueprint check [--server] [path ...] Check blueprint files (see docs/blueprints.md)
  gustwork tests upload <map.json|-> [--commit <sha>]
                                              Upload a test coverage map built in CI (docs/test-selection.md)
  gustwork config export [-o <file>]            Write the organization's configuration as YAML (docs/config-as-code.md)
  gustwork config plan <file|->                 Show what applying a configuration would change
  gustwork config apply <file|-> [--yes]        Show the changes, then apply them as one audited change

Options:
  -w, --workspace <name>   Workspace name or owner/repo (default: from the git remote)
  -m, --model <model>      Model to use (default: the first one set up)
      --base <branch>      handoff: build on this branch instead of the workspace's base branch
      --watch              After start or handoff, follow the run
      --json               Machine-readable output (one JSON object per line)
  -o, --output <file>      config export: write to a file instead of the terminal
      --sections <list>    config export: only these sections, comma separated
  -y, --yes                config apply: don't ask before applying
  -h, --help               Show this help

Environment: GUSTWORK_URL, GUSTWORK_TOKEN, GUSTWORK_WORKSPACE, NO_COLOR,
GUSTWORK_CONFIG_SECRET_<NAME> (the value of \`secretRef: <name>\` in a configuration).`;

const OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string", short: "w" },
  model: { type: "string", short: "m" },
  title: { type: "string" },
  commit: { type: "string" },
  output: { type: "string", short: "o" },
  sections: { type: "string" },
  yes: { type: "boolean", short: "y" },
  research: { type: "boolean" },
  stack: { type: "boolean" },
  base: { type: "string" },
  watch: { type: "boolean" },
  all: { type: "boolean" },
  json: { type: "boolean" },
  "no-browser": { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} satisfies ParseArgsConfig["options"];

export type Flags = { [K in keyof typeof OPTIONS]?: (typeof OPTIONS)[K]["type"] extends "string" ? string : boolean };

export function parse(argv: string[]): { command?: string; args: string[]; flags: Flags } {
  try {
    const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
    return { command: positionals[0], args: positionals.slice(1), flags: values as Flags };
  } catch (err) {
    throw new CliError(`${err instanceof Error ? err.message : String(err)}\nRun gustwork --help for usage.`, EXIT.usage, "usage");
  }
}

export interface Context {
  flags: Flags;
  args: string[];
  out: Out;
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  repo?: () => Promise<string | null>;
  /** Asks before `gustwork config apply` changes anything; resolves true to go ahead. */
  confirm?: (question: string) => Promise<boolean>;
  /** The checked-out commit, for `gustwork tests upload` without --commit. */
  head?: () => Promise<string | null>;
  readStdin?: () => Promise<string>;
}

const usage = (message: string) => new CliError(`${message}\nRun gustwork --help for usage.`, EXIT.usage, "usage");

async function client(ctx: Context): Promise<Api> {
  const cfg = await readConfig(ctx.env);
  if (!cfg.url || !cfg.token) throw new CliError(NOT_LOGGED_IN, 1, "unauthorized");
  return new Api(cfg.url, cfg.token, ctx.fetch);
}

async function workspaceRef(ctx: Context): Promise<string | undefined> {
  return ctx.flags.workspace || ctx.env.GUSTWORK_WORKSPACE || (await (ctx.repo ?? currentRepo)()) || undefined;
}

const runLine = (out: Out, r: RunJson) =>
  fit(`${r.id.slice(0, 8)}  ${statusText(out, r).padEnd(out.color ? 20 : 10)}  ${r.blueprintLabel.padEnd(14)}  ${r.workspace?.name ?? ""}  ${r.session?.title ?? ""}`, out.width);

function started(ctx: Context, run: RunJson, verb: string) {
  if (ctx.out.json) return ctx.out.write(JSON.stringify({ type: "run", run }));
  ctx.out.write(`${verb} in ${run.workspace?.name ?? "the workspace"}: ${run.session?.title ?? run.blueprintLabel}`);
  ctx.out.write(`Run ${run.id}`);
  ctx.out.write(run.url);
  if (!ctx.flags.watch) ctx.out.write(paint(ctx.out, "dim", `Follow it with: gustwork watch ${run.id}`));
}

/** Accepts a full run id or the 8-character prefix `gustwork ls` prints. */
async function resolveRun(api: Api, ref: string | undefined): Promise<string> {
  if (!ref) throw usage("Which run? Pass its id from gustwork ls.");
  if (/^[0-9a-f-]{36}$/i.test(ref)) return ref;
  const mine = await api.get<RunJson[]>(`/api/v1/runs?all=1&limit=100`);
  const matches = mine.filter((r) => r.id.startsWith(ref.toLowerCase()));
  if (matches.length === 1) return matches[0]!.id;
  throw new CliError(matches.length ? `"${ref}" matches more than one run; use more characters.` : `No recent run starts with "${ref}".`);
}

async function watchRun(ctx: Context, api: Api, runId: string, interactive: boolean): Promise<number> {
  let id = runId;
  for (;;) {
    const d = await follow(id, { api, out: ctx.out, sleep: ctx.sleep });
    const open = d.question && !d.question.answered;
    if (!interactive || !open || ctx.out.json || !process.stdin.isTTY) {
      printSummary(ctx.out, d);
      return exitCodeFor(d.run.status);
    }
    ctx.out.write(paint(ctx.out, "yellow", `Needs you  The agent has a question: ${d.question!.text}`));
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question("Your answer (empty to stop): ")).trim();
    rl.close();
    if (!answer) {
      printSummary(ctx.out, d);
      return EXIT.needsYou;
    }
    const { run } = await api.post<{ run: RunJson | null }>(`/api/v1/runs/${id}/answer`, { text: answer });
    if (!run) {
      ctx.out.write("Answer sent to the agent. It goes out when the agent's current turn in this session ends.");
      return EXIT.ok;
    }
    ctx.out.write("Answer sent to the agent");
    id = run.id;
  }
}

function openBrowser(url: string) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  execFile(cmd, [url], () => {});
}

export const COMMANDS: Record<string, (ctx: Context) => Promise<number>> = {
  async login(ctx) {
    const cfg = await readConfig(ctx.env);
    const url = (ctx.flags.url || cfg.url || "http://localhost:3000").replace(/\/+$/, "");
    const api = new Api(url, undefined, ctx.fetch);
    const d = await api.post<{ device_code: string; user_code: string; verification_uri: string; verification_uri_complete: string; interval: number; expires_in: number }>(
      "/api/cli/device",
      { client: `gustwork CLI on ${process.env.HOSTNAME || (await import("node:os")).hostname()}` },
      { auth: false },
    );
    if (ctx.out.json) ctx.out.write(JSON.stringify({ type: "device", user_code: d.user_code, verification_uri: d.verification_uri_complete }));
    else {
      ctx.out.write(`Your code: ${paint(ctx.out, "bold", d.user_code)}`);
      ctx.out.write(`Confirm it at ${d.verification_uri_complete}`);
    }
    if (!ctx.flags["no-browser"] && ctx.out.tty && !ctx.fetch) openBrowser(d.verification_uri_complete);
    const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const spin = spinner(ctx.out, "Waiting for you to authorize the CLI in the browser");
    const deadline = Date.now() + d.expires_in * 1000;
    try {
      while (Date.now() < deadline) {
        await sleep(d.interval * 1000);
        try {
          const t = await api.post<{ token: string; expires_at?: string; user: { name?: string; email?: string } }>("/api/cli/token", { device_code: d.device_code }, { auth: false });
          spin.stop();
          await writeConfig({ url, token: t.token, user: t.user }, ctx.env);
          if (ctx.out.json) ctx.out.write(JSON.stringify({ type: "login", user: t.user, url, expires_at: t.expires_at }));
          else ctx.out.write(`Signed in as ${t.user.email ?? t.user.name} on ${url}${t.expires_at ? `. This sign-in expires on ${t.expires_at.slice(0, 10)}.` : ""}`);
          return EXIT.ok;
        } catch (err) {
          if (!(err instanceof CliError) || err.code !== "authorization_pending") throw err;
        }
      }
      throw new CliError("The login code expired. Run gustwork login again.");
    } finally {
      spin.stop();
    }
  },

  async logout(ctx) {
    await clearToken(ctx.env);
    if (ctx.out.json) ctx.out.write(JSON.stringify({ type: "logout" }));
    else ctx.out.write(`Signed out on this machine. Revoke the token under Settings > Integrations if it may have leaked.`);
    return EXIT.ok;
  },

  async whoami(ctx) {
    const api = await client(ctx);
    const me = await api.get<{ name: string; email: string; role: string }>("/api/v1/me");
    ctx.out.write(ctx.out.json ? JSON.stringify(me) : `${me.name} <${me.email}>, ${me.role}, on ${api.url}`);
    return EXIT.ok;
  },

  async workspaces(ctx) {
    const api = await client(ctx);
    const rows = await api.get<{ name: string; repo: string }[]>("/api/v1/workspaces");
    if (ctx.out.json) rows.forEach((w) => ctx.out.write(JSON.stringify(w)));
    else if (!rows.length) ctx.out.write("No workspaces yet. Create one in Gustwork first.");
    else rows.forEach((w) => ctx.out.write(fit(`${w.name.padEnd(24)}  ${w.repo}`, ctx.out.width)));
    return EXIT.ok;
  },

  async start(ctx) {
    const request = ctx.args.join(" ").trim();
    if (!request) throw usage('Say what you want done: gustwork start "<request>".');
    const api = await client(ctx);
    const { run } = await api.post<{ run: RunJson }>("/api/v1/sessions", { workspace: await workspaceRef(ctx), request, mode: ctx.flags.research ? "research" : "plan", model: ctx.flags.model });
    started(ctx, run, "Started a session");
    return ctx.flags.watch ? watchRun(ctx, api, run.id, false) : EXIT.ok;
  },

  async handoff(ctx) {
    const file = ctx.args[0];
    if (!file) throw usage("Which plan? gustwork handoff plan.md (or - to read it from stdin).");
    let plan: string;
    try {
      plan = file === "-" ? await (ctx.readStdin ?? readStdin)() : await readFile(file, "utf8");
    } catch {
      throw new CliError(`Couldn't read ${file}.`);
    }
    const api = await client(ctx);
    const r = await api.post<{ run: RunJson | null; blocked?: string; url?: string; base?: string }>("/api/v1/handoffs", {
      workspace: await workspaceRef(ctx),
      plan,
      title: ctx.flags.title,
      stack: !!ctx.flags.stack,
      base: ctx.flags.base,
      model: ctx.flags.model,
    });
    // The workspace's approval rule wants reviews first: the plan waits in Gustwork.
    if (!r.run) {
      // --base isn't lost: it is kept with the plan and proposed when someone hands it off.
      const base = ctx.flags.base && r.base ? r.base : undefined;
      if (ctx.out.json) ctx.out.write(JSON.stringify({ type: "blocked", message: r.blocked, url: r.url, ...(base ? { base } : {}) }));
      else ctx.out.write(`${paint(ctx.out, "yellow", "Needs approval")}  Saved the plan for review, not handed off: ${r.blocked}${base ? `\nOnce approved, hand it off against ${base}: the hand-off dialog proposes it.` : ""}\n${r.url}`);
      return EXIT.needsYou;
    }
    const run = r.run;
    started(ctx, run, "Handed off");
    return ctx.flags.watch ? watchRun(ctx, api, run.id, false) : EXIT.ok;
  },

  async ls(ctx) {
    const api = await client(ctx);
    const rows = await api.get<RunJson[]>(`/api/v1/runs${ctx.flags.all ? "?all=1" : ""}`);
    if (ctx.out.json) rows.forEach((r) => ctx.out.write(JSON.stringify(r)));
    else if (!rows.length) ctx.out.write("Nothing in flight. Run gustwork start to begin.");
    else rows.forEach((r) => ctx.out.write(runLine(ctx.out, r)));
    return EXIT.ok;
  },

  async watch(ctx) {
    const api = await client(ctx);
    return watchRun(ctx, api, await resolveRun(api, ctx.args[0]), false);
  },

  async attach(ctx) {
    const api = await client(ctx);
    return watchRun(ctx, api, await resolveRun(api, ctx.args[0]), true);
  },

  async answer(ctx) {
    const text = ctx.args.slice(1).join(" ").trim();
    if (!text) throw usage('gustwork answer <run> "<text>"');
    const api = await client(ctx);
    const id = await resolveRun(api, ctx.args[0]);
    const { run } = await api.post<{ run: RunJson | null }>(`/api/v1/runs/${id}/answer`, { text });
    if (ctx.out.json) ctx.out.write(JSON.stringify({ type: "run", run }));
    else if (!run) ctx.out.write("Answer sent to the agent. It goes out when the agent's current turn in this session ends.");
    else ctx.out.write(`Answer sent to the agent. It continues in run ${run.id}\nFollow it with: gustwork watch ${run.id}`);
    return EXIT.ok;
  },

  async tests(ctx) {
    const [sub, file] = ctx.args;
    if (sub !== "upload") throw usage("gustwork tests upload <map.json|-> [--commit <sha>]");
    if (!file) throw usage("Which map? gustwork tests upload test-map.json (or - to read it from stdin).");
    let text: string;
    try {
      text = file === "-" ? await (ctx.readStdin ?? readStdin)() : await readFile(file, "utf8");
    } catch {
      throw new CliError(`Couldn't read ${file}.`);
    }
    let map: unknown;
    try {
      map = JSON.parse(text);
    } catch {
      throw new CliError(`${file === "-" ? "stdin" : file} is not JSON.`);
    }
    const commit = ctx.flags.commit || (await (ctx.head ?? headCommit)());
    if (!commit) throw usage("Which commit was the map built on? Pass --commit <sha>, or run this inside the clone.");
    const api = await client(ctx);
    const r = await api.post<{ workspace: { name: string }; commit: string; tests: number; files: number }>("/api/v1/test-maps", { workspace: await workspaceRef(ctx), commit, map });
    if (ctx.out.json) ctx.out.write(JSON.stringify({ type: "test_map", ...r }));
    else ctx.out.write(`Uploaded the coverage map for ${r.workspace.name} at ${r.commit.slice(0, 7)}: ${r.tests} tests over ${r.files} files`);
    return EXIT.ok;
  },

  async config(ctx) {
    const [sub, file] = ctx.args;
    const api = await client(ctx);
    if (sub === "export") {
      const q = ctx.flags.sections ? `?sections=${encodeURIComponent(ctx.flags.sections)}` : "";
      const r = await api.get<{ config: unknown; yaml: string; notes?: string[] }>(`/api/v1/admin/config${q}`);
      // A section left out of a plain export: on stderr, so the document on stdout stays valid.
      for (const n of r.notes ?? []) ctx.out.error(n);
      if (ctx.flags.output) {
        await writeFile(ctx.flags.output, r.yaml);
        ctx.out.write(ctx.out.json ? JSON.stringify({ type: "config_exported", file: ctx.flags.output }) : `Wrote the configuration to ${ctx.flags.output}`);
      } else ctx.out.write(ctx.out.json ? JSON.stringify(r.config) : r.yaml.trimEnd());
      return EXIT.ok;
    }
    if (sub !== "plan" && sub !== "apply") throw usage("gustwork config export [-o <file>], gustwork config plan <file>, or gustwork config apply <file> [--yes]");
    if (!file) throw usage(`Which configuration? gustwork config ${sub} gustwork.yaml (or - to read it from stdin).`);
    let config: string;
    try {
      config = file === "-" ? await (ctx.readStdin ?? readStdin)() : await readFile(file, "utf8");
    } catch {
      throw new CliError(`Couldn't read ${file}.`);
    }
    // Secrets never live in the file: each `secretRef: <name>` is read from GUSTWORK_CONFIG_SECRET_<NAME>.
    const secrets: Record<string, string> = {};
    for (const [, ref] of config.matchAll(/\bsecretRef:\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)/g)) {
      const value = ctx.env[secretEnvName(ref!)];
      if (value) secrets[ref!] = value;
    }
    type Plan = { changes: unknown[]; errors: string[] };
    const planned = await api.post<{ plan: Plan; text: string }>("/api/v1/admin/config/plan", { config, secrets });
    const blocked = planned.plan.errors.length > 0;
    if (sub === "plan" || blocked || !planned.plan.changes.length) {
      ctx.out.write(ctx.out.json ? JSON.stringify({ type: "config_plan", ...planned.plan }) : planned.text);
      return blocked ? EXIT.failed : EXIT.ok;
    }
    if (!ctx.out.json) ctx.out.write(planned.text);
    if (!ctx.flags.yes) {
      const ask = ctx.confirm ?? (process.stdin.isTTY && ctx.out.tty ? confirm : null);
      if (!ask) throw usage("Nothing was applied. Run it again with --yes to apply these changes without being asked.");
      if (!(await ask("Apply these changes? (y/N) "))) {
        ctx.out.write("Nothing was applied.");
        return EXIT.ok;
      }
    }
    const applied = await api.put<{ plan: Plan; summary: string }>("/api/v1/admin/config", { config, secrets });
    ctx.out.write(ctx.out.json ? JSON.stringify({ type: "config_applied", ...applied.plan }) : `Applied: ${applied.summary}.`);
    return EXIT.ok;
  },

  async cancel(ctx) {
    const api = await client(ctx);
    const id = await resolveRun(api, ctx.args[0]);
    const r = await api.post<{ cancelled: boolean; message: string }>(`/api/v1/runs/${id}/cancel`, {});
    ctx.out.write(ctx.out.json ? JSON.stringify(r) : r.message);
    return r.cancelled ? EXIT.ok : EXIT.failed;
  },
};

/** The environment variable a secret reference is read from: `anthropic-key` → `GUSTWORK_CONFIG_SECRET_ANTHROPIC_KEY` (as `secretEnvName` in @gustwork/core). */
export const secretEnvName = (ref: string) => `GUSTWORK_CONFIG_SECRET_${ref.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(question)).trim().toLowerCase();
  rl.close();
  return answer === "y" || answer === "yes";
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function main(argv: string[], deps: Partial<Omit<Context, "flags" | "args">> = {}): Promise<number> {
  // `gustwork blueprint check` needs no server and has its own options: @gustwork/blueprint-cli runs it.
  if (argv[0] === "blueprint") {
    const { main: blueprint } = await import("@gustwork/blueprint-cli");
    return blueprint(argv, { env: deps.env ?? process.env, out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });
  }
  let out = deps.out ?? makeOut({ json: argv.includes("--json") });
  try {
    const { command, args, flags } = parse(argv);
    out = deps.out ?? makeOut({ json: !!flags.json });
    if (flags.version) return out.write("gustwork 0.1.0"), EXIT.ok;
    if (flags.help || !command || command === "help") return out.write(HELP), command || flags.help ? EXIT.ok : EXIT.usage;
    const run = COMMANDS[command];
    if (!run) throw usage(`Unknown command "${command}".`);
    return await run({ env: process.env, ...deps, flags, args, out });
  } catch (err) {
    const e = err instanceof CliError ? err : new CliError(err instanceof Error ? err.message : String(err));
    if (out.json) out.write(JSON.stringify({ type: "error", error: e.code, message: e.message }));
    else out.error(paint({ color: out.color }, "red", e.message));
    return e.exitCode;
  }
}

export { configPath, type RunDetail };
