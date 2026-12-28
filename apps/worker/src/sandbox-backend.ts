import { readFileSync } from "node:fs";
import { DEFAULT_SANDBOX_CPUS, type SandboxBackend, type SandboxIsolation } from "@gustwork/core";
import { startDockerBackend } from "@gustwork/sandbox";
import { startFirecrackerBackend } from "@gustwork/sandbox-firecracker";
import { credentialsFromDockerConfig, parseImageRef, startKubernetesBackend } from "@gustwork/sandbox-k8s";

export const SANDBOX_PROVIDERS = ["docker", "kubernetes", "firecracker"] as const;
export type SandboxProviderName = (typeof SANDBOX_PROVIDERS)[number];

export interface BackendInput {
  /** The default sandbox image (GUSTWORK_SANDBOX_IMAGE). */
  image: string;
  /** Where this worker's egress proxy listens. */
  proxyPort: number;
  /** GUSTWORK_SANDBOX_EGRESS=open. */
  open: boolean;
  log?: (message: string) => void;
}

type Env = Record<string, string | undefined>;

export function sandboxProviderName(env: Env): SandboxProviderName {
  const name = env.GUSTWORK_SANDBOX_PROVIDER || "docker";
  if (!(SANDBOX_PROVIDERS as readonly string[]).includes(name)) throw new Error(`GUSTWORK_SANDBOX_PROVIDER must be one of ${SANDBOX_PROVIDERS.join(", ")}; it is "${name}"`);
  return name as SandboxProviderName;
}

/**
 * GUSTWORK_SANDBOX_MEMORY, checked once for every provider. A unit is required:
 * a bare number is bytes to Docker and Kubernetes (a sandbox that cannot
 * start), and would have to mean something else to be useful for Firecracker.
 */
export function sandboxMemory(env: Env): string {
  const memory = (env.GUSTWORK_SANDBOX_MEMORY || "8g").trim();
  if (/^\d+(\.\d+)?$/.test(memory)) throw new Error(`GUSTWORK_SANDBOX_MEMORY needs a unit, like 8g or 512m; it is "${memory}"`);
  return memory;
}

/** "8g", "512m" (also "8Gi", "512Mi") as MiB. */
export function memoryMb(memory: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*([mg])i?b?$/i.exec(memory.trim());
  if (!m) throw new Error(`GUSTWORK_SANDBOX_MEMORY must look like 8g or 512m; it is "${memory}"`);
  return Math.round(Number(m[1]) * (m[2]!.toLowerCase() === "g" ? 1024 : 1));
}

