import { sandboxConformance } from "@gustwork/sandbox/conformance";
import { describe, it } from "vitest";
import { MicroVmSandboxProvider, startFirecrackerBackend } from "../src/index";
import { DockerVmm } from "./docker-vmm";

/**
 * The shared provider suite, two ways (GUSTWORK_CONFORMANCE, comma-separated):
 *
 * - `firecracker-agent`: the guest agent and the provider on top of it, with
 *   Docker containers standing in for microVMs. Runs anywhere Docker does, but
 *   tests no VM and no network lockdown.
 * - `firecracker`: real microVMs. Needs root on a Linux host with KVM and
 *   GUSTWORK_FIRECRACKER_KERNEL (see docs/sandbox-providers.md):
 *   `sudo -E GUSTWORK_CONFORMANCE=firecracker pnpm --filter @gustwork/sandbox-firecracker test`.
 *   Add GUSTWORK_FIRECRACKER_JAILER=jailer to run every microVM through the jailer.
 */
const wanted = (process.env.GUSTWORK_CONFORMANCE ?? "").split(",");
const image = process.env.GUSTWORK_CONFORMANCE_IMAGE ?? "node:26-bookworm-slim";

if (wanted.includes("firecracker-agent")) {
  sandboxConformance("firecracker guest agent (in Docker)", {
    image,
    setup: async () => {
      const vmm = new DockerVmm();
      const provider = new MicroVmSandboxProvider(vmm, {
        image,
        capabilities: { provider: "firecracker", isolation: "vm", isolationDetail: "test stand-in", snapshots: true, terminal: true, capacity: "test" },
      });
      return { provider, list: () => vmm.list(), close: () => vmm.close() };
    },
  });
}

if (wanted.includes("firecracker")) {
  sandboxConformance("firecracker", {
    image,
    setup: async ({ proxyPort }) => {
      const env = process.env;
      const number = (name: string) => (env[name] ? Number(env[name]) : undefined);
      const backend = await startFirecrackerBackend({
        image,
        proxyPort,
        kernel: env.GUSTWORK_FIRECRACKER_KERNEL ?? "",
        firecracker: env.GUSTWORK_FIRECRACKER_BIN,
        // GUSTWORK_FIRECRACKER_JAILER: the same suite with every VMM in Firecracker's jailer.
        jailer: env.GUSTWORK_FIRECRACKER_JAILER && env.GUSTWORK_FIRECRACKER_JAILER !== "off" ? { bin: env.GUSTWORK_FIRECRACKER_JAILER, uidBase: number("GUSTWORK_FIRECRACKER_JAILER_UID_BASE") ?? 200_000, cgroupVersion: env.GUSTWORK_FIRECRACKER_CGROUP_VERSION === "1" ? 1 : 2 } : undefined,
        dataDir: env.GUSTWORK_FIRECRACKER_DATA_DIR,
        // Its own bridge and subnet, and so its own firewall chain: the suite's rules (for the suite's proxy port) leave a running worker's alone.
        bridge: env.GUSTWORK_FIRECRACKER_BRIDGE ?? "gustwork-fct0",
        subnet: env.GUSTWORK_FIRECRACKER_SUBNET ?? "172.31.0.0/24",
        cpus: number("GUSTWORK_SANDBOX_CPUS") ?? 1,
        memoryMb: number("GUSTWORK_SANDBOX_MEMORY_MB") ?? 1024,
        // The two-organization test holds about ten microVMs at once (two pools, their claims and
        // replacements, a snapshot build). The default limit, ¾ of memory ÷ memory per sandbox, is
        // 5 on a 7 GB CI runner; these sit idle and use a fraction of what they are given.
        maxVms: number("GUSTWORK_FIRECRACKER_MAX_VMS") ?? 16,
        diskGb: number("GUSTWORK_FIRECRACKER_DISK_GB") ?? 4,
        log: (m) => console.log(m),
      });
      return backend;
    },
  });
}

if (!wanted.some((w) => w.startsWith("firecracker"))) {
  describe("sandbox conformance: firecracker", () => it.skip("set GUSTWORK_CONFORMANCE=firecracker-agent (needs Docker) or firecracker (needs KVM and root)", () => {}));
}
