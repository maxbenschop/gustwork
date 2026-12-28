import { describe, it } from "vitest";
import { sandboxConformance } from "@gustwork/sandbox/conformance";
import { startKubernetesBackend } from "../src/index";

/**
 * Needs a cluster whose network plugin enforces NetworkPolicy, so it runs only when asked:
 *
 *   packages/sandbox-k8s/scripts/kind-up.sh
 *   GUSTWORK_CONFORMANCE=kubernetes GUSTWORK_K8S_PROXY_HOST=<address pods reach this machine at> \
 *     GUSTWORK_K8S_SNAPSHOT_REPOSITORY=localhost:5001/gustwork/snapshots pnpm --filter @gustwork/sandbox-k8s test
 *
 * See docs/deploy-kubernetes.md for the proxy address on Linux and macOS.
 */
const enabled = (process.env.GUSTWORK_CONFORMANCE ?? "").split(",").includes("kubernetes");
const image = process.env.GUSTWORK_CONFORMANCE_IMAGE ?? "node:26-bookworm-slim";
const namespace = process.env.GUSTWORK_K8S_NAMESPACE ?? "gustwork-conformance";
const repository = process.env.GUSTWORK_K8S_SNAPSHOT_REPOSITORY;

if (enabled) {
  sandboxConformance("kubernetes", {
    image,
    setup: ({ proxyPort }) =>
      startKubernetesBackend({
        namespace,
        image,
        proxyPort,
        proxyHost: process.env.GUSTWORK_K8S_PROXY_HOST ?? "",
        runtimeClass: process.env.GUSTWORK_K8S_RUNTIME_CLASS || undefined,
        snapshots: repository ? { repository } : undefined,
        // The two-organization test holds about ten idle Pods at once. At the default request of
        // 250m each, a kind cluster on a 2-CPU runner schedules four and leaves the rest Pending.
        cpuRequest: process.env.GUSTWORK_K8S_CPU_REQUEST ?? "50m",
        memoryRequest: process.env.GUSTWORK_K8S_MEMORY_REQUEST ?? "128Mi",
        log: (m) => console.log(m),
      }),
  });
} else {
  describe("sandbox conformance: kubernetes", () => it.skip("set GUSTWORK_CONFORMANCE=kubernetes to run against the current cluster", () => {}));
}
