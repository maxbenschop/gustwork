import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { allRunIds, closeDb } from "./db";
import { env, githubUrls, paths, ports, POSTGRES_PASSWORD } from "./env";

/**
 * The install under test. In "compose" mode the suite makes a fresh one the way docs/releases.md
 * tells a customer to: a directory with docker-compose.yml and a .env, then `docker compose up -d`.
 * The only additions are in docker-compose.override.yml: host ports, a route to the Slack mock on
 * the host, and (when not testing a published version) images built from this checkout.
 */

const INSTALL = join(paths.stack, "install");
const PROJECT = "gustwork-e2e";
/** Tags the suite builds, or expects to exist with GUSTWORK_E2E_IMAGES=local. */
export const LOCAL_IMAGES = { web: "gustwork-web:e2e", worker: "gustwork-worker:e2e", sandbox: "gustwork-sandbox:e2e" } as const;

const published = () => env.images !== "build" && env.images !== "local";

function docker(args: string[], opts: { cwd?: string; quiet?: boolean; timeoutMs?: number } = {}): string {
  const r = spawnSync("docker", args, { cwd: opts.cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: opts.timeoutMs });
  if (r.status !== 0 && !opts.quiet) throw new Error(`docker ${args.slice(0, 4).join(" ")} failed (${r.status ?? r.signal}):\n${(r.stderr || r.stdout || "").slice(-3000)}`);
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}

const compose = (args: string[], opts: { quiet?: boolean; timeoutMs?: number } = {}) => docker(["compose", "-p", PROJECT, ...args], { cwd: INSTALL, ...opts });

/** One line of a .env file. Multi-line values (a private key) become one line with \n, as .env.example asks. */
const line = (key: string, value: string | undefined) => (value === undefined || value === "" ? [] : [`${key}=${value.replace(/\r?\n/g, "\\n")}`]);

export function installEnv(source: Record<string, string | undefined> = process.env): string {
  const github = githubUrls(source);
  return [
    ...(published() ? line("GUSTWORK_VERSION", env.images) : []),
    // An internal registry for a published version. The published docker-compose.yml reads both.
    ...(published() ? line("GUSTWORK_REGISTRY", env.registry) : []),
    ...line("GUSTWORK_POSTGRES_IMAGE", source.GUSTWORK_POSTGRES_IMAGE?.trim()),
    ...line("POSTGRES_PORT", String(ports.postgres)),
    // The published file has no default password. This database is removed with the install and
    // answers on 127.0.0.1 only; env.databaseUrl uses the same one. Not "gustwork", which
    // `gustwork doctor` warns about.
    ...line("POSTGRES_PASSWORD", POSTGRES_PASSWORD),
    ...line("GUSTWORK_SECRET_KEY", randomBytes(32).toString("base64")),
    ...line("GUSTWORK_URL", env.baseUrl),
    // Gustwork's own GitHub access: its App, installed on the fixture repository (or a token, locally).
    ...line("GITHUB_APP_ID", source.GITHUB_APP_ID),
    ...line("GITHUB_APP_PRIVATE_KEY", source.GITHUB_APP_PRIVATE_KEY),
    ...line("GITHUB_TOKEN", source.GITHUB_APP_ID ? undefined : source.GITHUB_TOKEN),
    // A GitHub Enterprise Server: the same one the suite itself talks to (githubUrls in env.ts).
    ...line("GITHUB_API_URL", github.fromSettings.api ? github.api : undefined),
    ...line("GITHUB_URL", github.fromSettings.web ? github.web : undefined),
    ...line("GITHUB_WEBHOOK_SECRET", env.webhookSecret),
    ...line("GUSTWORK_SLACK_BOT_TOKEN", env.slack.botToken),
    ...line("GUSTWORK_SLACK_SIGNING_SECRET", env.slack.signingSecret),
    ...line("GUSTWORK_SLACK_API_URL", env.slack.apiUrl),
    ...line("GUSTWORK_ATTACH_URL", `ws://localhost:${ports.attach}`),
    ...line("GUSTWORK_TRACKER_MODEL", env.model.name),
    // Only when it is set: a new install has no setting, and the default must fit the machine by itself (gustwork#369).
    ...line("GUSTWORK_SANDBOX_CPUS", source.GUSTWORK_SANDBOX_CPUS),
    // Several scenarios run at once on one machine, and a runaway agent must not run up a bill.
    ...line("GUSTWORK_SANDBOX_MEMORY", source.GUSTWORK_SANDBOX_MEMORY ?? "4g"),
    ...line("GUSTWORK_RUN_BUDGET_USD", source.GUSTWORK_RUN_BUDGET_USD ?? "2"),
    // Background jobs that would start runs of their own during the suite.
    ...line("GUSTWORK_READINESS_CRON", "off"),
    ...line("GUSTWORK_TEST_MAP_CRON", "off"),
    "",
  ].join("\n");
}

