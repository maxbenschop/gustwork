import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createGzip } from "node:zlib";
import { execResult, OutputTail, WHOLE_OUTPUT_BYTES, type ExecResult, type Sandbox, type SandboxBackend, type SandboxCapabilities, type SandboxInfo, type SandboxIsolation, type SandboxProcess, type SandboxProvider, type SpawnOptions } from "@gustwork/core";
import { KubeClient, loadKubeConnection, type Kube } from "./kube";
import { formatImageRef, parseImageRef, Registry, type RegistryOptions } from "./registry";

/**
 * Runs each sandbox as a Pod. Capacity is the cluster's, sandboxes outlive
 * the worker that started them, and a RuntimeClass (gVisor, Kata) can put a
 * stronger boundary than a shared kernel between agent code and the nodes.
 * See docs/deploy-kubernetes.md.
 */

/** Same marker as the Docker provider: every process a command starts carries it, so the whole tree can be stopped. */
const MARKER = "GUSTWORK_EXEC_ID";
const KILL_BY_MARKER = `for p in /proc/[0-9]*; do if { tr '\\0' '\\n' < "$p/environ"; } 2>/dev/null | grep -qxE "(${MARKER}|GUSTWORK_EXEC_ID)=$1"; then kill -"$2" "\${p#/proc/}" 2>/dev/null; fi; done; true`;

const CONTAINER = "sandbox";
/** On every sandbox Pod; the NetworkPolicy and `list` select on it. */
export const SANDBOX_LABEL = { gustwork: "sandbox" } as const;
export const NETWORK_POLICY = "gustwork-sandbox-egress";
const PREFIX = "gustwork/";

export interface SnapshotOptions extends RegistryOptions {
  /** Where snapshot images are pushed, e.g. "registry.internal/gustwork/snapshots". Nodes must be able to pull from it. */
  repository: string;
  /**
   * What a snapshot holds, as absolute paths ("~" is the sandbox user's home).
   * Default: /workspace and the home directory, which is everything a non-root agent can write that should last.
   */
  paths?: string[];
}

export interface KubernetesSandboxOptions {
  kube: Kube;
  /** The namespace sandbox Pods live in. Nothing else should run there. */
  namespace: string;
  image: string;
  /** e.g. "gvisor" or "kata": the RuntimeClass sandbox Pods run with. */
  runtimeClass?: string;
  /** Overrides what `runtimeClass` is taken to mean in Admin → Environments. */
  isolation?: SandboxIsolation;
  /** Limits, as for the Docker provider: cores and e.g. "8g". */
  cpus?: number;
  memory?: string;
  /** Requests, as Kubernetes quantities. Defaults: 250m and 512Mi, so idle pooled sandboxes pack tightly. */
  cpuRequest?: string;
  memoryRequest?: string;
  /** A `kubernetes.io/dockerconfigjson` Secret in the sandbox namespace, for private images and snapshots. */
  imagePullSecret?: string;
  /** Merged into every Pod's spec: nodeSelector, tolerations, priorityClassName... */
  podSpec?: Record<string, unknown>;
  /** GUSTWORK_SANDBOX_EGRESS=open: Pods keep the cluster's DNS, and no NetworkPolicy is expected. */
  open?: boolean;
  /** How long a Pod may take to start, image pull included (default 5 minutes). */
  startTimeoutMs?: number;
  snapshots?: SnapshotOptions;
  /** Added to every sandbox as labels, like the Docker provider's. */
  labels?: Record<string, string>;
  log?: (message: string) => void;
}

interface Pod {
  metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string>; deletionTimestamp?: string };
  status?: {
    phase?: string;
    message?: string;
    conditions?: { type: string; status: string; reason?: string; message?: string }[];
    containerStatuses?: { name: string; ready?: boolean; state?: { running?: object; waiting?: { reason?: string; message?: string }; terminated?: { reason?: string; exitCode?: number; message?: string } } }[];
  };
}

/** Docker's "8g" as the Kubernetes quantity "8Gi"; Kubernetes quantities pass through. */
export function memoryQuantity(memory: string): string {
  const m = /^(\d+(?:\.\d+)?)([bkmg])b?$/i.exec(memory.trim());
  if (!m || /[KMGTPE]i?$/.test(memory.trim())) return memory.trim();
  const unit = m[2]!.toLowerCase();
  return unit === "b" ? m[1]! : `${m[1]}${unit === "k" ? "Ki" : unit === "m" ? "Mi" : "Gi"}`;
}

