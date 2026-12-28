import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { WHOLE_OUTPUT_BYTES, type Sandbox, type SandboxBackend, type SandboxCapabilities, type SandboxInfo, type SandboxProcess, type SandboxProvider, type SpawnOptions } from "@gustwork/core";
import { dockerEndpoint, execWithPty, type DockerEndpoint } from "./engine-api";
import { run, stream } from "./exec";
import { defaultCpus, refusedCpus } from "./cpus";

/**
 * Runs each sandbox as a Docker container on the worker's host.
 * Fine for a single machine. For scale, implement SandboxProvider on top of
 * Kubernetes, Firecracker, E2B, Modal or Daytona; the engine does not care.
 *
 * Security: pass an internal network (see ensureInternalNetwork) plus proxy
 * variables, as the worker does (per command, with withEnv from @gustwork/core,
 * so idle pooled sandboxes hold none). Without `network`, sandboxes get
 * Docker's "bridge" network and can reach the whole internet.
 */
export interface DockerSandboxOptions {
  image: string;
  network?: string;
  /** More networks to connect each sandbox to after it starts (e.g. the internal one that reaches the git gateway). */
  networks?: string[];
  /** Set on the container, so every `exec` sees them (for example HTTP(S)_PROXY). */
  env?: Record<string, string>;
  cpus?: number;
  memory?: string; // e.g. "8g"
  docker?: string; // path to the docker binary
  /** Added to every sandbox as `gustwork.<key>` labels, e.g. the run id so orphans can be found later. */
  labels?: Record<string, string>;
}

/**
 * Every process Gustwork starts in a sandbox carries this variable, and so does everything
 * it starts in turn. Stopping the `docker exec` client does not stop the process inside
 * the container, so to stop one we signal every process that carries its marker.
 */
export const EXEC_MARKER = "GUSTWORK_EXEC_ID";
const MARKER = EXEC_MARKER;
/** `sh -c KILL_BY_MARKER sh <marker> <signal>`: signals every process in the sandbox started under that marker. */
export const KILL_BY_MARKER = `for p in /proc/[0-9]*; do if { tr '\\0' '\\n' < "$p/environ"; } 2>/dev/null | grep -qxE "(${MARKER}|GUSTWORK_EXEC_ID)=$1"; then kill -"$2" "\${p#/proc/}" 2>/dev/null; fi; done; true`;

class DockerSandbox implements Sandbox {
  private endpoint?: Promise<DockerEndpoint>;
  constructor(readonly id: string, private bin: string) {}

  /** Signals every process started under `marker`: TERM first, KILL shortly after. */
  private async stop(marker: string) {
    await run(this.bin, ["exec", this.id, "sh", "-c", KILL_BY_MARKER, "sh", marker, "TERM"]);
    await new Promise((r) => setTimeout(r, 2000));
    await run(this.bin, ["exec", this.id, "sh", "-c", KILL_BY_MARKER, "sh", marker, "KILL"]);
  }

