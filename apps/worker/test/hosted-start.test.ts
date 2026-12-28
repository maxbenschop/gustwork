import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Starts the real worker (HALL-51): on hosted it must stop before it touches the database, the
 * queue or a sandbox provider when its sandboxes would share a kernel between organizations.
 */
const workerDir = resolve(import.meta.dirname, "..");

function startWorker(env: Record<string, string>) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: workerDir,
    // Nothing from this machine's own .env or shell: no database, no GitHub, no provider settings.
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
}

const hosted = { GUSTWORK_HOSTED: "1", GUSTWORK_HOSTED_DOMAIN: "gustwork.test", GUSTWORK_KMS_URL: "https://vault.test/v1/transit", GUSTWORK_KMS_TOKEN: "t" };

describe("a hosted worker", () => {
  it("exits with a clear message when GUSTWORK_SANDBOX_PROVIDER=docker", () => {
    const r = startWorker({ ...hosted, GUSTWORK_SANDBOX_PROVIDER: "docker" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("[worker] GUSTWORK_HOSTED=1 refuses to start: GUSTWORK_SANDBOX_PROVIDER is docker");
    expect(r.stderr).toContain("Use firecracker, or kubernetes with a sandboxed RuntimeClass");
  }, 90_000);

  it("exits the same way when no provider is named, since that means Docker", () => {
    const r = startWorker(hosted);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("GUSTWORK_SANDBOX_PROVIDER is not set, which means docker");
  }, 90_000);

  it("exits for Firecracker without the jailer and for the install-wide Slack token, one line each", () => {
    const r = startWorker({ ...hosted, GUSTWORK_SANDBOX_PROVIDER: "firecracker", GUSTWORK_SLACK_BOT_TOKEN: "xoxb-shared" });
    expect(r.status).toBe(1);
    const lines = r.stderr.split("\n").filter((l) => l.startsWith("[worker] GUSTWORK_HOSTED=1 refuses to start:"));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("GUSTWORK_SLACK_BOT_TOKEN is set");
    expect(lines[1]).toContain("GUSTWORK_FIRECRACKER_JAILER is not set");
  }, 90_000);
});