/** A label value Kubernetes accepts (63 characters of [A-Za-z0-9_.-], alphanumeric at both ends), as close to `value` as that allows. */
export function labelValue(value: string): string {
  if (/^([A-Za-z0-9]([A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?)?$/.test(value)) return value;
  // Different values must stay different after trimming: a short hash at the end.
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 8);
  const clean = value.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^[^A-Za-z0-9]+/, "").slice(0, 54).replace(/[^A-Za-z0-9]+$/, "");
  return clean ? `${clean}-${hash}` : hash;
}

/** What a RuntimeClass name says about the boundary, for Admin → Environments. */
export function isolationOf(runtimeClass: string | undefined): SandboxIsolation {
  if (!runtimeClass) return "container";
  return /kata|firecracker|qemu|cloud-hypervisor|\bclh\b|\bvm\b/i.test(runtimeClass) ? "vm" : "sandboxed-container";
}

const podsPath = (ns: string, name = "") => `/api/v1/namespaces/${ns}/pods${name ? `/${name}` : ""}`;

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * A command's environment and working directory as shell lines. The exec API
 * has neither, and its command line travels in the request URL, which API
 * audit logs and proxies record. The environment holds the run's proxy and
 * gateway credentials, so it must never be part of the command line: it goes
 * to the Pod over the exec's stdin (`PRELUDE`) or in a file (`SOURCE`).
 */
export function setupScript(opts: { cwd?: string; env?: Record<string, string>; noStdin?: boolean }): string {
  const lines: string[] = [];
  const odd: string[] = [];
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) lines.push(`export ${k}=${quote(v)}`);
    else odd.push(quote(`${k}=${v}`));
  }
  // Names a shell cannot export still reach the command, through env(1).
  if (odd.length) lines.push(`set -- env ${odd.join(" ")} "$@"`);
  if (opts.cwd) lines.push(`cd ${quote(opts.cwd)} || exit 1`);
  // The command must see the end of its input, and exec protocols before v5 cannot close stdin.
  if (opts.noStdin) lines.push("exec </dev/null");
  return lines.map((l) => `${l}\n`).join("");
}

/**
 * Reads a setup script from stdin up to the line that equals `$0`, runs it,
 * then becomes the command. `read` takes one byte at a time from a pipe, so
 * whatever follows the marker line is the command's own input.
 */
export const PRELUDE = `s=; while IFS= read -r l; do [ "$l" = "$0" ] && break; s="$s$l
"; done; eval "$s"; unset s l; exec "$@"`;

/** For a terminal, whose input would be echoed: the setup script is a file (`$0`), removed once read. */
const SOURCE = '. "$0"; rm -f "$0"; exec "$@"';
/** Writes `$1` bytes of stdin to a new file only the sandbox user can read, in memory when the Pod allows, and prints its path. */
const SAVE = 'umask 077; for d in /dev/shm /tmp; do f="$d/.gustwork-env-$0"; if [ -w "$d" ] && head -c "$1" > "$f"; then echo "$f"; exit 0; fi; done; echo "no writable /dev/shm or /tmp" >&2; exit 1';

class KubernetesSandbox implements Sandbox {
  private gone = false;
  constructor(readonly id: string, private kube: Kube, private ns: string) {}

  /** Signals every process started under `marker`: TERM first, KILL shortly after. */
  private async stop(marker: string) {
    const signal = (s: string) => this.kube.exec(this.ns, this.id, ["sh", "-c", KILL_BY_MARKER, "sh", marker, s]).done.catch(() => {});
    await signal("TERM");
    await new Promise((r) => setTimeout(r, 2000));
    await signal("KILL");
  }

