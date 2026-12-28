import { deriveHostKey, SshGateway, TerminalGateway } from "@gustwork/attach";
import { assertSchemaCurrent, connectionRoleProblem, hostedSettingProblems, hostedWorkerProblems, isHosted, secretKey, systemRoleProblem, type Db, type SandboxEndpoints } from "@gustwork/db";
import { EgressProxy, GIT_HOST, GO_HOST, GoGateway, MCP_HOST, normalizeAllowlist, resolvePublic, type GitGateway, type McpGateway } from "@gustwork/egress";
import type { ModelGateway } from "@gustwork/gateway";
import { LiveSandboxes } from "./attach";
import { startSandboxBackend } from "./sandbox-backend";

type Env = Record<string, string | undefined>;

/**
 * Why the worker can't start, as one line per problem (no stack trace): the entry point prints each as
 * `[worker] <line>` and exits 1. A worker in a test throws it like any error.
 */
export class StartupError extends Error {
  constructor(readonly lines: string[]) {
    super(lines.join("\n"));
    this.name = "StartupError";
  }
}

/** A setting, or its default; throws when there is neither. */
export function setting(env: Env, key: string, fallback?: string): string {
  const v = env[key] ?? fallback;
  if (v === undefined) throw new Error(`${key} is not set`);
  return v;
}

/** A non-negative number from the environment; unset or 0 means no limit. */
export function optionalNumber(env: Env, key: string): number | undefined {
  const v = env[key]?.trim();
  if (!v) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be a non-negative number`);
  return n === 0 ? undefined : n;
}

/**
 * A hosted worker refuses settings a shared service must not have (docs/hosted.md section 3). It also
 * needs sandboxes with a kernel or runtime of their own: never Docker, Firecracker only with the jailer.
 * Checked before the worker touches the database, the queue or a sandbox provider.
 */
export function hostedRefusals(): string[] {
  return [...hostedSettingProblems(), ...hostedWorkerProblems()].map((problem) => `GUSTWORK_HOSTED=1 refuses to start: ${problem}`);
}

/**
 * Refuses to start against a database that is behind this code (docs/upgrading.md), or on hosted,
 * with database credentials row-level security doesn't apply to (docs/hosted.md).
 */
export async function checkDatabase(db: Db, system: () => Db, env: Env = process.env): Promise<void> {
  try {
    await assertSchemaCurrent(db);
    const problem = isHosted() ? await connectionRoleProblem(db) : null;
    if (problem) throw new Error(problem);
    // Hosted: DATABASE_URL is gustwork_app, so the system handle needs credentials of its own.
    if (isHosted() && !env.GUSTWORK_SYSTEM_DATABASE_URL) throw new Error("GUSTWORK_HOSTED=1 needs GUSTWORK_SYSTEM_DATABASE_URL: the worker's jobs over every organization use it. See docs/hosted.md.");
    // The system handle must see every organization, or audit purges and sandbox clean-up quietly do nothing.
    const systemProblem = await systemRoleProblem(system());
    if (systemProblem) throw new Error(systemProblem);
  } catch (e) {
    throw new StartupError([e instanceof Error ? e.message : String(e)]);
  }
}

/**
 * Sandboxes have no internet by default (docs/security.md): whatever runs them
 * (GUSTWORK_SANDBOX_PROVIDER: Docker, Kubernetes or Firecracker) leaves this
 * worker's egress proxy as their only way out, and the proxy lets each run reach
 * the model gateway and its environment's allowed hosts. GUSTWORK_SANDBOX_EGRESS=open
 * gives them the internet instead; they still reach git only through the proxy.
 */
export function egressMode(env: Env): "proxy" | "open" {
  const mode = setting(env, "GUSTWORK_SANDBOX_EGRESS", "proxy");
  if (mode !== "proxy" && mode !== "open") throw new StartupError(['GUSTWORK_SANDBOX_EGRESS must be "proxy" or "open"']);
  return mode;
}

/**
 * Hosts every run may reach on top of its own: GUSTWORK_EGRESS_ALLOW, comma-separated. Not used on
 * hosted (docs/hosted.md section 3): each organization's allowed hosts are its own.
 */
export function globalAllowlist(env: Env, hosted: boolean, warn: (line: string) => void = console.warn): string[] {
  if (!hosted) return normalizeAllowlist(env.GUSTWORK_EGRESS_ALLOW ?? "");
  if (env.GUSTWORK_EGRESS_ALLOW?.trim()) warn("[egress] GUSTWORK_EGRESS_ALLOW is set but not used on hosted: each organization's environments list their own allowed hosts");
  return [];
}

export interface EgressDeps {
  env: Env;
  git: Pick<GitGateway, "handler">;
  mcp: Pick<McpGateway, "handler">;
  gateway: Pick<ModelGateway, "handler">;
  defaultImage: string;
  open: boolean;
  hosted: boolean;
  /** Starts the sandbox provider GUSTWORK_SANDBOX_PROVIDER names; a test passes a fake. */
  startBackend?: typeof startSandboxBackend;
  log?: (line: string) => void;
}

export type Egress = Awaited<ReturnType<typeof startEgress>>;

/**
 * The egress proxy, with the git, MCP, Go module and model gateways on it, and the sandbox provider behind it.
 * A worker that can't start its sandboxes stops with one line that says why (a missing image, Docker
 * not running, a setting it refuses), not a stack trace.
 */
export async function startEgress({ env, git, mcp, gateway, defaultImage, open, hosted, startBackend = startSandboxBackend, log = console.log }: EgressDeps) {
  const port = Number(setting(env, "GUSTWORK_EGRESS_PORT", "3128"));
  /*
   * Hosted: an allowed host is a tenant's choice, so the proxy resolves it, refuses private,
   * link-local and metadata addresses, and connects to the address it checked (docs/hosted.md
   * section 3). The one private address a sandbox may name is this worker's own proxy port,
   * for clients that send model gateway calls through HTTP(S)_PROXY and ignore NO_PROXY.
   */
  let own: { host: string; port: number } | undefined;
  const resolve = async (host: string, to: number) => (own && host === own.host && to === own.port ? host : (await resolvePublic(host))[0]!.address);
  const proxy = new EgressProxy({ local: { [GIT_HOST]: git.handler, [MCP_HOST]: mcp.handler, [GO_HOST]: new GoGateway().handler }, direct: gateway.handler, ...(hosted ? { resolve } : {}) });
  try {
    await proxy.listen(port);
    const backend = await startBackend(env, { image: defaultImage, proxyPort: port, open, log }).catch(async (err) => {
      await proxy.close();
      throw err;
    });
    own = { host: backend.proxyHost.toLowerCase(), port };
    log(`[egress] ${backend.name} sandboxes reach the proxy, git and model gateways at ${backend.proxyHost}:${port}`);
    if (open) console.warn("[egress] GUSTWORK_SANDBOX_EGRESS=open: sandboxes can reach the whole internet");
    return { proxy, backend, port, host: backend.proxyHost, close: async () => (await backend.close(), await proxy.close()) };
  } catch (e) {
    throw new StartupError([`can't start sandboxes: ${e instanceof Error ? e.message : String(e)}`]);
  }
}

