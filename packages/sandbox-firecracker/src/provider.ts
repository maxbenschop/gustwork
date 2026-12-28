import type { Sandbox, SandboxCapabilities, SandboxInfo, SandboxProvider } from "@gustwork/core";
import { AgentSandbox, type AgentAddress } from "./client";

/** References to disk snapshots start with this; anything else is a container image. */
export const SNAPSHOT_PREFIX = "snapshot:";

/**
 * The machine layer under MicroVmSandboxProvider: boots something that runs the
 * guest agent and says where to reach it. FirecrackerVmm is the real one; tests
 * use a stand-in so the agent and its client run without KVM.
 */
export interface Vmm {
  /** Boots a machine from a container image or a `snapshot:` reference. The agent may still be starting when this resolves. */
  start(opts: { image: string; labels: Record<string, string> }): Promise<{ id: string; agent: AgentAddress }>;
  /** Stops a machine and frees everything it used. Not an error when it is already gone. */
  stop(id: string): Promise<void>;
  /** Records that a machine started for a pool now belongs to `runId`. */
  adopt(id: string, runId: string): Promise<void>;
  /** Every machine, including those another (dead) worker started. */
  list(): Promise<SandboxInfo[]>;
  /** Saves the machine's disk. The guest has synced its filesystems when this is called. */
  snapshot(id: string, name: string): Promise<string>;
  removeSnapshot(ref: string): Promise<boolean>;
  /** Whether `image` names a snapshot rather than a container image. */
  isSnapshot(image: string): boolean;
  /** Every snapshot on this host, with the name it was taken under (as the machine layer spells it). */
  listSnapshots(): Promise<{ image: string; name: string }[]>;
}

export interface MicroVmProviderOptions {
  /** The image sandboxes start from when `create` names none. */
  image: string;
  capabilities: SandboxCapabilities;
  /** How long a new machine may take until its agent answers (default 60 s). */
  bootTimeoutMs?: number;
}

export class MicroVmSandboxProvider implements SandboxProvider {
  constructor(private vmm: Vmm, private opts: MicroVmProviderOptions) {}

  async create(input: { image?: string; labels?: Record<string, string> } = {}): Promise<Sandbox> {
    const vm = await this.vmm.start({ image: input.image ?? this.opts.image, labels: input.labels ?? {} });
    const sandbox = new AgentSandbox(vm.id, vm.agent, {
      destroy: () => this.vmm.stop(vm.id),
      adopt: (runId) => this.vmm.adopt(vm.id, runId),
    });
    const deadline = Date.now() + (this.opts.bootTimeoutMs ?? 60_000);
    let last = "";
    for (;;) {
      const r = await sandbox.exec("true", { timeoutMs: 5_000 });
      if (r.exitCode === 0) return sandbox;
      last = r.stderr;
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await this.vmm.stop(vm.id).catch(() => {});
    throw new Error(`sandbox ${vm.id} did not come up: ${last.trim() || "the guest agent never answered"}`);
  }

  capabilities(): SandboxCapabilities {
    return this.opts.capabilities;
  }

  async snapshot(sandbox: Sandbox, name: string): Promise<string> {
    // What the guest still holds in memory must be on the disk before it is copied.
    const synced = await sandbox.exec("sync", { timeoutMs: 120_000 });
    if (synced.exitCode !== 0) throw new Error(`snapshot ${name}: sync failed: ${synced.stderr}`);
    return this.vmm.snapshot(sandbox.id, name);
  }

  removeSnapshot(image: string): Promise<boolean> {
    return this.vmm.removeSnapshot(image);
  }

  isSnapshot(image: string): boolean {
    return this.vmm.isSnapshot(image);
  }

  listSnapshots(): Promise<{ image: string; name: string }[]> {
    return this.vmm.listSnapshots();
  }
}