export function composeOverride(): string {
  const image = (name: keyof typeof LOCAL_IMAGES) => (published() ? [] : [`    image: ${LOCAL_IMAGES[name]}`]);
  const host = ['    extra_hosts: ["host.docker.internal:host-gateway"]'];
  return [
    "# Written by the end-to-end suite (e2e/src/stack.ts). Everything else is the published docker-compose.yml.",
    "services:",
    ...(published() ? [] : ["  migrate:", ...image("worker"), "  sandbox-image:", ...image("sandbox")]),
    "  web:",
    ...image("web"),
    `    ports: !override ["${ports.web}:3000"]`,
    ...host,
    "  worker:",
    ...image("worker"),
    `    ports: !override ["${ports.attach}:3200", "${ports.ssh}:2222"]`,
    ...host,
    ...(published() ? [] : ["    environment:", `      GUSTWORK_SANDBOX_IMAGE: ${LOCAL_IMAGES.sandbox}`]),
    "",
  ].join("\n");
}

function buildImages() {
  const builds: [string, string[]][] = [
    [LOCAL_IMAGES.web, ["-f", "apps/web/Dockerfile", "."]],
    [LOCAL_IMAGES.worker, ["-f", "apps/worker/Dockerfile", "."]],
    [LOCAL_IMAGES.sandbox, ["docker/sandbox"]],
  ];
  for (const [tag, args] of builds) {
    console.log(`[e2e] building ${tag}`);
    execFileSync("docker", ["build", "-q", "-t", tag, ...args], { cwd: paths.root, stdio: ["ignore", "ignore", "inherit"] });
  }
}

async function until(what: string, minutes: number, check: () => Promise<boolean> | boolean) {
  const deadline = Date.now() + minutes * 60_000;
  for (;;) {
    if (await Promise.resolve(check()).catch(() => false)) return;
    if (Date.now() > deadline) throw new Error(`Timed out after ${minutes} min waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** Installs and starts Gustwork, and returns once the web app answers and the worker has started. */
export async function up() {
  if (env.stack === "external") {
    await until(`${env.baseUrl} to answer`, 2, async () => (await fetch(`${env.baseUrl}/setup`, { redirect: "manual" })).status < 500);
    return;
  }
  compose(["down", "-v", "--remove-orphans"], { quiet: true });
  mkdirSync(INSTALL, { recursive: true });
  copyFileSync(join(paths.root, "docker-compose.yml"), join(INSTALL, "docker-compose.yml"));
  if (published() && env.registry && !readFileSync(join(INSTALL, "docker-compose.yml"), "utf8").includes("GUSTWORK_REGISTRY")) {
    throw new Error("GUSTWORK_E2E_REGISTRY is set, but this checkout's docker-compose.yml has no GUSTWORK_REGISTRY: its images would still come from ghcr.io.");
  }
  writeFileSync(join(INSTALL, ".env"), installEnv(), { mode: 0o600 });
  writeFileSync(join(INSTALL, "docker-compose.override.yml"), composeOverride());
  if (env.images === "build") buildImages();
  console.log(`[e2e] starting Gustwork (${published() ? `published images, ${env.images}` : "images built from this checkout"})`);
  compose(["up", "-d", ...(published() ? ["--pull", "always"] : [])], { timeoutMs: 20 * 60_000 });
  await until("the web app to answer", 5, async () => (await fetch(`${env.baseUrl}/setup`, { redirect: "manual" })).status < 500);
  await until("the worker to start", 5, () => /gustwork worker/.test(logs("worker")));
}

/**
 * Removes the install: containers, the database volume, and the sandboxes its runs left behind.
 * Only this install's: sandboxes are plain containers on the host's Docker, and another Gustwork
 * on the same machine (a developer's own) has sandboxes with the same labels.
 */
export async function down() {
  if (env.stack === "external" || env.keep) return;
  const runs = await allRunIds().catch(() => [] as string[]);
  await closeDb();
  compose(["down", "-v", "--remove-orphans"], { quiet: true });
  const left = runs.flatMap((id) => docker(["ps", "-aq", "--filter", `label=gustwork.run=${id}`], { quiet: true }).trim().split(/\s+/).filter(Boolean));
  if (left.length) docker(["rm", "-f", ...left], { quiet: true });
}

/** A service's log so far. In external mode, the file GUSTWORK_E2E_WEB_LOG or GUSTWORK_E2E_WORKER_LOG names. */
export function logs(service: "web" | "worker"): string {
  if (env.stack === "external") {
    const file = service === "web" ? env.webLog : env.workerLog;
    return file && existsSync(file) ? readFileSync(file, "utf8") : "";
  }
  return compose(["logs", "--no-color", "--no-log-prefix", service], { quiet: true });
}

/** The newest first-run setup code the web server logged (docs/sign-in.md). */
export function setupCode(log = logs("web")): string | undefined {
  return [...log.matchAll(/enter setup code (\d{4}-\d{4})/g)].at(-1)?.[1];
}

/**
 * The newest link Gustwork "emailed" to an address. Without SMTP it prints each email to the web
 * server's log, which is how an installer hands out the first links.
 */
export function emailedLink(to: string, log = logs("web")): string | undefined {
  const marker = `Email to ${to} `;
  const at = log.lastIndexOf(marker);
  if (at < 0) return undefined;
  const next = log.indexOf("[gustwork] Email to ", at + marker.length);
  return /https?:\/\/[^\s<>")]+/.exec(log.slice(at, next < 0 ? undefined : next))?.[0];
}

/** Sandbox containers running right now (of one run, when given), for the scenarios that expect one to be gone. */
export function sandboxContainers(runId?: string): string[] {
  return docker(["ps", "-q", "--filter", runId ? `label=gustwork.run=${runId}` : "label=gustwork=sandbox"], { quiet: true }).trim().split(/\s+/).filter(Boolean);
}
