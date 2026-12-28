import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tooManySandboxCpus } from "@gustwork/core";
import { startDockerBackend } from "../src/index";

/** The CPUs a sandbox asks Docker for (gustwork#369): Docker starts no container that asks for more than its host has. */

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "gustwork-cpus-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** A `docker` whose host has `cpus` CPUs, which refuses what asks for more in Docker's own words. */
function dockerHost(cpus: number, info = `echo ${cpus}`): string {
  const bin = join(tmp, `docker-${cpus}`);
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$*" >>"${tmp}/calls"
case "$1 $2" in
"network inspect") echo true ;;
"inspect -f") echo 172.20.0.2 ;;
"info --format") ${info} ;;
"run -d")
  while [ $# -gt 0 ]; do
    if [ "$1" = --cpus ] && [ "$2" -gt ${cpus} ]; then
      echo "docker: Error response from daemon: range of CPUs is from 0.01 to ${cpus}.00, as there are only ${cpus} CPUs available" >&2
      exit 125
    fi
    shift
  done
  echo 0123456789ab ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

/** Starts a sandbox as a worker with GUSTWORK_SANDBOX_CPUS=`cpus` does, and returns the CPUs it asked for. */
async function asked(docker: string, cpus?: number): Promise<string | undefined> {
  const backend = await startDockerBackend({ image: "gustwork-sandbox:local", proxyPort: 3128, workerContainer: "worker", docker, cpus });
  await backend.provider.create({});
  const run = readFileSync(join(tmp, "calls"), "utf8").split("\n").findLast((call) => call.startsWith("run "));
  return / --cpus (\S+)/.exec(run ?? "")?.[1];
}

describe("CPUs per sandbox on a Docker host", () => {
  it("is 4, or all the host has when that is less", async () => {
    expect(await asked(dockerHost(16))).toBe("4");
    expect(await asked(dockerHost(2))).toBe("2");
    expect(await asked(dockerHost(1))).toBe("1");
  });

  it("is what GUSTWORK_SANDBOX_CPUS says", async () => {
    expect(await asked(dockerHost(16), 8)).toBe("8");
    expect(await asked(dockerHost(2), 1)).toBe("1");
  });

  it("is 4 when Docker won't say what its host has", async () => {
    // A socket proxy that refuses `info`; and docker's own answer when it can't reach the daemon.
    expect(await asked(dockerHost(8, "echo 'Forbidden' >&2; exit 1"))).toBe("4");
    expect(await asked(dockerHost(8, "echo 0; exit 1"))).toBe("4");
  });

  it("fails with the setting's name and the host's CPUs when it asks for more than there are", async () => {
    const { problem, fix } = tooManySandboxCpus(8, 2);
    expect(problem).toMatch(/8 CPUs \(GUSTWORK_SANDBOX_CPUS\).*has 2\b/);
    await expect(asked(dockerHost(2), 8)).rejects.toThrow(`${problem} ${fix}`);
  });
});
