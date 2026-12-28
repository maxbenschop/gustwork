import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SandboxInfo } from "@gustwork/core";
import { snapshotName } from "../src/firecracker";
import type { Vmm } from "../src/provider";

const sh = promisify(execFile);
const docker = async (...args: string[]) => (await sh("docker", args, { maxBuffer: 16 * 1024 * 1024 })).stdout.trim();

/**
 * A stand-in for FirecrackerVmm that needs no KVM: each "machine" is a Docker
 * container running the real guest agent as root, as /gustwork/init would in a
 * microVM. It lets the agent, its protocol and the provider run against a real
 * Linux userland anywhere Docker runs. Networking is Docker's, so it says
 * nothing about a microVM's network lockdown.
 */
export class DockerVmm implements Vmm {
  private dir = mkdtempSync(join(tmpdir(), "gustwork-fc-test-"));
  private machines = new Map<string, { container: string; labels: Record<string, string>; runId?: string }>();
  /** Snapshot image → the name it was taken under. */
  private snapshots = new Map<string, string>();

  /** `user`: who processes run as, like an image's USER (the node images have "node", uid 1000). */
  constructor(private user = { uid: 1000, gid: 1000, user: "node", home: "/home/node" }) {
    writeFileSync(join(this.dir, "config.json"), JSON.stringify({ ...this.user, env: ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "LANG=C.UTF-8"], cwd: "/" }));
  }

  async start(opts: { image: string; labels: Record<string, string> }) {
    const id = randomBytes(8).toString("hex");
    const image = opts.image.startsWith("snapshot:") ? opts.image.slice("snapshot:".length) : opts.image;
    const container = await docker(
      // SYS_PTRACE: root in a microVM may read other users' /proc entries (to find a terminal, to stop a process tree); Docker's root may not by default.
      "run", "-d", "--init", "--user", "0", "--cap-add", "SYS_PTRACE", "--label", "gustwork=firecracker-agent-test", "-p", "127.0.0.1::7070",
      "-v", `${join(import.meta.dirname, "../src/guest/agent.cjs")}:/gustwork/agent.cjs:ro`,
      "-v", `${join(this.dir, "config.json")}:/gustwork/config.json:ro`,
      image, "node", "/gustwork/agent.cjs", "--port", "7070", "--config", "/gustwork/config.json",
    );
    this.machines.set(id, { container, labels: opts.labels });
    const port = Number((await docker("port", container, "7070/tcp")).split("\n")[0]!.split(":").pop());
    return { id, agent: { host: "127.0.0.1", port } };
  }

  async stop(id: string) {
    const machine = this.machines.get(id);
    this.machines.delete(id);
    if (machine) await docker("rm", "-f", machine.container).catch(() => {});
  }

  async adopt(id: string, runId: string) {
    const machine = this.machines.get(id);
    if (!machine) throw new Error(`machine ${id} is gone`);
    machine.runId = runId;
  }

  async list(): Promise<SandboxInfo[]> {
    return [...this.machines].map(([id, m]) => {
      const runId = m.runId ?? m.labels.run;
      return { id, runId, idleSince: !runId && m.labels.pooled ? Number(m.labels.pooled) : undefined, worker: m.labels.worker };
    });
  }

  async snapshot(id: string, name: string) {
    const machine = this.machines.get(id);
    if (!machine) throw new Error(`machine ${id} is gone`);
    const image = await docker("commit", machine.container);
    this.snapshots.set(image, name);
    return `snapshot:${image}`;
  }

  isSnapshot(image: string) {
    return image.startsWith("snapshot:");
  }

  async listSnapshots() {
    return [...this.snapshots].map(([image, name]) => ({ image: `snapshot:${image}`, name: snapshotName(name) }));
  }

  async removeSnapshot(ref: string) {
    const image = ref.slice("snapshot:".length);
    const removed = await docker("image", "rm", image).then(() => true, (err: { stderr?: string }) => /no such image/i.test(err.stderr ?? ""));
    if (removed) this.snapshots.delete(image);
    return removed;
  }

  async close() {
    await Promise.all([...this.machines.keys()].map((id) => this.stop(id)));
    await Promise.all([...this.snapshots.keys()].map((image) => docker("image", "rm", "-f", image).catch(() => {})));
    rmSync(this.dir, { recursive: true, force: true });
  }
}
