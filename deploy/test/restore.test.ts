/**
 * `gustwork restore`, for real, with stand-ins for `docker` and `curl` (server.ts): a backup of
 * `gustwork backup` back in place, on the same server or a new one (gustwork#428).
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it } from "vitest";
import { calls, dir, forgetCalls, gustwork, INSTALL, repoFile, run, SCRIPT, tmp } from "./server";

describe("gustwork restore", () => {
  const LAST_LINE = "-- PostgreSQL database dump complete";
  /** A backup from another server. */
  const backup = (sql = `create table runs ();\n\n${LAST_LINE}\n`) => {
    const file = join(tmp, "gustwork-20261226-031500.sql.gz");
    writeFileSync(file, gzipSync(sql));
    return file;
  };
  const statements = () => [...calls().matchAll(/ psql -U gustwork -q -v ON_ERROR_STOP=1 (.*)/g)].map((m) => m[1]!);
  const SWAP = "alter database gustwork rename to gustwork_before; alter database gustwork_restore rename to gustwork";
  const CLEAR = "-d postgres -c drop database if exists gustwork_restore with (force)";

  beforeEach(() => {
    expect(gustwork(...INSTALL).code).toBe(0);
    rmSync(join(tmp, "calls.log"));
  });

  it("loads the backup next to the database in use, then stops Gustwork, backs that one up and swaps them", () => {
    const file = backup();
    const r = gustwork("restore", file, "--yes");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(readFileSync(join(tmp, "loaded.sql"), "utf8")).toContain("create table runs ();");
    const log = calls();
    const order = ["create database gustwork_restore", "-1 -d gustwork_restore", "update runs set status = 'failed'", "stop web worker", "pg_dump -U gustwork gustwork", SWAP, "up -d --wait", "gustwork doctor"].map((s) => log.indexOf(s));
    expect(order.every((n) => n >= 0), String(order)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(r.out).toMatch(new RegExp(`Restored ${file}\\. The database from before is in ${dir}/backups/gustwork-\\S+\\.sql\\.gz\\.`));
    // Runs get the same explanation as after `pnpm gustwork restore`.
    const interrupted = /INTERRUPTED_ERROR = "(.+)"/.exec(repoFile("packages/db/src/backup.ts"))![1]!;
    expect(log).toContain(`update runs set status = 'failed', error = '${interrupted}', finished_at = now() where status = 'running'`);
  });

  it("changes nothing when the backup can't be loaded, and never stops Gustwork for it", () => {
    const r = run(SCRIPT, ["restore", backup(), "--yes"], { LOAD: "fail" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("No space left on device");
    expect(r.err).toContain("Nothing was changed, and Gustwork keeps running with the database it had.");
    expect(calls()).not.toMatch(/ stop | up -d |pg_dump/);
    expect(calls()).not.toContain(SWAP);
    expect(statements().at(-1)).toBe(CLEAR);
  });

  it("starts Gustwork again with the database it had when that one can't be backed up, or not be replaced", () => {
    for (const [fails, message] of [
      [{ PG_DUMP: "died" }, "The database backup failed or is incomplete, so nothing was changed."],
      [{ SWAP: "fail" }, "Nothing was changed, and Gustwork goes on with the database it had."],
    ] as const) {
      forgetCalls();
      const r = run(SCRIPT, ["restore", backup(), "--yes"], fails);
      expect(r.code).toBe(1);
      expect(r.err).toContain(message);
      expect(calls().includes(SWAP)).toBe("SWAP" in fails);
      expect(statements().at(-1)).toBe(CLEAR);
      expect(calls()).toContain("start web worker");
      expect(calls()).not.toContain(" up -d ");
    }
  });

  it("starts the database first on a server where it is stopped", () => {
    expect(run(SCRIPT, ["restore", backup(), "--yes"], { STOPPED: "1" }).code).toBe(0);
    expect(calls().indexOf("up -d --wait postgres")).toBeLessThan(calls().indexOf("create database gustwork_restore"));
  });

  it("refuses what isn't a complete backup, and doesn't go on without a yes", () => {
    const refused = (message: string, ...args: string[]) => {
      const r = gustwork("restore", ...args);
      expect(r.code).toBe(1);
      expect(r.err).toContain(message);
      expect(statements()).toEqual([]);
    };
    refused(`The newest one here is ${dir}/backups/gustwork-`);
    refused("Can't read /nowhere/backup.sql.gz", "/nowhere/backup.sql.gz", "--yes");
    refused("is not a complete backup", backup("create table runs ();\n"), "--yes");
    writeFileSync(join(tmp, "plain.sql"), `${LAST_LINE}\n`);
    refused("is not a complete backup", join(tmp, "plain.sql"), "--yes");
    refused("Pass --yes to restore without being asked.", backup());
  });
});