  async exec(
    cmd: string,
    opts: { cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number; onStdout?: (chunk: string) => void; signal?: AbortSignal; maxOutput?: number } = {},
  ) {
    const marker = randomUUID();
    // Stopping the docker client leaves the command running in the container, so a timeout stops it by its marker too.
    const stoppable = Boolean(opts.signal || opts.timeoutMs);
    const args = ["exec", "-i"];
    if (opts.cwd) args.push("-w", opts.cwd);
    for (const [k, v] of Object.entries({ ...opts.env, ...(stoppable ? { [MARKER]: marker } : {}) })) args.push("-e", `${k}=${v}`);
    args.push(this.id, "sh", "-lc", cmd);
    if (!opts.onStdout && !stoppable) return run(this.bin, args, { stdin: opts.stdin, maxOutput: opts.maxOutput });
    if (opts.signal?.aborted) return { exitCode: 130, stdout: "", stderr: "aborted" };
    const onAbort = () => void this.stop(marker);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer = opts.timeoutMs ? setTimeout(() => ((timedOut = true), void this.stop(marker)), opts.timeoutMs) : undefined;
    try {
      // The client is killed a little later, in case the container itself has stopped answering.
      const r = await stream(this.bin, args, opts.onStdout, { stdin: opts.stdin, maxOutput: opts.maxOutput, timeoutMs: opts.timeoutMs ? opts.timeoutMs + 10_000 : undefined });
      return timedOut ? { ...r, exitCode: r.exitCode || 124, stderr: r.stderr || `timed out after ${opts.timeoutMs} ms` } : r;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  async spawn(cmd: string[], opts: SpawnOptions = {}): Promise<SandboxProcess> {
    const marker = randomUUID();
    const env = { ...opts.env, [MARKER]: marker };
    const kill = () => void this.stop(marker);
    if (opts.pty) {
      this.endpoint ??= dockerEndpoint(this.bin);
      const pty = await execWithPty(await this.endpoint, this.id, cmd, { env: { TERM: opts.pty.term ?? "xterm-256color", ...env }, cwd: opts.cwd, cols: opts.pty.cols, rows: opts.pty.rows });
      pty.stream.on("error", () => {});
      return {
        write: (data) => void (pty.stream.writable && pty.stream.write(data)),
        end: () => pty.stream.end(),
        resize: (cols, rows) => void pty.resize(cols, rows),
        onData: (fn) => void pty.stream.on("data", fn),
        onStderr: () => {},
        onExit: (fn) => void pty.stream.once("close", () => void pty.exitCode().then(fn)),
        pause: () => void pty.stream.pause(),
        resume: () => void pty.stream.resume(),
        kill: () => {
          kill();
          pty.stream.destroy();
        },
      };
    }
    const args = ["exec", "-i"];
    if (opts.cwd) args.push("-w", opts.cwd);
    for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
    const child = spawn(this.bin, [...args, this.id, ...cmd], { stdio: ["pipe", "pipe", "pipe"] });
    // Before anyone has asked for `onExit`: a client that doesn't start says so at once, and then closes.
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    return {
      write: (data) => void (child.stdin.writable && child.stdin.write(data)),
      end: () => child.stdin.end(),
      resize: () => {},
      onData: (fn) => void child.stdout.on("data", fn),
      onStderr: (fn) => void child.stderr.on("data", fn),
      onExit: (fn) => void child.once("close", (code) => fn(code ?? 1)),
      pause: () => void (child.stdout.pause(), child.stderr.pause()),
      resume: () => void (child.stdout.resume(), child.stderr.resume()),
      kill: () => {
        kill();
        child.kill();
      },
    };
  }

  async readFile(path: string) {
    const r = await run(this.bin, ["exec", this.id, "cat", path], { maxOutput: WHOLE_OUTPUT_BYTES });
    if (r.exitCode !== 0) throw new Error(`readFile ${path}: ${r.stderr}`);
    if (r.truncated) throw new Error(`readFile ${path}: over ${WHOLE_OUTPUT_BYTES / 1024 ** 2} MB, too large to read`);
    return r.stdout;
  }

  async writeFile(path: string, content: string) {
    const r = await run(this.bin, ["exec", "-i", this.id, "sh", "-c", 'mkdir -p "$1" && cat > "$2"', "sh", dirname(path), path], {
      stdin: content,
    });
    if (r.exitCode !== 0) throw new Error(`writeFile ${path}: ${r.stderr}`);
  }

  async destroy() {
    await run(this.bin, ["rm", "-f", this.id]);
  }

  /** Labels can't change on a running container, but names can: listSandboxes reads the run from it. */
  async adopt(runId: string) {
    const r = await run(this.bin, ["rename", this.id, `${RUN_NAME_PREFIX}${runId}-${this.id.slice(0, 12)}`]);
    if (r.exitCode !== 0) throw new Error(`docker rename failed: ${r.stderr}`);
  }
}

/** Snapshots are tagged `gustwork-snapshot:<name>`. Any other tag on one is a name a person gave it. */
const SNAPSHOT_REPOSITORY = "gustwork-snapshot";

/** What `docker image inspect` says about an image, as far as it is used here. */
interface ImageDetails {
  Id: string;
  RepoTags?: string[] | null;
  Comment?: string;
  Config?: { Labels?: Record<string, string> | null } | null;
}

const RUN_NAME_PREFIX = "gustwork-run-";
const RUN_NAME = /^gustwork-run-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-/i;

export class DockerSandboxProvider implements SandboxProvider {
  constructor(private opts: DockerSandboxOptions) {}

  async create(input: { image?: string; labels?: Record<string, string> } = {}): Promise<Sandbox> {
    const bin = this.opts.docker ?? "docker";
    // --init: a real init reaps the processes left behind when an agent or a shell is stopped.
    const args = ["run", "-d", "--rm", "--init", "--label", "gustwork=sandbox", "--network", this.opts.network ?? "bridge"];
    for (const [k, v] of Object.entries({ ...this.opts.labels, ...input.labels })) args.push("--label", `gustwork.${k}=${v}`);
    for (const [k, v] of Object.entries(this.opts.env ?? {})) args.push("-e", `${k}=${v}`);
    if (this.opts.cpus) args.push("--cpus", String(this.opts.cpus));
    if (this.opts.memory) args.push("--memory", this.opts.memory);
    args.push("--security-opt", "no-new-privileges", input.image ?? this.opts.image, "sleep", "infinity");
    const r = await run(bin, args);
    if (r.exitCode !== 0) throw new Error(refusedCpus(r.stderr, this.opts.cpus) ?? `docker run failed: ${r.stderr}`);
    const sandbox = new DockerSandbox(r.stdout.trim(), bin);
    for (const network of this.opts.networks ?? []) {
      const c = await run(bin, ["network", "connect", network, sandbox.id]);
      if (c.exitCode !== 0) {
        await sandbox.destroy();
        throw new Error(`docker network connect ${network} failed: ${c.stderr}`);
      }
    }
    return sandbox;
  }

  capabilities(): SandboxCapabilities {
    return {
      provider: "docker",
      isolation: "container",
      isolationDetail: "Containers on the worker's own host, sharing its kernel",
      snapshots: true,
      terminal: true,
      capacity: "The worker host's CPU and memory",
    };
  }

  /**
   * Commits the sandbox's filesystem to an image tagged `gustwork-snapshot:<name>`
   * and returns its ID. Pass the ID, not the tag, as `image`: the tag moves to
   * the next snapshot, the ID never does.
   */
  async snapshot(sandbox: Sandbox, name: string): Promise<string> {
    const bin = this.opts.docker ?? "docker";
    const tag = name.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[.-]+/, "").slice(0, 120) || "snapshot";
    const r = await run(bin, ["commit", "--change", 'CMD ["sleep", "infinity"]', "--change", `LABEL gustwork.snapshot=${tag}`, sandbox.id, `${SNAPSHOT_REPOSITORY}:${tag}`]);
    if (r.exitCode !== 0) throw new Error(`docker commit failed: ${r.stderr}`);
    return r.stdout.trim();
  }

  async removeSnapshot(image: string): Promise<boolean> {
    const bin = this.opts.docker ?? "docker";
    const [held] = await this.inspectImages([image]);
    if (!held) return true;
    const { ours, theirs } = tagsOf(held);
    if (theirs.length) {
      // A person gave it a name, so it is theirs now. Removing it by its ID would take that name along with ours.
      for (const tag of ours) await run(bin, ["image", "rm", tag]);
      return true;
    }
    const r = await run(bin, ["image", "rm", image]);
    return r.exitCode === 0 || /no such image/i.test(r.stderr);
  }

  /** Those of `ids` that (still) exist. */
  private async inspectImages(ids: string[]): Promise<ImageDetails[]> {
    if (!ids.length) return [];
    const r = await run(this.opts.docker ?? "docker", ["image", "inspect", "--format", "{{json .}}", ...ids]);
    // It fails when one of them is gone, after it has printed the others.
    if (r.exitCode !== 0 && !/no such image/i.test(r.stderr)) throw new Error(`docker image inspect failed: ${r.stderr}`);
    return r.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as ImageDetails);
  }

