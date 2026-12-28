/**
 * What the worker's reaper may see. A Docker host can run two installs (staging next to
 * production, the end-to-end suites next to a developer's own), and the reaper removes every
 * sandbox its install doesn't know as a running run. So an install's backend must list only the
 * sandboxes on its own network. `docker` here is a script that records how it was called.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listSandboxes, startDockerBackend } from "../src/index";

const RUN = "11111111-1111-4111-8111-111111111111";
const DOCKER = `#!/bin/sh
echo "$*" >> "$(dirname "$0")/calls.log"
case "$1 $2" in
  "network inspect") echo true ;;
  "inspect -f") echo 10.9.0.2 ;;
  "ps -a") printf '%s\\n' "aaa|${RUN}|gustwork-run||0a1b2c3d" "bbb|||1700000000|0a1b2c3d" "ccc|||1700000000|" ;;
esac
`;

let tmp: string;
let docker: string;
const psCalls = () =>
  readFileSync(join(tmp, "calls.log"), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("ps "));

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "gustwork-reaper-"));
  docker = join(tmp, "docker");
  writeFileSync(docker, DOCKER);
  chmodSync(docker, 0o755);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("listing sandboxes for the reaper", () => {
  it("a Docker backend lists only the sandboxes on its own network", async () => {
    const backend = await startDockerBackend({ image: "gustwork-sandbox:local", proxyPort: 3128, network: "staging-sandbox", workerContainer: "worker", docker });
    const found = await backend.list!();
    expect(found).toEqual([
      { id: "aaa", runId: RUN, idleSince: undefined, worker: "0a1b2c3d" },
      { id: "bbb", runId: undefined, idleSince: 1700000000, worker: "0a1b2c3d" },
      { id: "ccc", runId: undefined, idleSince: 1700000000, worker: undefined },
    ]);
    const [ps] = psCalls();
    expect(ps).toContain("--filter label=gustwork=sandbox");
    expect(ps).toContain("--filter network=staging-sandbox");
  });

  it("in open egress mode too: sandboxes are on the bridge as well, and still on the install's network", async () => {
    const backend = await startDockerBackend({ image: "gustwork-sandbox:local", proxyPort: 3128, network: "staging-sandbox", workerContainer: "worker", open: true, docker });
    await backend.list!();
    expect(psCalls()[0]).toContain("--filter network=staging-sandbox");
    expect(psCalls()[0]).not.toContain("network=bridge");
  });

  it("without a network, listSandboxes sees every Gustwork sandbox on the host", async () => {
    await listSandboxes(docker);
    expect(psCalls()[0]).toContain("--filter label=gustwork=sandbox");
    expect(psCalls()[0]).not.toContain("network=");
  });
});
