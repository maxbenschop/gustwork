import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { firecrackerJailer, kubernetesOptions, memoryMb, parseLabels, sandboxMemory, sandboxProviderName, startSandboxBackend } from "../src/sandbox-backend";

const input = { image: "gustwork-sandbox:local", proxyPort: 3128, open: false };

describe("GUSTWORK_SANDBOX_PROVIDER", () => {
  it("defaults to docker and rejects names it does not know", () => {
    expect(sandboxProviderName({})).toBe("docker");
    expect(sandboxProviderName({ GUSTWORK_SANDBOX_PROVIDER: "kubernetes" })).toBe("kubernetes");
    expect(sandboxProviderName({ GUSTWORK_SANDBOX_PROVIDER: "firecracker" })).toBe("firecracker");
    expect(() => sandboxProviderName({ GUSTWORK_SANDBOX_PROVIDER: "k8s" })).toThrow(/docker, kubernetes, firecracker/);
  });

  it("reads memory sizes and label lists", () => {
    expect(["8g", "512m", "2048Mi", "1.5G"].map(memoryMb)).toEqual([8192, 512, 2048, 1536]);
    expect(() => memoryMb("lots")).toThrow(/GUSTWORK_SANDBOX_MEMORY/);
    // A bare number is bytes to Docker and Kubernetes: refused for every provider rather than read three ways.
    expect(() => memoryMb("2048")).toThrow(/GUSTWORK_SANDBOX_MEMORY/);
    expect(() => sandboxMemory({ GUSTWORK_SANDBOX_MEMORY: "4096" })).toThrow(/needs a unit/);
    expect(() => kubernetesOptions({ GUSTWORK_SANDBOX_MEMORY: "4096" }, input)).toThrow(/needs a unit/);
    expect([sandboxMemory({}), sandboxMemory({ GUSTWORK_SANDBOX_MEMORY: "4Gi" })]).toEqual(["8g", "4Gi"]);
    expect(parseLabels("app.kubernetes.io/name=gustwork, app.kubernetes.io/component=worker")).toEqual({ "app.kubernetes.io/name": "gustwork", "app.kubernetes.io/component": "worker" });
    expect(() => parseLabels("oops")).toThrow(/key=value/);
  });
});