  async exec(
    cmd: string,
    opts: { cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number; onStdout?: (chunk: string) => void; signal?: AbortSignal; maxOutput?: number } = {},
  ): Promise<ExecResult> {
    if (opts.signal?.aborted) return { exitCode: 130, stdout: "", stderr: "aborted" };
    const marker = randomUUID();
    const input = opts.stdin ? Buffer.from(opts.stdin) : undefined;
    // `head -c` ends the command's stdin after exactly what we send, on every version of the exec protocol.
    const argv = input ? ["sh", "-c", 'head -c "$0" | sh -lc "$1"', String(input.length), cmd] : ["sh", "-lc", cmd];
    const out = new OutputTail(opts.maxOutput);
    const err = new OutputTail(opts.maxOutput);
    const decoder = opts.onStdout ? new StringDecoder("utf8") : undefined;
    const end = randomUUID();
    const setup = setupScript({ cwd: opts.cwd, env: { ...opts.env, [MARKER]: marker }, noStdin: !input });
    const running = this.kube.exec(this.ns, this.id, ["sh", "-c", PRELUDE, end, ...argv], {
      stdin: true,
      onStdout: (chunk) => {
        out.push(chunk);
        const text = decoder?.write(chunk);
        if (text) opts.onStdout!(text);
      },
      onStderr: (chunk) => void err.push(chunk),
    });
    running.write(Buffer.from(`${setup}${end}\n`));
    if (input) running.write(input);
    running.end();

    let stopped: string | undefined;
    const stop = (why: string) => {
      if (stopped) return;
      stopped = why;
      // If the pod no longer answers, do not wait for a command that will never report back.
      void this.stop(marker).then(() => setTimeout(() => running.close(), 10_000).unref());
    };
    const onAbort = () => stop("aborted");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = opts.timeoutMs ? setTimeout(() => stop(`timed out after ${opts.timeoutMs} ms`), opts.timeoutMs) : undefined;
    try {
      const exitCode = await running.done.catch((e: Error) => {
        err.push(Buffer.from(`${err.bytes().length ? "\n" : ""}${e.message}`));
        return stopped ? 137 : 1;
      });
      const r = execResult(stopped && exitCode === 0 ? 124 : exitCode, out, err);
      return stopped ? { ...r, stderr: r.stderr || stopped } : r;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  async spawn(cmd: string[], opts: SpawnOptions = {}): Promise<SandboxProcess> {
    const marker = randomUUID();
    const env = { ...(opts.pty ? { TERM: opts.pty.term ?? "xterm-256color" } : {}), ...opts.env, [MARKER]: marker };
    const data: ((chunk: Uint8Array) => void)[] = [];
    const stderr: ((chunk: Uint8Array) => void)[] = [];
    const setup = setupScript({ cwd: opts.cwd, env });
    let argv: string[];
    if (opts.pty) {
      // A terminal echoes what it is sent, so the environment cannot arrive on stdin: it waits in a file.
      const content = Buffer.from(setup);
      const file = (await this.collect("spawn", ["sh", "-c", SAVE, randomUUID(), String(content.length)], content)).toString("utf8").trim();
      argv = ["sh", "-c", SOURCE, file, ...cmd];
    } else {
      argv = ["sh", "-c", PRELUDE, marker, ...cmd];
    }
    const running = this.kube.exec(this.ns, this.id, argv, {
      stdin: true,
      tty: opts.pty && { cols: opts.pty.cols, rows: opts.pty.rows },
      onStdout: (chunk) => data.forEach((fn) => fn(chunk)),
      onStderr: (chunk) => stderr.forEach((fn) => fn(chunk)),
    });
    if (!opts.pty) running.write(Buffer.from(`${setup}${marker}\n`));
    if (opts.pty) running.resize(opts.pty.cols, opts.pty.rows);
    const exit = running.done.catch(() => 1);
    return {
      write: (d) => running.write(d),
      end: () => running.end(),
      resize: (cols, rows) => void (opts.pty && running.resize(cols, rows)),
      onData: (fn) => void data.push(fn),
      onStderr: (fn) => void stderr.push(fn),
      onExit: (fn) => void exit.then(fn),
      pause: () => running.pause(),
      resume: () => running.resume(),
      kill: () => {
        running.resume();
        void this.stop(marker).then(() => setTimeout(() => running.close(), 5_000).unref());
      },
    };
  }

  /** Runs a command to its end and returns its raw output; throws unless it exits 0. */
  private async collect(what: string, argv: string[], stdin?: Buffer): Promise<Buffer> {
    const out = new OutputTail(WHOLE_OUTPUT_BYTES);
    const err = new OutputTail();
    const running = this.kube.exec(this.ns, this.id, argv, { stdin: Boolean(stdin?.length), onStdout: (c) => void out.push(c), onStderr: (c) => void err.push(c) });
    if (stdin?.length) {
      running.write(stdin);
      running.end();
    }
    const code = await running.done.catch((e: Error) => {
      throw new Error(`${what}: ${e.message}`);
    });
    if (code !== 0) throw new Error(`${what}: ${err.text().trim() || `exit ${code}`}`);
    if (out.truncated) throw new Error(`${what}: over ${WHOLE_OUTPUT_BYTES / 1024 ** 2} MB, too large to read`);
    return out.bytes();
  }

  async readFile(path: string) {
    return (await this.collect(`readFile ${path}`, ["cat", "--", path])).toString("utf8");
  }

  async writeFile(path: string, content: string) {
    const data = Buffer.from(content);
    await this.collect(`writeFile ${path}`, ["sh", "-c", 'mkdir -p "$0" && head -c "$2" > "$1"', dirname(path), path, String(data.length)], data);
  }

  async destroy() {
    if (this.gone) return;
    await deletePod(this.kube, this.ns, this.id);
    this.gone = true;
  }

  /** Labels on a Pod can change, so an adopted pooled sandbox looks just like one started for its run. */
  async adopt(runId: string) {
    const meta = { [`${PREFIX}run`]: runId, [`${PREFIX}pooled`]: null };
    await this.kube.request("PATCH", podsPath(this.ns, this.id), { metadata: { labels: meta, annotations: meta } }, { contentType: "application/merge-patch+json" });
  }

  /**
   * The snapshot's layer: a tar of `paths` as they are in the sandbox, gzipped
   * into `file`. Returns the digests an image manifest needs.
   */
  async archive(paths: string[], file: string): Promise<{ digest: string; diffId: string }> {
    const script = 'cd / && n=$#; for p in "$@"; do [ "$p" = "~" ] && p=$HOME; [ "$p" != / ] && [ -e "$p" ] && set -- "$@" "${p#/}"; done; shift "$n"; [ $# -gt 0 ] || exit 3; exec tar -cf - "$@"';
    const plain = createHash("sha256");
    const packed = createHash("sha256");
    const gzip = createGzip({ level: 1 });
    const sink = createWriteStream(file);
    const written = new Promise<void>((done, fail) => {
      gzip.on("data", (c: Buffer) => void packed.update(c));
      gzip.on("error", fail);
      sink.on("error", fail);
      sink.on("finish", done);
      gzip.pipe(sink);
    });
    const err: Buffer[] = [];
    const running = this.kube.exec(this.ns, this.id, ["sh", "-c", script, "sh", ...paths], {
      onStdout: (chunk) => {
        plain.update(chunk);
        // tar over the network outruns gzip to disk on a big checkout: hold the socket rather than the bytes.
        if (!gzip.write(chunk)) {
          running.pause();
          gzip.once("drain", () => running.resume());
        }
      },
      onStderr: (c) => void err.push(c),
    });
    let code: number;
    try {
      // While tar runs, `written` can only fail, such as on a full disk. There is nowhere to put the rest then.
      code = await Promise.race([running.done, written.then(() => 0)]);
    } catch (err) {
      running.close();
      throw err;
    } finally {
      gzip.end();
    }
    await written;
    if (code === 3) throw new Error(`snapshot: none of ${paths.join(", ")} exist in the sandbox`);
    // 1: a file changed while tar read it. The archive is still whole.
    if (code > 1) throw new Error(`snapshot: tar failed (${code}): ${Buffer.concat(err).toString("utf8").slice(-500)}`);
    return { digest: `sha256:${packed.digest("hex")}`, diffId: `sha256:${plain.digest("hex")}` };
  }
}

async function deletePod(kube: Kube, ns: string, name: string) {
  await kube.request("DELETE", `${podsPath(ns, name)}?gracePeriodSeconds=0`, undefined, { allow: [404] });
}

/** Waiting reasons that will not fix themselves: fail the start rather than wait out the timeout. */
const FATAL = new Set(["ImagePullBackOff", "InvalidImageName", "ErrImageNeverPull", "CreateContainerConfigError", "CreateContainerError", "RunContainerError"]);

export class KubernetesSandboxProvider implements SandboxProvider {
  private registry?: Registry;
  snapshot?: (sandbox: Sandbox, name: string) => Promise<string>;
  removeSnapshot?: (image: string) => Promise<boolean>;
  listSnapshots?: (only?: (name: string) => boolean) => Promise<{ image: string; name: string }[]>;

  constructor(private opts: KubernetesSandboxOptions) {
    if (opts.snapshots) {
      const repository = parseImageRef(opts.snapshots.repository);
      this.registry = new Registry(opts.snapshots);
      this.snapshot = (sandbox, name) => this.takeSnapshot(sandbox, name);
      this.removeSnapshot = (image) => this.registry!.remove(parseImageRef(image));
      // A snapshot's tag is the name it was taken under. In a registry that deletes nothing there is nothing to clean up.
      this.listSnapshots = async (only) =>
        this.registry!.deletes ? (await this.registry!.tags(repository, only)).map(({ tag, digest }) => ({ image: formatImageRef({ ...repository, tag, digest }), name: tag })) : [];
    }
  }

  /** Anything in the snapshot repository: an environment or a blueprint may not name an image there. */
  isSnapshot(image: string): boolean {
    if (!this.opts.snapshots) return false;
    const hub = (r: string) => (["index.docker.io", "registry-1.docker.io"].includes(r) ? "docker.io" : r);
    try {
      const mine = parseImageRef(this.opts.snapshots.repository);
      const ref = parseImageRef(image.trim());
      return hub(ref.registry.toLowerCase()) === hub(mine.registry.toLowerCase()) && ref.repository === mine.repository;
    } catch {
      return false;
    }
  }

  capabilities(): SandboxCapabilities {
    const { runtimeClass } = this.opts;
    return {
      provider: "kubernetes",
      isolation: this.opts.isolation ?? isolationOf(runtimeClass),
      isolationDetail: runtimeClass ? `Pods with RuntimeClass ${runtimeClass}, in namespace ${this.opts.namespace}` : `Pods on the cluster's nodes, sharing each node's kernel (namespace ${this.opts.namespace})`,
      snapshots: Boolean(this.opts.snapshots),
      terminal: true,
      capacity: "The cluster's nodes, and the sandbox namespace's ResourceQuota if it has one",
    };
  }

  /** The Pod a sandbox runs as. Exported through `manifest` for tests and for `kubectl diff`-style inspection. */
  manifest(name: string, input: { image?: string; labels?: Record<string, string> } = {}) {
    const o = this.opts;
    const labels: Record<string, string> = { ...SANDBOX_LABEL };
    const annotations: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...o.labels, ...input.labels })) {
      labels[PREFIX + k] = labelValue(v);
      // Labels cannot hold every value (a pool key has slashes): the exact one goes here.
      annotations[PREFIX + k] = v;
    }
    const limits = { ...(o.cpus ? { cpu: String(o.cpus) } : {}), ...(o.memory ? { memory: memoryQuantity(o.memory) } : {}) };
    return {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name, namespace: o.namespace, labels, annotations },
      spec: {
        restartPolicy: "Never",
        // Nothing in a sandbox may talk to the Kubernetes API or learn what else runs in the cluster.
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        // The pause container becomes PID 1 and reaps what stopped agents and shells leave behind.
        shareProcessNamespace: true,
        terminationGracePeriodSeconds: 0,
        ...(o.runtimeClass ? { runtimeClassName: o.runtimeClass } : {}),
        ...(o.imagePullSecret ? { imagePullSecrets: [{ name: o.imagePullSecret }] } : {}),
        // Outside names must not resolve (and lookups must fail fast) when the only way out is the proxy.
        ...(o.open ? {} : { dnsPolicy: "None", dnsConfig: { nameservers: ["127.0.0.1"] } }),
        ...o.podSpec,
        containers: [
          {
            name: CONTAINER,
            image: input.image ?? o.image,
            command: ["sleep", "infinity"],
            resources: { requests: { cpu: o.cpuRequest ?? "250m", memory: o.memoryRequest ?? "512Mi" }, ...(Object.keys(limits).length ? { limits } : {}) },
            securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" } },
          },
        ],
      },
    };
  }

  async create(input: { image?: string; labels?: Record<string, string> } = {}): Promise<Sandbox> {
    const { kube, namespace } = this.opts;
    const name = `sb-${randomBytes(8).toString("hex")}`;
    await kube.request("POST", podsPath(namespace), this.manifest(name, input));
    try {
      await this.waitUntilRunning(name);
    } catch (err) {
      await deletePod(kube, namespace, name).catch(() => {});
      throw err;
    }
    return new KubernetesSandbox(name, kube, namespace);
  }

  private async waitUntilRunning(name: string) {
    const { kube, namespace } = this.opts;
    const deadline = Date.now() + (this.opts.startTimeoutMs ?? 5 * 60_000);
    let last = "the pod was not scheduled";
    for (let delay = 150; ; delay = Math.min(delay * 1.5, 1500)) {
      const { body: pod } = await kube.request<Pod>("GET", podsPath(namespace, name));
      const container = pod.status?.containerStatuses?.find((c) => c.name === CONTAINER);
      if (pod.status?.phase === "Running" && container?.state?.running) return;
      const waiting = container?.state?.waiting;
      const terminated = container?.state?.terminated;
      const unscheduled = pod.status?.conditions?.find((c) => c.type === "PodScheduled" && c.status !== "True");
      if (terminated || pod.status?.phase === "Failed" || pod.status?.phase === "Succeeded") {
        throw new Error(`sandbox pod ${name} stopped while starting: ${terminated?.reason ?? pod.status?.phase} ${terminated?.message ?? pod.status?.message ?? ""}`.trim());
      }
      if (waiting?.reason && FATAL.has(waiting.reason)) throw new Error(`sandbox pod ${name} cannot start: ${waiting.reason}: ${waiting.message ?? ""}`.trim());
      last = waiting?.reason ? `${waiting.reason}: ${waiting.message ?? ""}`.trim() : unscheduled ? `${unscheduled.reason}: ${unscheduled.message ?? ""}`.trim() : (pod.status?.phase ?? last);
      if (Date.now() > deadline) throw new Error(`sandbox pod ${name} did not start in time (${last})`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  /**
   * A repo snapshot without a Docker daemon: the sandbox's files become one
   * more layer on top of the image the sandbox started from, pushed to the
   * snapshot repository. Returned by digest, which never moves.
   */
  private async takeSnapshot(sandbox: Sandbox, name: string): Promise<string> {
    const snap = this.opts.snapshots!;
    if (!(sandbox instanceof KubernetesSandbox)) throw new Error("not a Kubernetes sandbox");
    const { body: pod } = await this.opts.kube.request<{ spec: { containers: { name: string; image: string }[] } }>("GET", podsPath(this.opts.namespace, sandbox.id));
    const base = pod.spec.containers.find((c) => c.name === CONTAINER)!.image;
    const machine = (await sandbox.exec("uname -m")).stdout.trim();
    const architecture = machine === "aarch64" || machine === "arm64" ? "arm64" : "amd64";
    const tag = name.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^[.-]+/, "").slice(0, 120) || "snapshot";
    const dir = await mkdtemp(join(tmpdir(), "gustwork-snapshot-"));
    try {
      const file = join(dir, "layer.tar.gz");
      const layer = await sandbox.archive(snap.paths ?? ["/workspace", "~"], file);
      return await this.registry!.append({
        base: parseImageRef(base),
        target: { ...parseImageRef(snap.repository), tag, digest: undefined },
        layer: { file, ...layer },
        platform: { os: "linux", architecture },
        createdBy: `gustwork snapshot ${name}`,
        tmpDir: dir,
      });
    } catch (err) {
      throw new Error(`snapshot ${name} of ${formatImageRef(parseImageRef(base))}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Every sandbox Pod in the namespace, whichever worker started it. */
  async list(): Promise<SandboxInfo[]> {
    const selector = encodeURIComponent(Object.entries(SANDBOX_LABEL).map(([k, v]) => `${k}=${v}`).join(","));
    const { body } = await this.opts.kube.request<{ items: Pod[] }>("GET", `${podsPath(this.opts.namespace)}?labelSelector=${selector}`);
    return body.items
      .filter((p) => !p.metadata.deletionTimestamp)
      .map((p) => {
        const runId = p.metadata.annotations?.[`${PREFIX}run`] || undefined;
        const pooled = Number(p.metadata.annotations?.[`${PREFIX}pooled`]);
        return { id: p.metadata.name, runId, idleSince: !runId && Number.isFinite(pooled) && pooled > 0 ? pooled : undefined, worker: p.metadata.annotations?.[`${PREFIX}worker`] || undefined };
      });
  }

  async remove(id: string) {
    await deletePod(this.opts.kube, this.opts.namespace, id);
  }

  /** A sandbox's Pod IP. */
  async address(id: string): Promise<string> {
    const { body } = await this.opts.kube.request<{ status?: { podIP?: string } }>("GET", podsPath(this.opts.namespace, id));
    if (!body.status?.podIP) throw new Error(`sandbox pod ${id} has no IP`);
    return body.status.podIP;
  }
}

export interface KubernetesBackendOptions extends Omit<KubernetesSandboxOptions, "kube"> {
  /** Default: the pod's ServiceAccount, else a kubeconfig (see loadKubeConnection). */
  kube?: Kube;
  /** Where the worker's egress proxy listens. */
  proxyPort: number;
  /**
   * The address sandbox Pods reach this worker at: its Pod IP in a cluster
   * (the chart passes it as POD_IP), or a host address Pods can route to when
   * the worker runs outside.
   */
  proxyHost: string;
  /**
   * Workers as the NetworkPolicy should select them, when they run in the
   * cluster: sandboxes may then reach every worker's proxy port. Without it
   * the policy allows `proxyHost` alone.
   */
  workers?: { namespace: string; labels: Record<string, string> };
  /**
   * "manage" (default): this worker writes the NetworkPolicy. "external": it
   * was installed with the chart, and the worker only checks that it is there.
   */
  networkPolicy?: "manage" | "external";
  /** Start two sandboxes and confirm one cannot reach the other before taking work (default true). */
  verifyEgress?: boolean;
}

/** The policy that makes the egress proxy a sandbox's only way out: no ingress, and egress to the workers' proxy port only. */
export function networkPolicy(opts: Pick<KubernetesBackendOptions, "namespace" | "proxyPort" | "proxyHost" | "workers">) {
  const peer = opts.workers
    ? { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": opts.workers.namespace } }, podSelector: { matchLabels: opts.workers.labels } }
    : { ipBlock: { cidr: `${opts.proxyHost}/${opts.proxyHost.includes(":") ? 128 : 32}` } };
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: NETWORK_POLICY, namespace: opts.namespace, labels: { "app.kubernetes.io/managed-by": "gustwork-worker" } },
    spec: {
      podSelector: { matchLabels: { ...SANDBOX_LABEL } },
      policyTypes: ["Ingress", "Egress"],
      ingress: [],
      egress: [{ to: [peer], ports: [{ protocol: "TCP", port: opts.proxyPort }] }],
    },
  };
}

const PROBE_PORT = 7654;
const LISTEN = `require("net").createServer((c) => c.end("hi")).listen(${PROBE_PORT}, "0.0.0.0")`;
/** Prints "open" when a TCP connection to argv[1]:PROBE_PORT succeeds and "blocked" when it does not. */
const CONNECT = `const s=require("net").connect(${PROBE_PORT},process.argv[1]);s.setTimeout(4000);const d=(m)=>{console.log(m);s.destroy()};s.on("connect",()=>d("open"));s.on("timeout",()=>d("blocked"));s.on("error",()=>d("blocked"))`;
/**
 * How long the network plugin gets to apply the policy. A policy that is new may reach Pods after
 * they started, and Amazon's VPC CNI applies every policy to a Pod that is already running
 * (gustwork#432). Only a cluster that doesn't enforce policies takes this long.
 */
const POLICY_GRACE_MS = 30_000;

/**
 * Whether the cluster enforces the NetworkPolicy: one sandbox listens, another
 * tries to connect to it. Pod-to-pod traffic is what every enforcing network
 * plugin polices, so "open" means the policy is only a wish here (flannel,
 * some managed defaults). "unknown": the image has no node to test with.
 */
async function sandboxesAreIsolated(provider: KubernetesSandboxProvider, waiting: () => void): Promise<"blocked" | "open" | "unknown"> {
  const labels = { pooled: String(Date.now()), probe: "egress" };
  const [listener, prober] = await Promise.allSettled([provider.create({ labels }), provider.create({ labels })]);
  try {
    if (listener.status === "rejected") throw listener.reason;
    if (prober.status === "rejected") throw prober.reason;
    if ((await listener.value.exec("command -v node")).exitCode !== 0) return "unknown";
    const connect = async (from: Sandbox, ip: string) => (await from.exec(`node -e '${CONNECT}' ${ip}`, { timeoutMs: 30_000 })).stdout.trim();
    const server = await listener.value.spawn!(["node", "-e", LISTEN]);
    try {
      for (let i = 0; ; i++) {
        if ((await connect(listener.value, "127.0.0.1")) === "open") break;
        if (i > 40) return "unknown";
        await new Promise((r) => setTimeout(r, 250));
      }
      const ip = await provider.address(listener.value.id);
      const first = await connect(prober.value, ip);
      if (first !== "open") return first === "blocked" ? "blocked" : "unknown";
      waiting();
      for (const deadline = Date.now() + POLICY_GRACE_MS; Date.now() < deadline; ) {
        await new Promise((r) => setTimeout(r, 1_000));
        // They could reach each other, so one failure proves nothing yet: it takes two, with the listener still there in between.
        if ((await connect(prober.value, ip)) !== "blocked" || (await connect(listener.value, "127.0.0.1")) !== "open") continue;
        if ((await connect(prober.value, ip)) === "blocked") return "blocked";
      }
      return "open";
    } finally {
      server.kill();
    }
  } finally {
    for (const r of [listener, prober]) if (r.status === "fulfilled") await r.value.destroy().catch(() => {});
  }
}

/**
 * Kubernetes, ready for a worker: the namespace checked, the NetworkPolicy in
 * place and shown to hold, and a provider that starts sandboxes behind it.
 */
export async function startKubernetesBackend(opts: KubernetesBackendOptions): Promise<SandboxBackend & { provider: KubernetesSandboxProvider }> {
  const kube = opts.kube ?? new KubeClient(loadKubeConnection());
  const log = opts.log ?? (() => {});
  const ns = opts.namespace;
  if (!opts.proxyHost) throw new Error("Sandbox pods need an address for this worker's egress proxy: set GUSTWORK_K8S_PROXY_HOST (in a cluster, the worker's Pod IP).");

  const found = await kube.request("GET", `/api/v1/namespaces/${ns}`, undefined, { allow: [403, 404] });
  if (found.status === 404) {
    await kube.request("POST", "/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: ns, labels: { "app.kubernetes.io/part-of": "gustwork" } } }).catch((err: Error) => {
      throw new Error(`The sandbox namespace "${ns}" does not exist and this worker may not create it: ${err.message}`);
    });
    log(`[kubernetes] created namespace ${ns}`);
  }

  const policyPath = `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies`;
  if (opts.open) {
    log(`[kubernetes] GUSTWORK_SANDBOX_EGRESS=open: no NetworkPolicy is applied to sandbox pods in ${ns}`);
  } else if (opts.networkPolicy === "external") {
    const existing = await kube.request("GET", `${policyPath}/${NETWORK_POLICY}`, undefined, { allow: [404] });
    if (existing.status === 404) throw new Error(`NetworkPolicy ${NETWORK_POLICY} is missing from namespace ${ns}. Install it with the Helm chart, or unset GUSTWORK_K8S_NETWORK_POLICY to let the worker manage it.`);
  } else {
    const policy = networkPolicy(opts);
    const put = await kube.request("PUT", `${policyPath}/${NETWORK_POLICY}`, policy, { allow: [404] });
    if (put.status === 404) await kube.request("POST", policyPath, policy, { allow: [409] });
  }

  const provider = new KubernetesSandboxProvider({ ...opts, kube });
  if (!opts.open && opts.verifyEgress !== false) {
    // A NetworkPolicy is only a wish on a cluster whose network plugin does not enforce it (flannel, some defaults).
    const result = await sandboxesAreIsolated(provider, () => log(`[kubernetes] sandbox pods in ${ns} can still reach each other: waiting up to ${POLICY_GRACE_MS / 1000} seconds for the NetworkPolicy to apply`));
    if (result === "open") {
      throw new Error(
        `Sandbox pods in namespace ${ns} can still reach each other after ${POLICY_GRACE_MS / 1000} seconds, so the NetworkPolicy ${NETWORK_POLICY} is not enforced. ` +
          "The cluster needs a network plugin that enforces NetworkPolicy (Calico, Cilium, kindnet...). See docs/deploy-kubernetes.md.",
      );
    }
    log(result === "blocked" ? `[kubernetes] verified: the NetworkPolicy is enforced on sandbox pods in ${ns}` : "[kubernetes] could not verify the NetworkPolicy: the sandbox image has no node to test with");
  }

  return { provider, proxyHost: opts.proxyHost, list: () => provider.list(), remove: (id) => provider.remove(id), close: async () => {} };
}

export { KubeClient, KubeError, loadKubeConnection, parseKubeconfig, type Kube, type KubeConnection } from "./kube";
export { credentialsFromDockerConfig, parseImageRef, Registry } from "./registry";