export interface AttachDeps {
  db: Db;
  system: () => Db;
  env: Env;
  log?: (line: string) => void;
}

/*
 * People reach sandboxes through this worker (docs/security.md, "Attaching to a
 * sandbox"): a WebSocket gateway for the browser terminal and an SSH gateway for
 * `ssh` and editors. Both only accept short-lived credentials the web app issued
 * after its permission check. GUSTWORK_ATTACH_URL is the terminal gateway's address
 * as browsers see it; put TLS in front of it (wss://) outside local development.
 * GUSTWORK_SSH_PORT=0 turns the SSH gateway off.
 */
export async function startAttach({ db, system, env, log = console.log }: AttachDeps) {
  const port = Number(setting(env, "GUSTWORK_ATTACH_PORT", "3200"));
  const terminal = setting(env, "GUSTWORK_ATTACH_URL", `ws://localhost:${port}`);
  const sshPort = Number(setting(env, "GUSTWORK_SSH_PORT", "2222"));
  const endpoints: SandboxEndpoints = { terminal };
  const live = new LiveSandboxes(db, { system: system(), endpoints, lingerMs: Number(setting(env, "GUSTWORK_SANDBOX_LINGER_MINUTES", "15")) * 60_000 });
  const terminals = new TerminalGateway({ authorize: live.authorize });
  await terminals.listen(port);
  let ssh: SshGateway | undefined;
  if (sshPort > 0) {
    const hostKey = deriveHostKey(secretKey());
    ssh = new SshGateway({ hostKey: hostKey.privateKey, authorize: live.authorize });
    await ssh.listen(sshPort);
    // GUSTWORK_SSH_HOST: the gateway's address as people's machines see it, "host" or "host:port".
    const [host, publicPort] = setting(env, "GUSTWORK_SSH_HOST", new URL(terminal).hostname).split(":");
    // GUSTWORK_SSH_PORT_OFFSET: added to the public port. The Helm chart sets it to the Pod's index, since each worker has its own SSH port.
    const offset = Number(env.GUSTWORK_SSH_PORT_OFFSET) || 0;
    endpoints.ssh = { host: host!, port: Number(publicPort ?? sshPort) + offset, fingerprint: hostKey.fingerprint };
  }
  await live.start();
  log(`[attach] terminal gateway on :${port} (${terminal})${endpoints.ssh ? `, ssh on :${sshPort} (${endpoints.ssh.host}:${endpoints.ssh.port}, ${endpoints.ssh.fingerprint})` : ", ssh off"}`);
  return { live, close: async () => (await live.stop(), await terminals.close(), await ssh?.close()) };
}
