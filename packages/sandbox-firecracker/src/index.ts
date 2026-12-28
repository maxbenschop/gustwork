import { accessSync, constants, existsSync } from "node:fs";
import { resolve } from "node:path";
import { totalmem } from "node:os";
import type { SandboxBackend, SandboxCapabilities } from "@gustwork/core";
import { FirecrackerVmm, type JailerOptions, type Launch, type Run } from "./firecracker";
import { MicroVmSandboxProvider } from "./provider";

/**
 * Runs each sandbox as a Firecracker microVM on the worker's own host: a guest
 * kernel per sandbox, for self-hosters who want VM isolation without a cluster.
 * The worker must run as root on a Linux host with KVM (see docs/sandbox-providers.md).
 */
export interface FirecrackerBackendOptions {
  /** The default sandbox image. Images are read from the host's Docker daemon and must contain node. */
  image: string;
  /** Where the worker's egress proxy listens. */
  proxyPort: number;
  /** GUSTWORK_SANDBOX_EGRESS=open: sandboxes reach the whole internet through this host. */
  open?: boolean;
  /** vCPUs per microVM (default 2). */
  cpus?: number;
  /** Memory per microVM in MiB (default 4096). */
  memoryMb?: number;
  /** Default /var/lib/gustwork/firecracker. */
  dataDir?: string;
  /** Path to an uncompressed guest kernel (vmlinux). */
  kernel: string;
  /** The firecracker binary (default "firecracker", looked up on PATH). */
  firecracker?: string;
  /**
   * Runs every microVM's Firecracker through its jailer: in a chroot, as its own unprivileged
   * user. `bin` is the jailer binary, a path or a name on the PATH.
   */
  jailer?: JailerOptions;
  docker?: string;
  /** How large a sandbox's disk may grow, in GiB (default 20). The file is sparse. */
  diskGb?: number;
  bridge?: string;
  /** Default 172.30.0.0/16; its first address is the host's. */
  subnet?: string;
  /** A hard limit on microVMs on this host. Default: as many as fit in three quarters of its memory. */
  maxVms?: number;
  log?: (message: string) => void;
  /** For tests. */
  run?: Run;
  launch?: Launch;
  /** For tests: skip the checks that this host can run microVMs. */
  skipHostChecks?: boolean;
}

function findOnPath(bin: string): string | undefined {
  if (bin.includes("/")) return existsSync(bin) ? bin : undefined;
  return (process.env.PATH ?? "").split(":").filter(Boolean).map((d) => `${d}/${bin}`).find((p) => existsSync(p));
}

/** Fails with what to fix when this host cannot run microVMs. */
export function checkHost(opts: { kernel: string; firecracker: string; jailer?: string }, host: { platform: string; uid: number | undefined } = { platform: process.platform, uid: process.getuid?.() }) {
  if (host.platform !== "linux") throw new Error(`GUSTWORK_SANDBOX_PROVIDER=firecracker needs a Linux host with KVM; this worker runs on ${host.platform}.`);
  if (host.uid !== 0) throw new Error("GUSTWORK_SANDBOX_PROVIDER=firecracker needs the worker to run as root: it creates tap devices, firewall rules and root filesystems.");
  try {
    accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
  } catch {
    throw new Error("/dev/kvm is missing or not readable and writable: the Firecracker provider needs KVM (bare metal, or a VM with nested virtualization).");
  }
  if (!opts.kernel) throw new Error("GUSTWORK_FIRECRACKER_KERNEL is not set: point it at an uncompressed guest kernel (vmlinux).");
  if (!existsSync(opts.kernel)) throw new Error(`The guest kernel ${opts.kernel} (GUSTWORK_FIRECRACKER_KERNEL) does not exist.`);
  if (!findOnPath(opts.firecracker)) throw new Error(`The firecracker binary "${opts.firecracker}" was not found. Install Firecracker or set GUSTWORK_FIRECRACKER_BIN.`);
  if (opts.jailer && !findOnPath(opts.jailer)) throw new Error(`The jailer binary "${opts.jailer}" (GUSTWORK_FIRECRACKER_JAILER) was not found. It ships with Firecracker's releases, next to the firecracker binary.`);
  for (const tool of ["ip", "bridge", "iptables", "mkfs.ext4", "tar", "cp", ...(opts.jailer ? ["chown", "ln"] : [])]) {
    if (!findOnPath(tool)) throw new Error(`The Firecracker provider needs "${tool}" on the worker's PATH.`);
  }
}

export async function startFirecrackerBackend(opts: FirecrackerBackendOptions): Promise<SandboxBackend> {
  const firecracker = opts.firecracker ?? "firecracker";
  if (!opts.skipHostChecks) checkHost({ kernel: opts.kernel, firecracker, jailer: opts.jailer?.bin });
  // The jailer copies the binary it runs into each chroot, so it wants absolute paths.
  const absolute = (bin: string) => resolve(findOnPath(bin) ?? bin);
  const jailer = opts.jailer && { ...opts.jailer, bin: absolute(opts.jailer.bin) };
  const memoryMb = opts.memoryMb ?? 4096;
  const maxVms = opts.maxVms ?? Math.max(1, Math.floor((totalmem() / 1024 ** 2) * 0.75 / memoryMb));
  const vmm = new FirecrackerVmm({
    dataDir: opts.dataDir ?? "/var/lib/gustwork/firecracker",
    kernel: opts.kernel,
    firecracker: jailer ? absolute(firecracker) : firecracker,
    jailer,
    docker: opts.docker ?? "docker",
    proxyPort: opts.proxyPort,
    open: opts.open ?? false,
    cpus: opts.cpus ?? 2,
    memoryMb,
    diskGb: opts.diskGb ?? 20,
    bridge: opts.bridge ?? "gustwork-fc0",
    subnet: opts.subnet ?? "172.30.0.0/16",
    maxVms,
    log: opts.log,
    run: opts.run,
    launch: opts.launch,
  });
  await vmm.ensureHost();
  const capabilities: SandboxCapabilities = {
    provider: "firecracker",
    isolation: "vm",
    isolationDetail: `Firecracker microVMs (KVM), one guest kernel per sandbox${jailer ? "; each VMM jailed in a chroot as its own unprivileged user" : ""}`,
    snapshots: true,
    terminal: true,
    capacity: `This host's memory: ${memoryMb} MiB per microVM`,
    maxSandboxes: maxVms,
  };
  return {
    provider: new MicroVmSandboxProvider(vmm, { image: opts.image, capabilities }),
    proxyHost: vmm.hostAddress,
    list: () => vmm.list(),
    remove: (id) => vmm.stop(id),
    // MicroVMs belong to their runs and the pool; the bridge and its rules stay for the next worker.
    close: async () => {},
  };
}

export { AgentSandbox, type AgentAddress } from "./client";
export { FirecrackerVmm, resolveUser, snapshotName, type FirecrackerVmmOptions, type JailerOptions, type Launch, type Run, type VmMeta } from "./firecracker";
export { encodeData, encodeFrame, Frame, frameDecoder, type StartRequest } from "./frames";
export { allocateIp, bootArgs, macFor, parseSubnet } from "./net";
export { MicroVmSandboxProvider, SNAPSHOT_PREFIX, type MicroVmProviderOptions, type Vmm } from "./provider";
