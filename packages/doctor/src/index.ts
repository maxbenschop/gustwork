import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import { request } from "node:https";
import { connect } from "node:net";
import { CREDENTIAL_WARN_DAYS, daysLeft, DEFAULT_SANDBOX_CPUS, EXPIRY_ENV, expiryDate, expiryPhrase, ipAllowListRefusal, openSandboxNetwork, type ProviderKind, SANDBOX_NETWORK, secretProblem, tooManySandboxCpus } from "@gustwork/core";
import { hostedSettingProblems, hostedTermsProblem, hostedWorkerProblems, rotationLeftovers, WRONG_SECRET_KEY, WrongSecretKeyError, type SecretsStatus, type SystemCheck, type SystemCheckStatus } from "@gustwork/db";

export type { SystemCheck, SystemCheckStatus };

/**
 * `gustwork doctor`: one check per thing an install depends on. Every check
 * returns a result instead of throwing, and every result that is not "ok"
 * carries the fix. Everything a check touches comes in through `DoctorContext`,
 * so the checks run the same from the CLI, in the worker and in tests. The
 * server installer (deploy/install.sh) checks the host itself before this can run.
 */
/**
 * How this install reaches its code host (GitHub, GitLab or Bitbucket with an access token, or
 * Azure DevOps), resolved by the caller the way the worker resolves it.
 */
export type GitHubAccess =
  | { kind: "app"; source: "env" | "database"; api: string; jwt: () => string }
  | { kind: "token"; api: string; token: string }
  /**
   * `expiresAt` (here and below): the credential's expiry date ("2027-03-01") as stored at connect
   * time or set in the environment (`*_EXPIRES_AT`); null or absent when unknown. GitLab's own
   * answer wins over it.
   */
  | { kind: "gitlab"; source: "env" | "database"; web: string; token: string; expiresAt?: string | null }
  /** Bitbucket Cloud ("bitbucket", `web` is https://bitbucket.org, `workspace` the one the token is for, when known) or Data Center ("bitbucket-dc"). */
  | { kind: "bitbucket"; source: "env" | "database"; web: string; token: string; workspace?: string; expiresAt?: string | null }
  | { kind: "bitbucket-dc"; source: "env" | "database"; web: string; token: string; expiresAt?: string | null }
  /** `check` signs in and counts the organization's repositories (`checkAzureDevOps`), throwing a sentence to show. */
  | { kind: "azure-devops"; source: "env" | "database"; web: string; organization: string; check: () => Promise<{ username: string; repositories: number }>; expiresAt?: string | null };

export interface DoctorContext {
  env: Record<string, string | undefined>;
  /** Runs one SQL statement and returns its rows. */
  query: <T = Record<string, unknown>>(sql: string) => Promise<T[]>;
  /** Migrations this code knows against the ones the database has (schemaStatus in @gustwork/db). */
  schema: () => Promise<{ applied: string[]; pending: string[]; unknown: string[] }>;
  /** The default code host. Null: no code host is connected. Throws when the settings are there but unusable (a key that won't parse). */
  github: () => Promise<GitHubAccess | null>;
  /**
   * The install's other code hosts (gustwork#212), each checked like the default one. A host whose
   * settings can't be used is an `error` to report. Absent: a single-host install.
   */
  otherCodeHosts?: () => Promise<({ kind: string; error: string } | GitHubAccess)[]>;
  /** Whether a webhook secret exists (GITHUB_WEBHOOK_SECRET, or the one stored with the App). */
  webhookSecret: () => Promise<boolean>;
  /**
   * Whether each connected code host has a webhook secret, the default first (gustwork#212).
   * Absent, or one entry: a single-host install, checked with `webhookSecret`.
   */
  webhookSecrets?: () => Promise<{ kind: string; ok: boolean }[]>;
  /** Where people and GitHub reach Gustwork: the address saved at setup, else GUSTWORK_URL. */
  publicUrl: () => Promise<string | null>;
  /**
   * Whether Gustwork answers for its address on this server itself, past DNS and the way in from outside
   * (gustwork#420). False or absent where that can't be asked: only the installer's Caddy can be.
   */
  answersHere?: (url: string) => Promise<boolean>;
  /** Runs a program (docker) and returns what it printed. */
  exec: (bin: string, args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  fetch: typeof fetch;
  /** Free and total bytes on the disk holding `path`. */
  disk: (path: string) => Promise<{ free: number; total: number }>;
  /** True when something accepts TCP connections on host:port. */
  reachable: (host: string, port: number) => Promise<boolean>;
  /** A stored secret of the organization (keys.ts in @gustwork/db). */
  decrypt: (payload: string, organizationId: string) => Promise<string>;
  /** Where stored secrets stand against the keys this process has (secretsStatus in @gustwork/db). */
  secrets?: () => Promise<SecretsStatus>;
  /** `env` is a worker's environment: its sandbox settings are checked too. */
  worker?: boolean;
}

type Outcome = Omit<SystemCheck, "id" | "title">;
interface Check {
  id: string;
  title: string;
  run: (ctx: DoctorContext) => Promise<Outcome>;
}

const ok = (detail: string): Outcome => ({ status: "ok", detail });
const warn = (detail: string, fix: string): Outcome => ({ status: "warn", detail, fix });
const fail = (detail: string, fix: string): Outcome => ({ status: "fail", detail, fix });
const skip = (detail: string, fix?: string): Outcome => ({ status: "skip", detail, fix });

const message = (err: unknown) => {
  const e = err as { message?: string; cause?: { message?: string; code?: string } };
  return [e?.message ?? String(err), e?.cause?.code ?? e?.cause?.message].filter(Boolean).join(": ").slice(0, 300);
};
const GB = 1024 ** 3;
const gb = (bytes: number) => `${(bytes / GB).toFixed(bytes < 10 * GB ? 1 : 0)} GB`;
const trim = (u: string) => u.replace(/\/+$/, "");
const TIMEOUT_MS = 10_000;
const get = (ctx: DoctorContext, url: string, headers: Record<string, string> = {}) => ctx.fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });

/** A worker reports itself every 30 seconds (sandbox_workers); two minutes of silence means it stopped. */
const WORKER_QUIET_SECONDS = 120;
/**
 * A row this old missed its last report, so its worker is not up: a crashed worker never deletes its
 * row (only a clean shutdown does), and a restarted one reports under a new ID.
 */
const WORKER_FRESH_SECONDS = 45;
const PROVIDER_LABEL: Record<string, string> = { docker: "Docker", kubernetes: "Kubernetes", firecracker: "Firecracker" };
const provider = (env: DoctorContext["env"]) => env.GUSTWORK_SANDBOX_PROVIDER || "docker";

type Env = DoctorContext["env"];
/**
 * True in a Pod: the kubelet sets KUBERNETES_SERVICE_HOST in every container. The fix lines then
 * name the Helm chart (docs/deploy-kubernetes.md) instead of a one-server Docker Compose install.
 * Not the sandbox provider: a Compose worker can run its sandboxes on a cluster it reaches by kubeconfig.
 */
