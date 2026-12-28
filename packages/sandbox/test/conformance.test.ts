import { execFileSync } from "node:child_process";
import { describe, it } from "vitest";
import { startDockerBackend } from "../src/index";
import { sandboxConformance } from "../src/conformance";

/**
 * Needs a Docker daemon, so it runs only when asked:
 * `GUSTWORK_CONFORMANCE=docker pnpm --filter @gustwork/sandbox test`.
 */
const enabled = (process.env.GUSTWORK_CONFORMANCE ?? "").split(",").includes("docker");
const image = process.env.GUSTWORK_CONFORMANCE_IMAGE ?? "node:26-bookworm-slim";
const network = "gustwork-sandbox-conformance";

if (enabled) {
  sandboxConformance("docker", {
    image,
    // Sandboxes share one internal network, and Docker cannot cut them off from each other without cutting off the proxy too.
    skip: ["sandbox-to-sandbox"],
    setup: async ({ proxyPort }) => {
      const backend = await startDockerBackend({ image, proxyPort, network });
      return {
        ...backend,
        close: async () => {
          await backend.close();
          execFileSync("docker", ["network", "rm", network], { stdio: "ignore" });
        },
      };
    },
  });
} else {
  describe("sandbox conformance: docker", () => it.skip("set GUSTWORK_CONFORMANCE=docker to run against the local Docker daemon", () => {}));
}
