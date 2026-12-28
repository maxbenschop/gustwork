/**
 * `gustwork upgrade` and `gustwork install --version`, for real, with stand-ins for `docker` and `curl`
 * (server.ts). The old release keeps running until the new one is ready to replace it, and a move that
 * fails leaves no trace (gustwork#421, gustwork#430).
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { calls, dir, env, forgetCalls, INSTALL, run, SCRIPT, SECRETS, tmp } from "./server";

describe("moving to another release", () => {
  const OURS = ["web", "worker", "sandbox"].map((n) => `ghcr.io/maxbenschop/gustwork-${n}`);
  const of = (...versions: string[]) => versions.flatMap((v) => OURS.map((i) => `${i}:${v}`)).join(" ");
  const COMPOSE_IMAGES = `${of("{v}")} postgres:17 caddy:2`;
  const files = () => Object.fromEntries(["docker-compose.yml", "compose.server.yml", "gustwork", ".env"].map((f) => [f, readFileSync(join(dir, f), "utf8")]));
  /** The installer outside a checkout, as on a server: it downloads its files. */
  let copy: string;

  beforeEach(() => {
    copy = join(tmp, "install.sh");
    writeFileSync(copy, readFileSync(SCRIPT));
    expect(run(copy, [...INSTALL, "--version", "0.1.0"]).code).toBe(0);
    // The stub's download is no script: what is installed must run.
    writeFileSync(join(dir, "gustwork"), readFileSync(SCRIPT), { mode: 0o755 });
    forgetCalls();
  });

  it.each([
    ["upgrade", ["upgrade", "0.2.0"]],
    ["install --version", ["install", "--yes", "--version", "0.2.0"]],
  ])("%s runs the new release's migrations while the old one serves, and only then replaces it", (_name, args) => {
    const r = run(join(dir, "gustwork"), args);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const log = calls();
    const order = ["pg_dump", "/releases/download/v0.2.0/docker-compose.yml", "pull --quiet", "run --rm --no-deps -T migrate", "up -d --wait"].map((s) => log.indexOf(s));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(env().GUSTWORK_VERSION).toBe("0.2.0");
    expect(readdirSync(dir)).not.toContain(".previous-release");
  });

  it("leaves a stopped install's migrations to its start: there is no database to run them on", () => {
    expect(run(join(dir, "gustwork"), ["upgrade", "0.2.0"], { STOPPED: "1" }).code).toBe(0);
    expect(calls()).not.toContain("migrate");
    expect(calls()).toContain("up -d --wait");
  });

  it.each([
    ["a migration fails", ["upgrade", "0.2.0"], { MIGRATE: "fail" }, "Migration 0042_teams failed and was rolled back"],
    ["a migration fails", ["install", "--yes", "--version", "0.2.0"], { MIGRATE: "fail" }, "Gustwork keeps running as it was"],
    ["the images can't be pulled", ["upgrade", "0.2.0"], { PULL: "fail" }, "Could not pull the images"],
    ["the release doesn't exist", ["upgrade", "9.9.9"], {}, "Could not download docker-compose.yml for release 9.9.9 from"],
    ["the release doesn't exist", ["install", "--yes", "--version", "9.9.9"], {}, "Could not download docker-compose.yml for release 9.9.9 from"],
    ["the connection to the server drops", ["upgrade", "0.2.0"], { AT_PULL: "HUP" }, ""],
  ])("goes back to the old release when %s (%j)", (_when, args, how, message) => {
    const before = files();
    const r = run(join(dir, "gustwork"), args, how);
    expect(r.code).toBeGreaterThan(0);
    expect(r.err).toContain(message);
    expect(r.err).toContain("This install is back on the release it had.");
    expect(files()).toEqual(before);
    expect(calls()).not.toContain("up -d");
    expect(readdirSync(dir).sort()).toEqual([".env", "backups", "caddy", "compose.server.yml", "docker-compose.yml", "gustwork"]);

    // Nothing asks for the other release again.
    forgetCalls();
    expect(run(join(dir, "gustwork"), ["install", "--yes"]).code).toBe(0);
    expect(calls()).not.toContain("/releases/");
    expect(env().GUSTWORK_VERSION).toBe("0.1.0");
  });

  it("finishes going back after the server went down halfway", () => {
    const before = files();
    expect(run(join(dir, "gustwork"), ["upgrade", "0.2.0"], { AT_PULL: "KILL" }).code).toBeNull();
    expect(env().GUSTWORK_VERSION).toBe("0.2.0");
    // What the stub downloaded as `gustwork` is no script; the real one would have replaced itself.
    const r = run(copy, ["install", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("The last move to another release was cut off. Going on from the release that is running.");
    expect(files()).toEqual(before);
    expect(readdirSync(dir)).not.toContain(".previous-release");
  });

  it("a mistyped version on a first install is not remembered, and the secrets it made are kept", () => {
    rmSync(dir, { recursive: true });
    expect(run(copy, [...INSTALL, "--version", "9.9.9"]).code).toBe(1);
    const first = env();
    expect(first).not.toHaveProperty("GUSTWORK_VERSION");
    expect(existsSync(join(dir, "docker-compose.yml"))).toBe(false);
    const again = run(copy, INSTALL);
    expect(again.err).toBe("");
    expect(again.code).toBe(0);
    for (const k of SECRETS) expect(env()[k], k).toBe(first[k]);
    expect(calls()).toContain("/releases/latest/download/docker-compose.yml");
  });

  it("says how to go back when the new release doesn't start", () => {
    const r = run(join(dir, "gustwork"), ["upgrade", "0.2.0"], { UP: "fail", COMPOSE_IMAGES });
    expect(r.code).toBe(1);
    expect(r.err).toContain("The last log lines of web:\nthe log of web");
    expect(r.err).toContain(`To go back to the release you had: \`${dir}/gustwork upgrade 0.1.0\`.`);
  });

  it("removes the images of releases before the previous one, and nothing else (gustwork#431)", () => {
    const [web, worker, sandbox] = OURS;
    const r = run(join(dir, "gustwork"), ["upgrade", "0.2.0"], {
      COMPOSE_IMAGES,
      // 0.10.0 is the next release, pulled ahead of its upgrade.
      IMAGES_HERE: `${of("0.0.8", "0.0.9-rc.2", "0.1.0", "0.2.0-rc.10", "0.2.0", "0.10.0-rc.1", "0.10.0")} ${web}:latest ${web}:<none> ${sandbox}:0.0.7 ${sandbox}:0.0.6-python postgres:16.4.0 someone/else:0.0.8`,
      // One that an environment names, and one that a running sandbox uses.
      ENVIRONMENT_IMAGES: `${sandbox}:0.0.8 python:3.13`,
      IMAGES_USED: `${sandbox}:0.0.7`,
    });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const removed = calls().split("\n").filter((l) => l.startsWith("docker image rm ")).map((l) => l.slice("docker image rm ".length));
    const old = [`${sandbox}:0.0.7`, `${sandbox}:0.0.9-rc.2`, `${web}:0.0.8`, `${web}:0.0.9-rc.2`, `${worker}:0.0.8`, `${worker}:0.0.9-rc.2`];
    expect(removed.sort()).toEqual([...old, ...of("0.2.0-rc.10").split(" ")].sort());
    expect(r.out).toContain("Removed 8 images of older releases.");
  });

  it.each([
    ["the new release doesn't answer", ["upgrade", "0.2.0"], { OPENS: "no", GUSTWORK_URL_ATTEMPTS: "1" }],
    ["nothing moved", ["upgrade", "0.1.0"], {}],
    ["install only changes settings", ["install", "--yes"], {}],
  ])("removes no images when %s", (_when, args, how) => {
    run(join(dir, "gustwork"), args, { COMPOSE_IMAGES, IMAGES_HERE: of("0.0.9", "0.1.0", "0.2.0"), ...how });
    expect(calls()).toContain("up -d --wait");
    expect(calls()).not.toContain("docker image rm");
  });
});