const onKubernetes = (env: Env) => Boolean(env.KUBERNETES_SERVICE_HOST);
/** Where a secret setting goes, as the end of "Set X in ...". */
const settings = (env: Env) => (onKubernetes(env) ? "the chart's Secret (`existingSecret`), then restart the web and worker Pods (`kubectl rollout restart`)" : ".env");
/** The same place, to name it as where a setting is now. */
const settingsPlace = (env: Env) => (onKubernetes(env) ? "the chart's Secret" : ".env");
const workerFix = (env: Env) =>
  onKubernetes(env)
    ? "Look at the worker Pods (`kubectl get pods`) and read `kubectl logs` of one that is not Running or keeps restarting: its last lines say why."
    : "Start it (`docker compose up -d worker`) and read `docker compose logs worker` if it stops again: its last lines say why.";

/** True when DATABASE_URL signs in with the password every docker-compose.yml before 0.1.0 had built in. */
function defaultDatabasePassword(url: string | undefined): boolean {
  try {
    return new URL(url ?? "").password === "gustwork";
  } catch {
    return false;
  }
}

interface WorkerRow {
  /** `<hostname>:<pid>:<random>`: a new one each time a worker starts. */
  worker_id: string;
  provider: string | null;
  detail: string | null;
  concurrency: number;
  /** Seconds since its last report. */
  age: number;
}
/** Workers that reported in the last two minutes, live or not, newest first. */
const recentWorkers = (ctx: DoctorContext) =>
  ctx.query<WorkerRow>(
    `select worker_id, capabilities->>'provider' as provider, capabilities->>'isolationDetail' as detail, concurrency, extract(epoch from now() - seen_at)::float8 as age from sandbox_workers where seen_at > now() - interval '${WORKER_QUIET_SECONDS} seconds' order by seen_at desc`,
  );
const isLive = (w: WorkerRow) => Number(w.age) <= WORKER_FRESH_SECONDS;
/** Workers that made their last report on time. */
const liveWorkers = async (ctx: DoctorContext) => (await recentWorkers(ctx)).filter(isLive);
const hostOf = (workerId: string) => workerId.split(":")[0] || workerId;
const seconds = (age: number) => `${Math.round(Number(age))} second${Math.round(Number(age)) === 1 ? "" : "s"}`;