/** "a=b,c=d" as an object. */
export function parseLabels(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of text.split(",").map((p) => p.trim()).filter(Boolean)) {
    const i = pair.indexOf("=");
    if (i <= 0) throw new Error(`expected key=value, got "${pair}"`);
    out[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return out;
}

const number = (env: Env, name: string) => {
  if (!env[name]) return undefined;
  const n = Number(env[name]);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number; it is "${env[name]}"`);
  return n;
};

/** The settings of the Kubernetes backend, from the environment (docs/deploy-kubernetes.md). */
export function kubernetesOptions(env: Env, input: BackendInput, read: (path: string) => string = (p) => readFileSync(p, "utf8")) {
  const repository = env.GUSTWORK_K8S_SNAPSHOT_REPOSITORY || undefined;
  const authFile = env.GUSTWORK_K8S_REGISTRY_AUTH_FILE || undefined;
  const fromFile = authFile ? credentialsFromDockerConfig(read(authFile)) : undefined;
  const username = env.GUSTWORK_K8S_REGISTRY_USERNAME;
  const password = env.GUSTWORK_K8S_REGISTRY_PASSWORD;
  // The username and password are the snapshot registry's. No other registry (an environment image's, say) is offered them.
  const snapshotRegistry = repository ? parseImageRef(repository).registry : undefined;
  let podSpec: Record<string, unknown> | undefined;
  if (env.GUSTWORK_K8S_POD_SPEC) {
    try {
      podSpec = JSON.parse(env.GUSTWORK_K8S_POD_SPEC) as Record<string, unknown>;
    } catch {
      throw new Error("GUSTWORK_K8S_POD_SPEC must be a JSON object, for example {\"nodeSelector\":{\"pool\":\"sandboxes\"}}");
    }
  }
  const policy = env.GUSTWORK_K8S_NETWORK_POLICY || "manage";
  if (policy !== "manage" && policy !== "external") throw new Error('GUSTWORK_K8S_NETWORK_POLICY must be "manage" or "external"');
  const isolation = env.GUSTWORK_K8S_ISOLATION || undefined;
  if (isolation && !["container", "sandboxed-container", "vm"].includes(isolation)) throw new Error('GUSTWORK_K8S_ISOLATION must be "container", "sandboxed-container" or "vm"');
  const workerLabels = env.GUSTWORK_K8S_WORKER_SELECTOR ? parseLabels(env.GUSTWORK_K8S_WORKER_SELECTOR) : undefined;
  return {
    namespace: env.GUSTWORK_K8S_NAMESPACE || "gustwork-sandboxes",
    image: input.image,
    open: input.open,
    proxyPort: input.proxyPort,
    // In a cluster the chart passes the worker's own Pod IP: each sandbox talks to the worker that leased it its access.
    proxyHost: env.GUSTWORK_K8S_PROXY_HOST || env.POD_IP || "",
    workers: workerLabels && { namespace: env.GUSTWORK_K8S_WORKER_NAMESPACE || env.POD_NAMESPACE || "default", labels: workerLabels },
    networkPolicy: policy as "manage" | "external",
    verifyEgress: env.GUSTWORK_K8S_VERIFY_EGRESS !== "off",
    runtimeClass: env.GUSTWORK_K8S_RUNTIME_CLASS || undefined,
    isolation: isolation as SandboxIsolation | undefined,
    cpus: number(env, "GUSTWORK_SANDBOX_CPUS") ?? DEFAULT_SANDBOX_CPUS,
    memory: sandboxMemory(env),
    cpuRequest: env.GUSTWORK_K8S_CPU_REQUEST || undefined,
    memoryRequest: env.GUSTWORK_K8S_MEMORY_REQUEST || undefined,
    imagePullSecret: env.GUSTWORK_K8S_IMAGE_PULL_SECRET || undefined,
    podSpec,
    startTimeoutMs: (number(env, "GUSTWORK_K8S_START_TIMEOUT_SECONDS") ?? 300) * 1000,
    snapshots: repository
      ? {
          repository,
          insecure: (env.GUSTWORK_K8S_REGISTRY_INSECURE ?? "").split(",").map((s) => s.trim()).filter(Boolean),
          paths: env.GUSTWORK_K8S_SNAPSHOT_PATHS ? env.GUSTWORK_K8S_SNAPSHOT_PATHS.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
          credentials: (registry: string) => fromFile?.(registry) ?? (username && password && registry === snapshotRegistry ? { username, password } : undefined),
        }
      : undefined,
    log: input.log,
  };
}

/**
 * GUSTWORK_FIRECRACKER_JAILER: the jailer binary (a path, or a name on the PATH) that every
 * microVM's Firecracker starts through. Unset or "off": no jailer (docs/deploy-firecracker.md).
 */
export function firecrackerJailer(env: Env): { bin: string; uidBase: number; cgroupVersion: 1 | 2 } | undefined {
  const bin = env.GUSTWORK_FIRECRACKER_JAILER?.trim();
  if (!bin || bin === "off") return undefined;
  const uidBase = number(env, "GUSTWORK_FIRECRACKER_JAILER_UID_BASE") ?? 200_000;
  // Below 1000 are the host's own system users; the VMMs must not share one.
  if (!Number.isInteger(uidBase) || uidBase < 1000) throw new Error(`GUSTWORK_FIRECRACKER_JAILER_UID_BASE must be a whole number of at least 1000; it is "${env.GUSTWORK_FIRECRACKER_JAILER_UID_BASE}"`);
  const version = env.GUSTWORK_FIRECRACKER_CGROUP_VERSION?.trim() || "2";
  if (version !== "1" && version !== "2") throw new Error(`GUSTWORK_FIRECRACKER_CGROUP_VERSION must be 1 or 2; it is "${version}"`);
  return { bin, uidBase, cgroupVersion: version === "1" ? 1 : 2 };
}

/** Starts the provider GUSTWORK_SANDBOX_PROVIDER names, with the worker's proxy reachable from its sandboxes. */
export async function startSandboxBackend(env: Env, input: BackendInput): Promise<SandboxBackend & { name: SandboxProviderName }> {
  const name = sandboxProviderName(env);
  const cpus = number(env, "GUSTWORK_SANDBOX_CPUS");
  const memory = sandboxMemory(env);
  if (name === "kubernetes") {
    const options = kubernetesOptions(env, input);
    if (!options.snapshots) input.log?.("[kubernetes] GUSTWORK_K8S_SNAPSHOT_REPOSITORY is not set: no repo snapshots, pooled sandboxes start from the environment's image");
    return { name, ...(await startKubernetesBackend(options)) };
  }
  if (name === "firecracker") {
    const backend = await startFirecrackerBackend({
      image: input.image,
      proxyPort: input.proxyPort,
      open: input.open,
      cpus: cpus ?? DEFAULT_SANDBOX_CPUS,
      memoryMb: memoryMb(memory),
      kernel: env.GUSTWORK_FIRECRACKER_KERNEL ?? "",
      firecracker: env.GUSTWORK_FIRECRACKER_BIN || undefined,
      jailer: firecrackerJailer(env),
      dataDir: env.GUSTWORK_FIRECRACKER_DATA_DIR || undefined,
      diskGb: number(env, "GUSTWORK_FIRECRACKER_DISK_GB"),
      bridge: env.GUSTWORK_FIRECRACKER_BRIDGE || undefined,
      subnet: env.GUSTWORK_FIRECRACKER_SUBNET || undefined,
      maxVms: number(env, "GUSTWORK_FIRECRACKER_MAX_VMS"),
      log: input.log,
    });
    return { name, ...backend };
  }
  const backend = await startDockerBackend({
    image: input.image,
    proxyPort: input.proxyPort,
    open: input.open,
    network: env.GUSTWORK_SANDBOX_NETWORK || undefined,
    workerContainer: env.GUSTWORK_WORKER_CONTAINER || undefined,
    // Unset: the backend asks Docker what its host has.
    cpus,
    memory,
  });
  return { name, ...backend };
}