  /**
   * Snapshots are passed around as image IDs and tagged `gustwork-snapshot:<name>`. An ID (with or
   * without `sha256:`, in full or shortened) or that repository is never an image a person names.
   */
  isSnapshot(image: string): boolean {
    const ref = image.trim().toLowerCase();
    if (/^sha256:/.test(ref) || /^[0-9a-f]{12,64}$/.test(ref)) return true;
    return /^((index\.)?docker\.io\/)?(library\/)?gustwork-snapshot([:@]|$)/.test(ref);
  }

  /**
   * This install's snapshots on the Docker host, by their label: one whose tag has moved on to the next
   * snapshot has nothing else left to know it by. The label is also on what a person made from a snapshot, and
   * that is theirs: an image with a name of their own, one committed from a run's sandbox (those are in a pool),
   * or one built with a Dockerfile (Docker notes that in its comment).
   */
  async listSnapshots(): Promise<{ image: string; name: string }[]> {
    const r = await run(this.opts.docker ?? "docker", ["image", "ls", "--quiet", "--no-trunc", "--filter", "label=gustwork.snapshot"]);
    if (r.exitCode !== 0) throw new Error(`docker image ls failed: ${r.stderr}`);
    const images = await this.inspectImages(r.stdout.split("\n").filter(Boolean));
    return images.flatMap((i) => {
      const labels = i.Config?.Labels ?? {};
      // Another install on this host has its own labels (its network). A snapshot from before they were added has none.
      const mine = Object.entries(this.opts.labels ?? {}).every(([k, v]) => (labels[`gustwork.${k}`] ?? v) === v);
      const derived = Boolean(i.Comment) || "gustwork.pool" in labels || tagsOf(i).theirs.length > 0;
      return mine && !derived ? [{ image: i.Id, name: labels["gustwork.snapshot"]! }] : [];
    });
  }
}