export const CHECKS: Check[] = [
  {
    id: "secret_key",
    title: "Secret key",
    async run({ env }) {
      const fix = `Set GUSTWORK_SECRET_KEY to the output of \`openssl rand -base64 32\`, in ${settings(env)}. Don't replace it once secrets are saved; rotate it instead (docs/security.md, "Rotating keys").`;
      if (!env.GUSTWORK_SECRET_KEY) return fail("GUSTWORK_SECRET_KEY is not set, so provider API keys can't be stored.", fix);
      if (Buffer.from(env.GUSTWORK_SECRET_KEY, "base64").length !== 32) return fail("GUSTWORK_SECRET_KEY is not 32 bytes of base64.", fix);
      for (const name of ["GUSTWORK_SECRET_KEY_NEXT", "GUSTWORK_SECRET_KEY_PREVIOUS"]) {
        const bad = (env[name] ?? "").split(/[\s,]+/).filter(Boolean).some((k) => Buffer.from(k, "base64").length !== 32);
        if (bad) return fail(`${name} is not 32 bytes of base64.`, "Set it to the exact key it stands for, or remove it. With a malformed key there, nothing can be encrypted or decrypted.");
      }
      return ok("Set; encrypts provider API keys and the GitHub App's key at rest.");
    },
  },
  {
    id: "stored_secrets",
    title: "Stored secrets",
    async run({ env, secrets }) {
      if (!secrets) return skip("Not checked from here.", "Run `gustwork doctor` where the worker runs.");
      let status: SecretsStatus;
      try {
        status = await secrets();
      } catch (err) {
        return fail(`The keys that protect stored secrets can't be used: ${message(err)}`, "Check GUSTWORK_KMS_URL and its credentials, and GUSTWORK_SECRET_KEY (docs/security.md, \"Secrets at rest\").");
      }
      const rotate = "Run `gustwork secrets rotate` (docs/security.md, \"Rotating keys\").";
      if (status.unreadable) return fail(`${status.unreadable} stored secret${status.unreadable === 1 ? "" : "s"} ${WRONG_SECRET_KEY.problem}.`, WRONG_SECRET_KEY.fix);
      if (status.missingMasterKeys.length) {
        if (status.missingMasterKeys.every((id) => id.startsWith("local:"))) {
          return fail(`Stored secrets ${WRONG_SECRET_KEY.problem}: another one wrapped their data keys (${status.missingMasterKeys.join(", ")}).`, WRONG_SECRET_KEY.fix);
        }
        return fail(
          `Data keys are wrapped by a master key this install no longer has (${status.missingMasterKeys.join(", ")}), so the secrets under them can't be decrypted.`,
          "Bring that key back: a replaced GUSTWORK_SECRET_KEY as GUSTWORK_SECRET_KEY_PREVIOUS, a replaced key management service as GUSTWORK_KMS_URL_PREVIOUS. Then run `gustwork secrets rotate`.",
        );
      }
      const missing = Object.keys(status.otherMasterKeys);
      if (missing.length || status.previousSecretKey) return warn(`A key rotation is not finished: ${rotationLeftovers(status).join("; ")}.`, rotate);
      if (env.GUSTWORK_SECRET_KEY_NEXT) {
        return warn("GUSTWORK_SECRET_KEY_NEXT is set: a key rotation was started.", "Once every process has restarted with it, make it GUSTWORK_SECRET_KEY, move the old key to GUSTWORK_SECRET_KEY_PREVIOUS, restart, and run `gustwork secrets rotate`.");
      }
      if (status.masterKey.external && status.secretKeyOnly) {
        return warn(`${status.secretKeyOnly} stored secret${status.secretKeyOnly === 1 ? " is" : "s are"} still readable with GUSTWORK_SECRET_KEY alone, without the key management service.`, rotate);
      }
      if (env.GUSTWORK_SECRET_KEY_PREVIOUS || env.GUSTWORK_KMS_URL_PREVIOUS) {
        return warn("Nothing depends on the previous key any more, but it is still in the environment.", "Remove GUSTWORK_SECRET_KEY_PREVIOUS (and GUSTWORK_KMS_URL_PREVIOUS) at the next restart.");
      }
      return ok(`${status.secrets} stored secret${status.secrets === 1 ? "" : "s"}, protected by ${status.masterKey.label}.${status.lastRotation ? ` Keys last rotated ${status.lastRotation.toISOString().slice(0, 10)}.` : ""}`);
    },
  },
  {
    id: "database",
    title: "Database",
    async run({ query, env }) {
      try {
        const [row] = await query<{ v: string }>("select current_setting('server_version') as v");
        const connected = `Connected to PostgreSQL ${row?.v.split(" ")[0] ?? ""}.`.replace(" .", ".");
        if (env.NODE_ENV === "production" && defaultDatabasePassword(env.DATABASE_URL)) {
          return warn(
            `${connected} Its password is "gustwork", the default of docker-compose.yml before 0.1.0, which also published Postgres on every network interface.`,
            "Use this release's docker-compose.yml, which publishes Postgres on 127.0.0.1 only, and change the password (docs/upgrading.md, \"The database password\").",
          );
        }
        return ok(connected);
      } catch (err) {
        return fail(`Can't query the database: ${message(err)}`, onKubernetes(env) ? "Check DATABASE_URL in the chart's Secret, and that Postgres is running and this Pod can reach it." : "Check DATABASE_URL and that Postgres is running (`docker compose ps postgres`).");
      }
    },
  },
  {
    id: "migrations",
    title: "Migrations",
    async run({ schema, env }) {
      const status = await schema();
      const total = status.applied.length + status.pending.length;
      if (status.pending.length) {
        return fail(
          `${status.pending.length} of ${total} migrations not applied (${status.pending.join(", ")}).`,
          onKubernetes(env)
            ? "Run `helm upgrade` to this version: it applies them before the new Pods start (docs/deploy-kubernetes.md). If its migrate Job failed, `kubectl logs` of the Job's Pod says why. See docs/upgrading.md."
            : "Run `gustwork upgrade` on a server install, `docker compose run --rm migrate` with Docker Compose, or `pnpm db:migrate` from a checkout. See docs/upgrading.md.",
        );
      }
      if (status.unknown.length) {
        return warn(
          `The database has migrations this version doesn't know (${status.unknown.join(", ")}): a newer release upgraded it.`,
          "Fine after a rollback. Otherwise upgrade Gustwork to the version that migrated the database (docs/upgrading.md, Rolling back).",
        );
      }
      return ok(`All ${total} applied.`);
    },
  },
  {
    id: "worker",
    title: "Worker",
    async run(ctx) {
      const recent = await recentWorkers(ctx);
      if (recent.length === 0) return fail("No worker has reported in the last two minutes, so queued runs don't start.", workerFix(ctx.env));
      const live = recent.filter(isLive);
      if (live.length === 0) {
        const newest = Math.min(...recent.map((w) => Number(w.age)));
        return fail(`No worker is up: the newest report is ${seconds(newest)} old and workers report every 30 seconds, so queued runs don't start.`, workerFix(ctx.env));
      }
      const runs = live.reduce((n, w) => n + w.concurrency, 0);
      const running = `${live.length} running, ${runs} run${runs === 1 ? "" : "s"} at a time`;
      // Several worker IDs from one host, some gone quiet: a worker there keeps crashing and restarting.
      const quiet = new Map<string, number>();
      for (const w of recent) if (!isLive(w)) quiet.set(hostOf(w.worker_id), (quiet.get(hostOf(w.worker_id)) ?? 0) + 1);
      const looping = [...quiet].filter(([host]) => recent.filter((w) => hostOf(w.worker_id) === host).length > 1);
      if (looping.length) {
        const [host, n] = looping[0]!;
        const ids = recent.filter((w) => hostOf(w.worker_id) === host).length;
        return warn(`${running}, but ${ids} worker IDs from ${host} reported in the last two minutes and ${n} went quiet: a worker there may be restarting in a loop.`, workerFix(ctx.env));
      }
      return ok(`${running}.`);
    },
  },
  {
    id: "sandboxes",
    title: "Sandbox access",
    async run(ctx) {
      const name = provider(ctx.env);
      const label = PROVIDER_LABEL[name] ?? name;
      if (name === "docker") {
        const r = await ctx.exec("docker", ["version", "--format", "{{.Server.Version}}"]);
        if (r.exitCode === 0 && r.stdout.trim()) return ok(`Docker ${r.stdout.trim()} is reachable.`);
        return fail(
          `The worker can't reach Docker: ${(r.stderr || r.stdout).trim().slice(0, 300) || "no answer"}`,
          "Sandboxes are containers the worker starts. Start Docker and make sure the worker has /var/run/docker.sock mounted.",
        );
      }
      // A worker only reports itself once its sandbox backend has started against the cluster or host.
      const up = (await liveWorkers(ctx)).find((w) => w.provider === name);
      if (up) return ok(`A worker is running ${label} sandboxes${up.detail ? `: ${up.detail}` : ""}.`);
      return fail(`No running worker has started ${label} sandboxes.`, `The worker exits when it can't reach ${label}; its log says why. See docs/sandbox-providers.md.`);
    },
  },
  {
    id: "sandbox_image",
    title: "Sandbox image",
    async run({ exec, env }) {
      const image = env.GUSTWORK_SANDBOX_IMAGE || "gustwork-sandbox:local";
      if (provider(env) !== "docker") return skip(`${image}: pulled by ${PROVIDER_LABEL[provider(env)] ?? provider(env)} when a sandbox starts.`);
      const r = await exec("docker", ["image", "inspect", "--format", "{{.Id}}", image]);
      if (r.exitCode === 0) return ok(`${image} is present.`);
      return fail(`${image} is not on this machine, so runs can't start.`, `Run \`docker pull ${image}\` (or \`pnpm sandbox:build\` in a checkout). GUSTWORK_SANDBOX_IMAGE names the image.`);
    },
  },
  {
    id: "sandbox_cpus",
    title: "Sandbox CPUs",
    async run({ exec, env }) {
      const setting = env.GUSTWORK_SANDBOX_CPUS;
      const asked = Number(setting || DEFAULT_SANDBOX_CPUS);
      if (!(asked > 0 && Number.isFinite(asked))) return fail(`GUSTWORK_SANDBOX_CPUS is "${setting}", so the worker refuses to start.`, "Set it to a positive number, or remove it.");
      if (provider(env) !== "docker") return skip(`${asked} per sandbox. Only Docker limits that to what its host has.`);
      const r = await exec("docker", ["info", "--format", "{{.NCPU}}"]);
      const host = r.exitCode === 0 ? Number(r.stdout) : 0;
      if (!(host > 0)) {
        return warn(
          `Docker doesn't say how many CPUs its host has, so the ${asked} per sandbox may be too many: ${(r.stderr || r.stdout).trim().slice(0, 300) || "no answer"}`,
          "Start Docker if it isn't running. Otherwise make sure GUSTWORK_SANDBOX_CPUS is no more than its host has.",
        );
      }
      if (setting && asked > host) {
        const { problem, fix } = tooManySandboxCpus(asked, host);
        return fail(problem, fix);
      }
      return ok(`Each sandbox can use ${Math.min(asked, host)} of the Docker host's ${host} CPU${host === 1 ? "" : "s"}.`);
    },
  },
  {
    id: "egress",
    title: "Egress proxy",
    async run({ env, exec, reachable }) {
      if (env.GUSTWORK_SANDBOX_EGRESS === "open") {
        return warn("GUSTWORK_SANDBOX_EGRESS=open: sandboxes can reach the whole internet.", onKubernetes(env) ? "Set `sandbox.egress: proxy` in the chart's values and run `helm upgrade`. See docs/security.md." : "Remove GUSTWORK_SANDBOX_EGRESS from .env and restart the worker. See docs/security.md.");
      }
      const port = Number(env.GUSTWORK_EGRESS_PORT || 3128);
      if (provider(env) === "docker") {
        const network = env.GUSTWORK_SANDBOX_NETWORK || SANDBOX_NETWORK;
        const net = await exec("docker", ["network", "inspect", "--format", "{{.Internal}}", network]);
        if (net.exitCode === 0 && net.stdout.trim() !== "true") {
          const { problem, fix } = openSandboxNetwork(network);
          return fail(problem, fix);
        }
      }
      if (!(await reachable("127.0.0.1", port))) {
        return fail(`Nothing is listening on port ${port} here: the proxy runs inside the worker, and this is not a running worker.`, `Run doctor where the worker runs (${onKubernetes(env) ? "`kubectl exec <worker pod> -c worker -- gustwork doctor`" : "`gustwork doctor`, or `docker compose exec worker gustwork doctor`"}). If the worker is down: ${workerFix(env)}`);
      }
      return ok(`Sandboxes reach git, models and allowed hosts only through the worker's proxy on port ${port}.`);
    },
  },
  {
    id: "hosted",
    title: "Hosted settings",
    async run({ env, worker }) {
      if (env.GUSTWORK_HOSTED !== "1") return skip("This is a self-hosted install (GUSTWORK_HOSTED is not set).");
      const refused = hostedSettingProblems(env);
      if (refused.length) {
        return fail(
          `Web and worker refuse to start: ${refused.join(" ")}`,
          "Remove the settings named above from the environment (GUSTWORK_ALLOW_ACT_AS, GUSTWORK_SANDBOX_EGRESS=open, and the GUSTWORK_SLACK_*, GUSTWORK_LINEAR_* and GUSTWORK_JIRA_* variables), set GUSTWORK_HOSTED_DOMAIN, and restart. See docs/hosted.md.",
        );
      }
      const sandboxes = worker ? hostedWorkerProblems(env) : [];
      if (sandboxes.length) {
        return fail(
          `The worker refuses to start: ${sandboxes.join(" ")}`,
          "Set GUSTWORK_SANDBOX_PROVIDER=firecracker with GUSTWORK_FIRECRACKER_JAILER, or GUSTWORK_SANDBOX_PROVIDER=kubernetes with GUSTWORK_K8S_RUNTIME_CLASS naming a gVisor or Kata RuntimeClass, and restart the worker. See docs/hosted.md section 3.",
        );
      }
      // Every warning at once, the security setting first: one must not hide another.
      const warnings: { detail: string; fix: string }[] = [];
      if (!env.GUSTWORK_TRUSTED_PROXIES) {
        warnings.push({ detail: "GUSTWORK_TRUSTED_PROXIES is not set, so sign-ups can't be limited per client address: they all count against one shared limit.", fix: "Set GUSTWORK_TRUSTED_PROXIES to the number of proxies in front of the web app. See docs/security.md." });
      }
      const terms = hostedTermsProblem(env);
      if (terms) {
        warnings.push({ detail: terms, fix: "Publish the terms of service and privacy policy, then set GUSTWORK_TERMS_URL, GUSTWORK_PRIVACY_URL and GUSTWORK_TERMS_VERSION and restart the web app. They are a launch gate; see docs/legal/README.md." });
      }
      if (warnings.length) {
        return warn(warnings.map((w) => w.detail).join(" "), warnings.map((w) => w.fix).join(" "));
      }
      return ok(`Hosted at *.${env.GUSTWORK_HOSTED_DOMAIN}, with no refused settings.`);
    },
  },
  {
    id: "github",
    title: "Code host",
    async run(ctx) {
      let gh: GitHubAccess | null;
      try {
        gh = await ctx.github();
      } catch (err) {
        return fail(`The GitHub settings can't be used: ${message(err)}`, `Check GITHUB_APP_ID and the private key in ${settingsPlace(ctx.env)}, or remove them and connect GitHub under Admin → Setup.`);
      }
      if (!gh) return fail("GitHub is not connected, so runs can't clone or open pull requests.", GITHUB_SETUP);
      const first = await hostCheck(ctx, gh);
      const others = (await ctx.otherCodeHosts?.().catch((err: unknown) => [{ kind: "another code host", error: message(err) }])) ?? [];
      if (!others.length) return first;
      // Every connection, each named: one host that works must not hide another that doesn't (gustwork#212).
      const outcomes = [{ name: HOST_NAMES[gh.kind] ?? gh.kind, outcome: first }];
      for (const other of others) {
        const name = HOST_NAMES[other.kind] ?? other.kind;
        outcomes.push({ name, outcome: "error" in other ? fail(`The settings can't be used: ${other.error}`, `Check ${name}'s settings in ${settingsPlace(ctx.env)}, or connect it again under Admin → Setup.`) : await hostCheck(ctx, other) });
      }
      return combined(outcomes);
    },
  },
  {
    id: "webhooks",
    title: "Public address and webhooks",
    async run(ctx) {
      const url = await ctx.publicUrl();
      // On Kubernetes the address and its certificate belong to the Ingress or Gateway, not to an installer.
      const k8s = onKubernetes(ctx.env);
      if (!url) {
        return skip("No public address is set.", k8s ? "Set `host` in the chart's values to the name people open Gustwork at, e.g. gustwork.example.com, and run `helm upgrade`." : "Set GUSTWORK_URL in .env to the address people open Gustwork at, e.g. https://gustwork.example.com.");
      }
      if (/^https?:\/\/(localhost|127\.|\[::1\])/.test(url)) {
        return skip(
          `${url} only works on this machine, so GitHub can't deliver webhooks to it.`,
          k8s ? "Set `host` in the chart's values to a domain name and turn on `ingress` or `httpRoute` (docs/deploy-kubernetes.md)." : "Run `gustwork install` again with a domain name to put Gustwork on HTTPS.",
        );
      }
      const fix = k8s
        ? `Check that DNS for ${safeHost(url)} points at the Ingress or Gateway, that this Pod can reach it (the request is made from the worker), and that its certificate is valid and trusted here: with cert-manager, \`kubectl describe certificate\`; from an internal authority, NODE_EXTRA_CA_CERTS.`
        : `Check that DNS for ${safeHost(url)} points at this server, that ports 80 and 443 are open to the internet, and \`gustwork compose logs caddy\` for certificate errors.`;
      let reached = `${url} is reachable with a valid certificate`;
      let notByName = "";
      try {
        const res = await get(ctx, `${trim(url)}/api/health`);
        if (!res.ok) return fail(`${url} answered ${res.status} for /api/health.`, fix);
      } catch (err) {
        if (!(await ctx.answersHere?.(url).catch(() => false))) return fail(`Can't reach ${url}: ${message(err)}`, fix);
        // The installer's --tls internal and --tls-cert: browsers have to trust that authority, Gustwork itself doesn't.
        if (ctx.env.GUSTWORK_TLS && UNTRUSTED.has((err as { cause?: { code?: string } }).cause?.code ?? "")) reached = `${url} is reachable, with a certificate from your own authority`;
        else {
          reached = `${url} answers when this server asks itself`;
          notByName = message(err);
        }
      }
      if (url.startsWith("http://")) return warn(`${url} is reachable, but without HTTPS.`, `Sign-in cookies and webhooks travel unencrypted. ${k8s ? "Terminate TLS at the Ingress (`ingress.tls`, with cert-manager or a certificate Secret of your own) or at the Gateway of `httpRoute`, and set `scheme: https` in the chart's values." : "Use a domain name so Gustwork can get a certificate: run `gustwork install` again."}`);
      const outcome = await deliveries(ctx, url, reached);
      if (!notByName || outcome.status !== "ok") return outcome;
      return warn(
        `${reached}, but can't be opened by its name from here: ${notByName}`,
        `If people can open it, nothing is wrong: a server behind NAT, or one whose name only other machines know, can't open its own address. If they can't, ${fix[0]!.toLowerCase()}${fix.slice(1)}`,
      );
    },
  },
  {
    id: "smtp",
    title: "Email (SMTP)",
    async run({ env, reachable }) {
      const raw = env.GUSTWORK_SMTP_URL;
      if (!raw) {
        return skip(
          "Not set in the server's environment. An owner can set up email on Admin → Security instead; without either, people sign in with SSO or a link from `gustwork auth link <email>`, and notifications stay in the inbox.",
          `Set up email on Admin → Security and send a test email from there, or set GUSTWORK_SMTP_URL, e.g. smtps://user:password@smtp.example.com:465, in ${settings(env)}.`,
        );
      }
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        return fail("GUSTWORK_SMTP_URL is not a URL.", "Use the form smtps://user:password@smtp.example.com:465.");
      }
      const port = Number(url.port || (url.protocol === "smtps:" ? 465 : 587));
      if (await reachable(url.hostname, port)) return ok(`${url.hostname}:${port} accepts connections.`);
      return fail(`Can't connect to ${url.hostname}:${port}.`, onKubernetes(env) ? "Check the host and port in GUSTWORK_SMTP_URL, and that the cluster's NetworkPolicies and firewall let the web and worker Pods reach it." : "Check the host and port in GUSTWORK_SMTP_URL, and that this server's provider allows outbound mail ports (many block 25).");
    },
  },
  {
    id: "models",
    title: "Model providers",
    async run(ctx) {
      type Row = { id: string; kind: ProviderKind; name: string; protocol: string; base_url: string; api_key_enc: string | null; organization_id: string };
      const rows = await ctx.query<Row>("select id, kind, name, protocol, base_url, api_key_enc, organization_id from providers where enabled order by name");
      if (rows.length === 0) return warn("No model provider yet, so sessions and runs can't start.", "Add one under Admin → Models.");
      const broken: { p: Row; problem: string; wrongKey?: boolean }[] = [];
      const reached: string[] = [];
      const unsure: string[] = [];
      const clouds: string[] = [];
      for (const p of rows) {
        try {
          const key = p.api_key_enc ? await ctx.decrypt(p.api_key_enc, p.organization_id) : "";
          const unusable = secretProblem(p.kind, key);
          if (unusable) {
            broken.push({ p, problem: `its ${unusable}` });
            continue;
          }
          // A cloud's secret signs a call or buys a token for it. Sent as an API key it would only leak (gustwork#408).
          if (p.kind !== "api") {
            clouds.push(p.name);
            continue;
          }
          const base = trim(p.base_url);
          const anthropic = p.protocol === "anthropic";
          // The same request Admin → Models makes when a provider is added.
          const url = anthropic ? (base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`) : `${base}/models`;
          const headers: Record<string, string> = anthropic ? { "anthropic-version": "2023-06-01", ...(key ? { "x-api-key": key } : {}) } : key ? { authorization: `Bearer ${key}` } : {};
          const res = await get(ctx, url, headers);
          if (res.status === 401 || res.status === 403) broken.push({ p, problem: `the API key was rejected (${res.status})` });
          else if (res.status >= 500) broken.push({ p, problem: `the server answered ${res.status}` });
          else if (res.status >= 300 && res.status < 400) broken.push({ p, problem: `it redirects to another address (${res.status})` });
          else if (res.ok) reached.push(p.name);
          else unsure.push(`${p.name} (${res.status})`);
        } catch (err) {
          const wrongKey = err instanceof WrongSecretKeyError;
          broken.push({ p, problem: wrongKey ? `its saved key ${WRONG_SECRET_KEY.problem}` : message(err), wrongKey });
        }
      }
      if (broken.length) {
        const fixes: string[] = [];
        if (broken.some((b) => !b.wrongKey)) fixes.push("Fix the base URL or API key under Admin → Models. If the key management service refused, check GUSTWORK_KMS_URL and its credentials.");
        if (broken.some((b) => b.wrongKey)) fixes.push(WRONG_SECRET_KEY.fix);
        const outcome = fail(broken.map((b) => `${b.p.name}: ${b.problem}`).join("; "), fixes.join(" "));
        return { ...outcome, failedProviders: broken.map((b) => ({ id: b.p.id, problem: b.problem })) };
      }
      const said: string[] = [];
      if (reached.length) said.push(`${reached.join(", ")}: reachable${reached.length === 1 ? "" : ", all"} with the saved key${reached.length === 1 ? "" : "s"}.`);
      if (unsure.length) said.push(`${unsure.join(", ")}: answers, but not with a list of models, so this can't tell whether the key works.`);
      if (clouds.length) said.push(`${clouds.join(", ")}: not checked, because this check doesn't sign in to a cloud.`);
      if (unsure.length || clouds.length) said.push('Use "Test connection" under Admin → Models.');
      return (reached.length || unsure.length ? ok : skip)(said.join(" "));
    },
  },
  {
    id: "disk",
    title: "Disk space",
    async run({ disk, env }) {
      const { free, total } = await disk(env.GUSTWORK_DISK_PATH || "/");
      const detail = `${gb(free)} free of ${gb(total)}.`;
      const fix = onKubernetes(env)
        ? "This is the worker Pod's own filesystem, normally its node's ephemeral storage, not the disks sandboxes run on. Free space on that node or give the worker's nodes a larger disk; a Pod the kubelet evicts for disk pressure says so in `kubectl describe pod`."
        : "See what takes the space with `docker system df`. `docker system prune` removes stopped containers, build cache and images without a name; don't add `-a`, which also removes the sandbox image while no agent is running. Or grow the disk: images, repo snapshots and each running sandbox need several GB (docs/install.md, Sizing).";
      if (free < 2 * GB) return fail(detail, fix);
      if (free < 10 * GB) return warn(detail, fix);
      return ok(detail);
    },
  },
];

const safeHost = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

/** Whether each code host's webhooks are let in at an address that answers. `reached` says how it does. */
async function deliveries(ctx: DoctorContext, url: string, reached: string): Promise<Outcome> {
  // Several code hosts (gustwork#212): each needs its own secret, and each delivers to its own route.
  const hosts = ctx.webhookSecrets ? await ctx.webhookSecrets().catch(() => null) : null;
  if (hosts && hosts.length > 1) {
    const missing = hosts.filter((h) => !h.ok);
    const names = (hs: { kind: string }[]) => hs.map((h) => WEBHOOK_HOST[webhookHost(h.kind)].name).join(" and ");
    if (missing.length) {
      return warn(`${reached}, but no webhook secret is set for ${names(missing)}, so ${names(missing)} events are refused.`, missing.map((h) => WEBHOOK_HOST[webhookHost(h.kind)].fix).join(" "));
    }
    return ok(`${reached}; ${hosts.map((h) => `${WEBHOOK_HOST[webhookHost(h.kind)].name} delivers to ${trim(url)}/api/webhooks/${webhookHost(h.kind)}`).join(", ")}.`);
  }
  const access = await ctx.github().catch(() => null);
  const kind = access?.kind;
  const gitlab = kind === "gitlab";
  const bitbucket = kind === "bitbucket" || kind === "bitbucket-dc";
  if (!(await ctx.webhookSecret())) {
    if (gitlab) return warn(`${reached}, but no webhook secret is set, so GitLab events are refused.`, "Connect GitLab under Admin → Setup (it adds the webhook to each workspace's project), or set GITLAB_WEBHOOK_SECRET to the secret token of your webhooks.");
    if (bitbucket) return warn(`${reached}, but no webhook secret is set, so Bitbucket events are refused.`, "Connect Bitbucket under Admin → Setup (it adds the webhook to each workspace's repository), or set BITBUCKET_WEBHOOK_SECRET to the secret of your webhooks.");
    if (kind === "azure-devops") return warn(`${reached}, but no webhook secret is set, so Azure DevOps service hooks are refused.`, "Connect Azure DevOps under Admin → Setup (it adds service hooks to each workspace's project), or set AZURE_DEVOPS_WEBHOOK_SECRET to the password of your service hooks.");
    // An App connected at setup works without a webhook: the web app asks GitHub for its events (apps/web/lib/github-poll.ts).
    const polls = access?.kind === "app" && access.source === "database" && !/^\s*(off|0)\s*$/i.test(ctx.env.GUSTWORK_GITHUB_POLL_MINUTES ?? "");
    if (polls) return ok(`${reached}. Gustwork asks GitHub for new events every few minutes, because the GitHub App has no webhook.`);
    return warn(`${reached}, but no webhook secret is set, so GitHub events are refused.`, "Connect GitHub under Admin → Setup (it sets up the webhook), or set GITHUB_WEBHOOK_SECRET to your App's webhook secret.");
  }
  if (gitlab) return ok(`${reached}; GitLab delivers webhooks to ${trim(url)}/api/webhooks/gitlab.`);
  if (bitbucket) return ok(`${reached}; Bitbucket delivers webhooks to ${trim(url)}/api/webhooks/bitbucket.`);
  if (kind === "azure-devops") return ok(`${reached}; Azure DevOps delivers service hooks to ${trim(url)}/api/webhooks/azure-devops.`);
  return ok(`${reached}; GitHub delivers webhooks to ${trim(url)}/api/webhooks/github.`);
}

/** Runs every check. A check that throws becomes a failed check; one slow check never blocks the others. */
export async function runDoctor(ctx: DoctorContext, checks: Check[] = CHECKS): Promise<SystemCheck[]> {
  return Promise.all(
    checks.map(async (c) => {
      const outcome = await c.run(ctx).catch((err): Outcome => fail(`The check itself failed: ${message(err)}`, "If the Database check is failing, fix that first. Otherwise run `gustwork doctor` again; if it keeps failing, report it."));
      return { id: c.id, title: c.title, ...outcome };
    }),
  );
}

/** Worst status first: what `gustwork doctor` exits with and what the page headline says. */
export function summarize(checks: SystemCheck[]): { status: "ok" | "warn" | "fail"; failed: number; warnings: number } {
  const failed = checks.filter((c) => c.status === "fail").length;
  const warnings = checks.filter((c) => c.status === "warn").length;
  return { status: failed ? "fail" : warnings ? "warn" : "ok", failed, warnings };
}

const MARK: Record<SystemCheckStatus, string> = { ok: "ok  ", warn: "WARN", fail: "FAIL", skip: "skip" };

/** Plain-text report for the terminal. */
export function formatReport(checks: SystemCheck[]): string {
  const width = Math.max(...checks.map((c) => c.title.length));
  const lines = checks.flatMap((c) => [
    `${MARK[c.status]}  ${c.title.padEnd(width)}  ${c.detail}`,
    ...(c.fix && c.status !== "ok" ? [`      ${" ".repeat(width)}  Fix: ${c.fix}`] : []),
  ]);
  const s = summarize(checks);
  const tail = s.status === "ok" ? "Everything Gustwork needs is working." : [s.failed && `${s.failed} failed`, s.warnings && `${s.warnings} warning${s.warnings === 1 ? "" : "s"}`].filter(Boolean).join(", ") + ".";
  return `${lines.join("\n")}\n\n${tail}`;
}

/**
 * A working connection, with a warning when its credential runs out within CREDENTIAL_WARN_DAYS.
 * `expiresAt` is a date or timestamp; an unreadable one is ignored rather than failing the check.
 */
function withExpiry(detail: string, what: string, expiresAt: string | null | undefined, fix: string): Outcome {
  let on: string | null = null;
  try {
    on = expiryDate(expiresAt);
  } catch {
    on = null;
  }
  if (!on) return ok(detail);
  const days = daysLeft(on);
  if (days < CREDENTIAL_WARN_DAYS) return warn(`${detail.replace(/\.$/, "")}, but the ${what} ${expiryPhrase(days)} (${on}).`, fix);
  return ok(`${detail} The ${what} expires on ${on}.`);
}

/** Azure DevOps: the credential must still sign in, and reach some repository of the organization. */
const GITHUB_SETUP = "An owner connects GitHub under Admin → Setup; Gustwork creates the App and stores its key.";
const HOST_NAMES: Record<string, string> = { app: "GitHub", token: "GitHub", gitlab: "GitLab", bitbucket: "Bitbucket", "bitbucket-dc": "Bitbucket", "azure-devops": "Azure DevOps" };
const RANK: Record<SystemCheckStatus, number> = { fail: 3, warn: 2, skip: 1, ok: 0 };

/** One code host's check, by its kind. */
function hostCheck(ctx: DoctorContext, gh: GitHubAccess): Promise<Outcome> {
  if (gh.kind === "gitlab") return gitlabCheck(ctx, gh);
  if (gh.kind === "bitbucket" || gh.kind === "bitbucket-dc") return bitbucketCheck(ctx, gh);
  if (gh.kind === "azure-devops") return azureDevOpsCheck(gh, ctx.env);
  return githubCheck(ctx, gh);
}

/** Several hosts' checks as one line: the worst status, and each host's detail and fix after its name. */
function combined(outcomes: { name: string; outcome: Outcome }[]): Outcome {
  const status = outcomes.reduce<SystemCheckStatus>((w, o) => (RANK[o.outcome.status] > RANK[w] ? o.outcome.status : w), "ok");
  const detail = outcomes.map((o) => `${o.name}: ${o.outcome.detail}`).join(" ");
  const fixes = outcomes.filter((o) => o.outcome.status !== "ok" && o.outcome.fix).map((o) => `${o.name}: ${o.outcome.fix}`);
  return fixes.length ? { status, detail, fix: fixes.join(" ") } : { status, detail };
}

async function githubCheck(ctx: DoctorContext, gh: Extract<GitHubAccess, { kind: "app" | "token" }>): Promise<Outcome> {
  const headers = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
  const api = trim(gh.api);
  if (gh.kind === "token") {
    const res = await get(ctx, `${api}/user`, { ...headers, authorization: `Bearer ${gh.token}` }).catch(() => undefined);
    if (!res?.ok) return fail(`GitHub rejected GITHUB_TOKEN (${res?.status ?? "no answer"}).`, GITHUB_SETUP);
    return warn("Connected with a personal token: long-lived, and it reaches every repository you can.", `${GITHUB_SETUP} Then remove GITHUB_TOKEN from ${settingsPlace(ctx.env)}.`);
  }
  try {
    const auth = { ...headers, authorization: `Bearer ${gh.jwt()}` };
    const app = await get(ctx, `${api}/app`, auth);
    if (!app.ok) return fail(`GitHub rejected the App's credentials (${app.status}).`, "Check that the App still exists and its private key wasn't revoked, and that this server's clock is right. To start over, an owner disconnects and reconnects GitHub under Admin → Setup.");
    const { slug, html_url } = (await app.json()) as { slug?: string; html_url?: string };
    const res = await get(ctx, `${api}/app/installations?per_page=100`, auth);
    const accounts = res.ok ? ((await res.json()) as { id: number }[]) : [];
    const installs = accounts.length;
    if (installs === 0) return warn(`The App ${slug ?? ""} works but is not installed anywhere.`.replace("  ", " "), `Install it on the repositories Gustwork may work on: ${html_url ?? "its page on GitHub"}/installations/new`);
    const installed = `${slug ?? "The App"} is installed on ${installs} account${installs === 1 ? "" : "s"}`;
    const refused = (await Promise.all(accounts.slice(0, PROBED_INSTALLATIONS).map((a) => keptOut(ctx, api, auth, a.id)))).filter((r) => r !== undefined);
    if (refused.length) return fail(`${installed}, but GitHub turns this server away from ${installs === 1 ? "it" : refused.length === 1 ? "one of them" : `${refused.length} of them`}.`, refused.join(" "));
    return ok(`${installed}.`);
  } catch (err) {
    return fail(`Can't reach GitHub as the App: ${message(err)}`, "Check that this server can reach GitHub.");
  }
}

/** Installations asked about an IP allow list: the worker runs the checks every hour, and a hosted App can have thousands. */
const PROBED_INSTALLATIONS = 10;

/**
 * What to do when an account's IP allow list keeps this server out (gustwork#388). GitHub holds an installation's
 * tokens to the list, not the App's own calls, so it takes one, which may read names only. Undefined when the account
 * lets this server in, and when GitHub gave any other answer: this check has nothing to say about those.
 */
async function keptOut(ctx: DoctorContext, api: string, app: Record<string, string>, installation: number): Promise<string | undefined> {
  try {
    const minted = await ctx.fetch(`${api}/app/installations/${installation}/access_tokens`, {
      method: "POST",
      headers: { ...app, "content-type": "application/json" },
      body: JSON.stringify({ permissions: { metadata: "read" } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "manual",
    });
    if (!minted.ok) return ipAllowListRefusal(await minted.text());
    const { token } = (await minted.json()) as { token?: string };
    if (!token) return undefined;
    const res = await get(ctx, `${api}/installation/repositories?per_page=1`, { ...app, authorization: `Bearer ${token}` });
    return res.ok ? undefined : ipAllowListRefusal(await res.text());
  } catch {
    return undefined;
  }
}

async function azureDevOpsCheck(az: Extract<GitHubAccess, { kind: "azure-devops" }>, env: Env): Promise<Outcome> {
  const where = `${trim(az.web)}/${az.organization}`;
  const replace = az.source === "env" ? `Check the AZURE_DEVOPS_* variables in ${settingsPlace(env)} (docs/code-hosts.md).` : "An owner reconnects Azure DevOps under Admin → Setup with a working credential.";
  try {
    const { username, repositories } = await az.check();
    if (repositories === 0) return warn(`Connected to Azure DevOps at ${where} as ${username}, but it can't read any repository.`, "Add Gustwork's identity to the projects agents may work on, as a Contributor (and a Project Administrator, for service hooks).");
    const renew = az.source === "env" ? `Create a new secret or token, set it and ${EXPIRY_ENV["azure-devops"]} in ${settingsPlace(env)}.` : "Create a new secret or token, then an owner reconnects Azure DevOps under Admin → Setup.";
    return withExpiry(`Connected to Azure DevOps at ${where} as ${username}; it can read ${repositories} repositor${repositories === 1 ? "y" : "ies"}.`, "credential", az.expiresAt, renew);
  } catch (err) {
    return fail(`Can't sign in to Azure DevOps at ${where}: ${message(err)}`, replace);
  }
}

/** GitLab: the token must still work, and should not be about to expire (GitLab's tokens always expire). */
async function gitlabCheck(ctx: DoctorContext, gl: Extract<GitHubAccess, { kind: "gitlab" }>): Promise<Outcome> {
  const api = `${trim(gl.web)}/api/v4`;
  const headers = { accept: "application/json", authorization: `Bearer ${gl.token}` };
  const replace = gl.source === "env" ? "Create a new access token on GitLab and set GITLAB_TOKEN to it." : "Create a new access token on GitLab, then an owner reconnects GitLab under Admin → Setup.";
  try {
    const res = await get(ctx, `${api}/user`, headers);
    if (!res.ok) return fail(`GitLab at ${gl.web} rejected the access token (${res.status}).`, replace);
    const { username } = (await res.json()) as { username?: string };
    const self = await get(ctx, `${api}/personal_access_tokens/self`, headers).catch(() => undefined);
    const { expires_at, scopes } = self?.ok ? ((await self.json()) as { expires_at?: string | null; scopes?: string[] }) : {};
    if (scopes && !scopes.includes("api")) return fail(`The GitLab access token has no api scope (it has ${scopes.join(", ") || "none"}), so Gustwork can't open merge requests.`, replace);
    return withExpiry(`Connected to GitLab at ${gl.web} as ${username ?? "the token's user"}.`, "access token", expires_at || gl.expiresAt, replace);
  } catch (err) {
    return fail(`Can't reach GitLab at ${gl.web}: ${message(err)}`, "Check that this server can reach GitLab, and the address under Admin → Setup (or GITLAB_URL).");
  }
}

/**
 * Bitbucket: the token must still work. Cloud answers who it is at /2.0/user, or 403 when it knows
 * the token but the token may not ask that; Data Center names the token's account in X-AUSERNAME.
 * Neither says when a token expires, so the date comes from the owner at connect time (or
 * BITBUCKET_TOKEN_EXPIRES_AT).
 */
async function bitbucketCheck(ctx: DoctorContext, bb: Extract<GitHubAccess, { kind: "bitbucket" | "bitbucket-dc" }>): Promise<Outcome> {
  const headers = { accept: "application/json", authorization: `Bearer ${bb.token}` };
  const replace = bb.source === "env" ? "Create a new access token on Bitbucket and set BITBUCKET_TOKEN to it." : "Create a new access token on Bitbucket, then an owner reconnects Bitbucket under Admin → Setup.";
  const name = bb.kind === "bitbucket" ? "Bitbucket Cloud" : `Bitbucket at ${bb.web}`;
  const renew = bb.source === "env" ? `Create a new access token on Bitbucket, and set BITBUCKET_TOKEN and ${EXPIRY_ENV.bitbucket} to it and its expiry date.` : replace;
  try {
    if (bb.kind === "bitbucket") {
      const user = await get(ctx, "https://api.bitbucket.org/2.0/user", headers);
      if (!user.ok && user.status !== 403) return fail(`${name} rejected the access token (${user.status}).`, replace);
      const who = user.ok ? ((await user.json()) as { nickname?: string; display_name?: string }) : null;
      if (bb.workspace) {
        const repos = await get(ctx, `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(bb.workspace)}?pagelen=1`, headers);
        if (!repos.ok) return fail(`${name} doesn't show the repositories of the workspace ${bb.workspace} to this access token (${repos.status}).`, bb.source === "env" ? "Check that BITBUCKET_WORKSPACE names the workspace BITBUCKET_TOKEN is for." : `Check that the workspace still exists and the token is for it. ${replace}`);
      }
      return withExpiry(`Connected to ${name}${who ? ` as ${who.nickname || who.display_name}` : ""}.`, "access token", bb.expiresAt, renew);
    }
    const res = await get(ctx, `${trim(bb.web)}/rest/api/latest/application-properties`, headers);
    if (!res.ok) return fail(`${name} rejected the access token (${res.status}).`, replace);
    const user = res.headers.get("x-ausername");
    const { version } = (await res.json()) as { version?: string };
    if (!user) return fail(`${name} answered, but not as the access token: it may have expired or been revoked.`, replace);
    return withExpiry(`Connected to ${name} (Data Center ${version ?? "of an unknown version"}) as ${user}.`, "access token", bb.expiresAt, renew);
  } catch (err) {
    return fail(`Can't reach ${name}: ${message(err)}`, `Check that this server can reach Bitbucket${bb.kind === "bitbucket-dc" ? ", and the address under Admin → Setup (or BITBUCKET_URL)" : ""}.`);
  }
}

/** Each code host's webhook route, name and how to give it a secret. */
const WEBHOOK_HOST = {
  github: { name: "GitHub", fix: "Connect GitHub under Admin → Setup (it sets up the webhook), or set GITHUB_WEBHOOK_SECRET to your App's webhook secret." },
  gitlab: { name: "GitLab", fix: "Connect GitLab under Admin → Setup (it adds the webhook to each workspace's project), or set GITLAB_WEBHOOK_SECRET to the secret token of your webhooks." },
  bitbucket: { name: "Bitbucket", fix: "Connect Bitbucket under Admin → Setup (it adds the webhook to each workspace's repository), or set BITBUCKET_WEBHOOK_SECRET to the secret of your webhooks." },
  "azure-devops": { name: "Azure DevOps", fix: "Connect Azure DevOps under Admin → Setup (it adds service hooks to each workspace's project), or set AZURE_DEVOPS_WEBHOOK_SECRET to the password of your service hooks." },
} as const;
/** The webhook route a host's kind (or a GitHub connection's "app" or "token") delivers to. */
const webhookHost = (kind: string): keyof typeof WEBHOOK_HOST => (kind === "gitlab" ? "gitlab" : kind === "bitbucket" || kind === "bitbucket-dc" ? "bitbucket" : kind === "azure-devops" ? "azure-devops" : "github");

/** How Node says that it doesn't know a certificate's authority. */
const UNTRUSTED = new Set(["SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]);

/**
 * Asks the Caddy of a one-server install (deploy/compose.server.yml) for Gustwork at `url`. With
 * `ownAuthority` only the answer counts: nothing here knows who signed the certificate, and nothing is sent.
 */
export function askCaddy(url: string, ownAuthority: boolean, at = { host: "caddy", port: 443 }): Promise<boolean> {
  const { hostname } = new URL(url);
  return new Promise((resolve) => {
    const req = request({ ...at, path: "/api/health", servername: hostname, headers: { host: hostname }, rejectUnauthorized: !ownAuthority, timeout: 5000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.once("timeout", () => req.destroy()).once("error", () => resolve(false)).once("close", () => resolve(false));
    req.end();
  });
}

/** The parts of the context that are the same everywhere: Docker on this machine, the network, the local disk. */
export function systemContext(base: Pick<DoctorContext, "query" | "schema" | "github" | "otherCodeHosts" | "webhookSecret" | "webhookSecrets" | "publicUrl" | "decrypt" | "secrets">, env: Record<string, string | undefined> = process.env): DoctorContext {
  return {
    ...base,
    env,
    fetch,
    // GUSTWORK_DOMAIN is the installer's: the address it gave Caddy.
    answersHere: async (url) => url.startsWith("https://") && safeHost(url) === env.GUSTWORK_DOMAIN && !onKubernetes(env) && (await askCaddy(url, Boolean(env.GUSTWORK_TLS))),
    exec: (bin, args) =>
      new Promise((resolve) => {
        execFile(bin, args, { timeout: TIMEOUT_MS, encoding: "utf8" }, (err, stdout, stderr) => resolve({ exitCode: err ? 1 : 0, stdout, stderr: stderr || (err ? err.message : "") }));
      }),
    disk: async (path) => {
      const s = await statfs(path);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    },
    reachable: (host, port) =>
      new Promise((resolve) => {
        const socket = connect({ host, port, timeout: 5000 });
        const done = (v: boolean) => (socket.destroy(), resolve(v));
        socket.once("connect", () => done(true)).once("timeout", () => done(false)).once("error", () => done(false));
      }),
  };
}