describe("Docker settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "gustwork-docker-"));
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts sandboxes on a host with 2 CPUs when GUSTWORK_SANDBOX_CPUS is not set (gustwork#369)", async () => {
    const calls = join(dir, "calls");
    writeFileSync(join(dir, "docker"), `#!/bin/sh\necho "$*" >>"${calls}"\ncase "$1" in info) echo 2 ;; network) echo true ;; *) echo 172.20.0.2 ;; esac\n`);
    chmodSync(join(dir, "docker"), 0o755);
    vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH}`);
    for (const env of [{}, { GUSTWORK_SANDBOX_CPUS: "1" }]) await (await startSandboxBackend({ GUSTWORK_WORKER_CONTAINER: "worker", ...env }, input)).provider.create({});
    const started = readFileSync(calls, "utf8").split("\n").filter((call) => call.startsWith("run "));
    expect(started.map((call) => / --cpus (\S+)/.exec(call)?.[1])).toEqual(["2", "1"]);
  });
});

describe("Kubernetes settings", () => {
  it("has working defaults outside a cluster, without snapshots", () => {
    const o = kubernetesOptions({ GUSTWORK_K8S_PROXY_HOST: "192.168.65.254" }, input);
    expect(o).toMatchObject({ namespace: "gustwork-sandboxes", proxyHost: "192.168.65.254", proxyPort: 3128, networkPolicy: "manage", verifyEgress: true, cpus: 4, memory: "8g", startTimeoutMs: 300_000 });
    expect([o.workers, o.snapshots, o.runtimeClass]).toEqual([undefined, undefined, undefined]);
  });

  it("reads what the Helm chart sets on an in-cluster worker", () => {
    const o = kubernetesOptions(
      {
        POD_IP: "10.244.1.7",
        POD_NAMESPACE: "gustwork",
        GUSTWORK_K8S_NAMESPACE: "agents",
        GUSTWORK_K8S_WORKER_SELECTOR: "app.kubernetes.io/component=worker",
        GUSTWORK_K8S_NETWORK_POLICY: "external",
        GUSTWORK_K8S_RUNTIME_CLASS: "gvisor",
        GUSTWORK_K8S_POD_SPEC: '{"nodeSelector":{"pool":"sandboxes"}}',
        GUSTWORK_K8S_SNAPSHOT_REPOSITORY: "registry.internal/gustwork/snapshots",
        GUSTWORK_K8S_REGISTRY_AUTH_FILE: "/etc/gustwork/registry/.dockerconfigjson",
        GUSTWORK_K8S_REGISTRY_INSECURE: "registry.internal",
        GUSTWORK_SANDBOX_CPUS: "2",
        GUSTWORK_SANDBOX_MEMORY: "4g",
      },
      input,
      () => JSON.stringify({ auths: { "registry.internal": { auth: Buffer.from("bot:secret").toString("base64") } } }),
    );
    expect(o).toMatchObject({
      namespace: "agents",
      proxyHost: "10.244.1.7",
      workers: { namespace: "gustwork", labels: { "app.kubernetes.io/component": "worker" } },
      networkPolicy: "external",
      runtimeClass: "gvisor",
      podSpec: { nodeSelector: { pool: "sandboxes" } },
      cpus: 2,
      memory: "4g",
    });
    expect(o.snapshots).toMatchObject({ repository: "registry.internal/gustwork/snapshots", insecure: ["registry.internal"] });
    expect(o.snapshots!.credentials("registry.internal")).toEqual({ username: "bot", password: "secret" });
    expect(o.snapshots!.credentials("docker.io")).toBeUndefined();
  });

  it("offers the registry username and password to the snapshot registry only", () => {
    const o = kubernetesOptions({ GUSTWORK_K8S_SNAPSHOT_REPOSITORY: "registry.internal/gustwork/snapshots", GUSTWORK_K8S_REGISTRY_USERNAME: "bot", GUSTWORK_K8S_REGISTRY_PASSWORD: "secret" }, input);
    expect(o.snapshots!.credentials("registry.internal")).toEqual({ username: "bot", password: "secret" });
    // An environment image on Docker Hub: its 401 challenge must not be answered with the internal registry's password.
    expect(o.snapshots!.credentials("docker.io")).toBeUndefined();
    expect(o.snapshots!.credentials("ghcr.io")).toBeUndefined();
  });

  it("rejects settings it cannot use", () => {
    expect(() => kubernetesOptions({ GUSTWORK_K8S_POD_SPEC: "nodeSelector: x" }, input)).toThrow(/JSON object/);
    expect(() => kubernetesOptions({ GUSTWORK_K8S_NETWORK_POLICY: "none" }, input)).toThrow(/manage/);
    expect(() => kubernetesOptions({ GUSTWORK_K8S_ISOLATION: "strong" }, input)).toThrow(/GUSTWORK_K8S_ISOLATION/);
    expect(() => kubernetesOptions({ GUSTWORK_SANDBOX_CPUS: "many" }, input)).toThrow(/GUSTWORK_SANDBOX_CPUS/);
  });
});

describe("Firecracker jailer settings", () => {
  it("is off unless GUSTWORK_FIRECRACKER_JAILER names the binary", () => {
    expect(firecrackerJailer({})).toBeUndefined();
    expect(firecrackerJailer({ GUSTWORK_FIRECRACKER_JAILER: "off" })).toBeUndefined();
    expect(firecrackerJailer({ GUSTWORK_FIRECRACKER_JAILER: "jailer" })).toEqual({ bin: "jailer", uidBase: 200_000, cgroupVersion: 2 });
    expect(firecrackerJailer({ GUSTWORK_FIRECRACKER_JAILER: "/usr/local/bin/jailer", GUSTWORK_FIRECRACKER_JAILER_UID_BASE: "300000", GUSTWORK_FIRECRACKER_CGROUP_VERSION: "1" })).toEqual({
      bin: "/usr/local/bin/jailer",
      uidBase: 300_000,
      cgroupVersion: 1,
    });
  });

  it("rejects a uid range among the host's own users, and a cgroup version there is not", () => {
    expect(() => firecrackerJailer({ GUSTWORK_FIRECRACKER_JAILER: "jailer", GUSTWORK_FIRECRACKER_JAILER_UID_BASE: "0" })).toThrow(/GUSTWORK_FIRECRACKER_JAILER_UID_BASE/);
    expect(() => firecrackerJailer({ GUSTWORK_FIRECRACKER_JAILER: "jailer", GUSTWORK_FIRECRACKER_JAILER_UID_BASE: "500" })).toThrow(/at least 1000/);
    expect(() => firecrackerJailer({ GUSTWORK_FIRECRACKER_JAILER: "jailer", GUSTWORK_FIRECRACKER_CGROUP_VERSION: "3" })).toThrow(/must be 1 or 2/);
  });
});
