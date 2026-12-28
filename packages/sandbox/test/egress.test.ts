import { describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSandboxNetwork } from "@gustwork/core";
import { dockerProblem, ensureInternalNetwork, exposeProxy, removeNetwork, SANDBOX_NETWORK } from "../src/egress";

describe("Docker failures the worker can't start without", () => {
  it("names a missing sandbox image and the command that gets it, on one line", () => {
    const stderr = "Unable to find image 'gustwork-sandbox:local' locally\ndocker: Error response from daemon: pull access denied for gustwork-sandbox, repository does not exist or may require 'docker login'.\n";
    const line = dockerProblem(stderr, "gustwork-sandbox:local");
    expect(line).toBe("The sandbox image gustwork-sandbox:local is not on this machine. Run `docker pull gustwork-sandbox:local` (or `pnpm sandbox:build` in a checkout). GUSTWORK_SANDBOX_IMAGE names the image.");
    expect(line).not.toContain("\n");
  });

  it("says Docker isn't running, or can't be reached by this user", () => {
    expect(dockerProblem("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?")).toMatch(/^Docker isn't running/);
    expect(dockerProblem("permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock")).toMatch(/docker group/);
  });

  it("leaves other failures to Docker's own text", () => {
    expect(dockerProblem("Error response from daemon: Conflict. The container name is already in use", "img")).toBeNull();
  });
});

describe("a sandbox network that is not internal", () => {
  /** A `docker` that reports every network as not internal. */
  function fakeDocker(): string {
    const dir = mkdtempSync(join(tmpdir(), "gustwork-egress-"));
    const bin = join(dir, "docker");
    writeFileSync(bin, "#!/bin/sh\necho false\n");
    chmodSync(bin, 0o755);
    return bin;
  }

  it("refuses a network the operator named with the same fix doctor gives, never removing it", async () => {
    const { problem, fix } = openSandboxNetwork("bridge");
    await expect(ensureInternalNetwork("bridge", fakeDocker())).rejects.toThrow(`${problem} ${fix}`);
    expect(fix).not.toContain("docker network rm");
  });

  it("tells you to remove and recreate Gustwork's own network", async () => {
    await expect(ensureInternalNetwork(SANDBOX_NETWORK, fakeDocker())).rejects.toThrow(/docker network rm gustwork-sandbox/);
  });
});

describe("a network made for one check", () => {
  /** A `docker` with one network, keeping its endpoints in a file; like Docker, `rm` refuses while there are any. */
  function fakeDocker(attached: string[], stuck = false) {
    const dir = mkdtempSync(join(tmpdir(), "gustwork-egress-"));
    const bin = join(dir, "docker");
    const state = join(dir, "endpoints");
    writeFileSync(state, attached.map((c) => `${c}\n`).join(""));
    writeFileSync(
      bin,
      `#!/bin/sh
state="${state}"
case "$1 $2" in
"network connect") echo "$4" >>"$state" ;;
"network inspect") [ -f "$state" ] || { echo "Error response from daemon: network $5 not found" >&2; exit 1; }; tr '\\n' ' ' <"$state" ;;
"network disconnect") ${stuck ? "exit 1" : 'grep -vx "$5" "$state" >"$state.new"; mv "$state.new" "$state"'} ;;
"network rm")
  [ -f "$state" ] || { echo "Error response from daemon: network $3 not found" >&2; exit 1; }
  [ -s "$state" ] && { echo "Error response from daemon: error while removing network: network $3 has active endpoints" >&2; exit 1; }
  rm "$state" ;;
"inspect -f") echo 172.20.0.2 ;;
esac
`,
    );
    chmodSync(bin, 0o755);
    return { bin, endpoints: () => readFileSync(state, "utf8").split("\n").filter(Boolean) };
  }

  it("goes away with the worker container still on it, which closing the proxy leaves connected", async () => {
    const { bin, endpoints } = fakeDocker([]);
    const exposed = await exposeProxy({ port: 13128, network: "check", relayImage: "img", container: "worker", bin });
    await exposed.close();
    expect(endpoints()).toEqual(["worker"]);
    expect(await removeNetwork("check", bin)).toBeNull();
    expect(endpoints).toThrow(/ENOENT/);
  });

  it("counts a network that is already gone as removed", async () => {
    const { bin } = fakeDocker([]);
    expect(await removeNetwork("check", bin)).toBeNull();
    expect(await removeNetwork("check", bin)).toBeNull();
  });

  it("returns Docker's reason instead of throwing when something stays attached", async () => {
    expect(await removeNetwork("check", fakeDocker(["worker"], true).bin)).toMatch(/has active endpoints/);
  });
});