/** An image's tags: the ones Gustwork gave it, and the ones a person did. */
function tagsOf(image: ImageDetails) {
  const tags = (image.RepoTags ?? []).filter((t) => t !== "<none>:<none>");
  const ours = tags.filter((t) => t.startsWith(`${SNAPSHOT_REPOSITORY}:`));
  return { ours, theirs: tags.filter((t) => !ours.includes(t)) };
}

/**
 * Every Gustwork sandbox on this Docker host, with the run it belongs to: from its
 * `gustwork.run` label (a cold start) or its name (a pooled sandbox a run adopted).
 * `idleSince` is set on pooled sandboxes no run has adopted.
 *
 * With `network`, only the sandboxes on that Docker network: an install's own. A Docker host can
 * run a second install (the end-to-end suites next to a developer's, staging next to production),
 * and what one install's worker doesn't know as a running run, its reaper removes.
 */
export async function listSandboxes(docker = "docker", network?: string): Promise<SandboxInfo[]> {
  const mine = network ? ["--filter", `network=${network}`] : [];
  const r = await run(docker, ["ps", "-a", "--no-trunc", "--filter", "label=gustwork=sandbox", ...mine, "--format", '{{.ID}}|{{.Label "gustwork.run"}}|{{.Names}}|{{.Label "gustwork.pooled"}}|{{.Label "gustwork.worker"}}']);
  if (r.exitCode !== 0) throw new Error(`docker ps failed: ${r.stderr}`);
  return r.stdout
    .split("\n")
    .map((l) => l.trim().split("|"))
    .filter(([id]) => id)
    .map(([id, label, name, pooled, worker]) => {
      const runId = label || RUN_NAME.exec(name ?? "")?.[1] || undefined;
      const idleSince = !runId && pooled && Number.isFinite(Number(pooled)) ? Number(pooled) : undefined;
      return { id: id!, runId, idleSince, worker: worker || undefined };
    });
}

export async function removeSandbox(id: string, docker = "docker"): Promise<void> {
  await run(docker, ["rm", "-f", id]);
}

export interface DockerBackendOptions {
  /** The default sandbox image; also runs the egress relay when the worker is not in a container. */
  image: string;
  /** Where the worker's egress proxy listens. */
  proxyPort: number;
  /** GUSTWORK_SANDBOX_EGRESS=open: sandboxes get the bridge network too, and reach the whole internet. */
  open?: boolean;
  /** The internal network sandboxes join (default "gustwork-sandbox"). */
  network?: string;
  /** The worker's own container name, when it runs in one and its hostname is not its container ID. */
  workerContainer?: string;
  /** CPUs per sandbox (default 4, or all the host has when that is less). */
  cpus?: number;
  memory?: string;
  docker?: string;
}

/**
 * Docker, ready for a worker: the internal network sandboxes join, the worker's
 * proxy made reachable on it, and a provider that starts sandboxes there.
 */
export async function startDockerBackend(opts: DockerBackendOptions): Promise<SandboxBackend> {
  const network = opts.network ?? SANDBOX_NETWORK;
  const bin = opts.docker;
  await ensureInternalNetwork(network, bin);
  const exposed = await exposeProxy({ port: opts.proxyPort, network, relayImage: opts.image, container: opts.workerContainer, bin });
  // The label tells this install's snapshots from another one's on the same Docker host, as the network does for sandboxes.
  const limits = { image: opts.image, cpus: opts.cpus ?? (await defaultCpus(bin)), memory: opts.memory, docker: bin, labels: { network } };
  return {
    provider: opts.open ? new DockerSandboxProvider({ ...limits, network: "bridge", networks: [network] }) : new DockerSandboxProvider({ ...limits, network }),
    proxyHost: exposed.host,
    // Only this install's: every sandbox it starts is on `network`, in open mode too.
    list: () => listSandboxes(bin, network),
    remove: (id) => removeSandbox(id, bin),
    close: () => exposed.close(),
  };
}

import { dockerProblem, ensureInternalNetwork, exposeProxy, removeNetwork, SANDBOX_NETWORK } from "./egress";
export { dockerProblem, ensureInternalNetwork, exposeProxy, removeNetwork, SANDBOX_NETWORK };
