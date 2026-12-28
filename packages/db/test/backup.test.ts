import { describe, expect, it } from "vitest";
import { type Manifest, backupName, checkRestorable, compareVersions, keyFingerprint, libpqEnv, parseCounts, rowCountMismatches } from "../src/backup";

const manifest = (over: Partial<Manifest> = {}): Manifest => ({
  format: 1,
  gustworkVersion: "0.2.0",
  schemaLevel: 3,
  createdAt: "2026-12-02T00:00:00.000Z",
  postgresVersion: "17.2",
  dump: { file: "gustwork.dump", sha256: "x", bytes: 1 },
  secretKeyFingerprint: keyFingerprint("key-a"),
  rowCounts: { runs: 2 },
  ...over,
});
const here = { gustworkVersion: "0.2.0", schemaLevel: 3, secretKeyFingerprint: keyFingerprint("key-a") };

describe("compareVersions", () => {
  it("compares numerically, not as text", () => {
    expect(compareVersions("0.10.0", "0.9.3")).toBe(1);
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.1.0", "0.1.1")).toBe(-1);
    expect(compareVersions("0.2.0-rc.1", "0.2.0")).toBe(0);
  });
});

describe("checkRestorable", () => {
  it("accepts a backup from the same install", () => {
    expect(checkRestorable(manifest(), here)).toEqual({ ok: true, warnings: [], upgradeSchema: false });
  });

  it("refuses a dump from a newer Gustwork", () => {
    const r = checkRestorable(manifest({ gustworkVersion: "0.3.0" }), here);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/newer than this install \(0\.2\.0\)/);
  });

  it("refuses a dump from a newer schema", () => {
    expect(checkRestorable(manifest({ schemaLevel: 4 }), here).ok).toBe(false);
  });

  it("restores an older backup and asks for a schema upgrade", () => {
    expect(checkRestorable(manifest({ gustworkVersion: "0.1.0", schemaLevel: 1 }), here)).toMatchObject({ ok: true, upgradeSchema: true });
  });

  it("refuses an unknown manifest format", () => {
    expect(checkRestorable(manifest({ format: 2 }), here).ok).toBe(false);
  });

  it("refuses when GUSTWORK_SECRET_KEY differs, unless told to go ahead", () => {
    const other = { ...here, secretKeyFingerprint: keyFingerprint("key-b") };
    expect(checkRestorable(manifest(), other)).toMatchObject({ ok: false, reason: expect.stringContaining("not the key this backup was made with") });
    expect(checkRestorable(manifest(), { ...here, secretKeyFingerprint: null })).toMatchObject({ ok: false, reason: expect.stringContaining("not set") });
    // After a key rotation, the backup's key is still accepted as GUSTWORK_SECRET_KEY_PREVIOUS.
    expect(checkRestorable(manifest(), { ...other, otherKeyFingerprints: [manifest().secretKeyFingerprint!] })).toMatchObject({ ok: true, warnings: [expect.stringContaining("gustwork secrets rotate")] });
    const forced = checkRestorable(manifest(), other, { ignoreKeyMismatch: true });
    expect(forced).toMatchObject({ ok: true });
    expect(forced.ok && forced.warnings[0]).toMatch(/Re-enter every provider key/);
  });
});

describe("keyFingerprint", () => {
  it("tells keys apart without containing them", () => {
    const key = "q83vEjRWeJA=q83vEjRWeJA=q83vEjRWeJA=AAA=";
    expect(keyFingerprint(key)).toHaveLength(16);
    expect(keyFingerprint(key)).toBe(keyFingerprint(`${key}\n`));
    expect(keyFingerprint(key)).not.toBe(keyFingerprint("other"));
    expect(key).not.toContain(keyFingerprint(key)!);
    expect(keyFingerprint(undefined)).toBeNull();
  });
});

describe("row counts", () => {
  it("parses psql output and reports differences", () => {
    const actual = parseCounts("runs|2\nusers|5\n");
    expect(actual).toEqual({ runs: 2, users: 5 });
    expect(rowCountMismatches({ runs: 2, users: 6, plans: 1 }, actual)).toEqual(["users: 5 rows, expected 6", "plans: missing after restore"]);
  });
});

describe("libpqEnv", () => {
  const url = (query = "") => `postgres://gust%40work:p%2Fw@db.internal:6432/gustwork${query}`;
  const ssl = (query: string, env: Record<string, string> = {}, hasRootCert = false) =>
    Object.fromEntries(Object.entries(libpqEnv(url(query), env, hasRootCert)).filter(([k]) => k.startsWith("PGSSL")));

  it("takes the connection from the address", () => {
    expect(libpqEnv(url(), {}, false)).toEqual({ PGHOST: "db.internal", PGPORT: "6432", PGUSER: "gust@work", PGPASSWORD: "p/w", PGDATABASE: "gustwork" });
  });

  it("passes the certificate files on, as Cloud SQL's address names them (gustwork#462)", () => {
    expect(ssl("?uselibpqcompat=true&sslmode=verify-ca&sslrootcert=/etc/gustwork/ca/ca.crt", { NODE_EXTRA_CA_CERTS: "/other.pem" })).toEqual({ PGSSLMODE: "verify-ca", PGSSLROOTCERT: "/etc/gustwork/ca/ca.crt" });
    expect(ssl("?sslmode=require&sslcert=/c.crt&sslkey=/c.key")).toEqual({ PGSSLMODE: "require", PGSSLCERT: "/c.crt", PGSSLKEY: "/c.key" });
  });

  it("finds the authority where Gustwork does when the address names none", () => {
    expect(ssl("?sslmode=verify-full", { NODE_EXTRA_CA_CERTS: "/rds.pem" }, true)).toEqual({ PGSSLMODE: "verify-full", PGSSLROOTCERT: "/rds.pem" });
    expect(ssl("?sslmode=verify-full")).toEqual({ PGSSLMODE: "verify-full", PGSSLROOTCERT: "system" });
    // What someone set up for the Postgres tools stays as it is.
    expect(ssl("?sslmode=verify-full", {}, true)).toEqual({ PGSSLMODE: "verify-full" });
    expect(ssl("?sslmode=verify-full", { PGSSLROOTCERT: "/mine.pem", NODE_EXTRA_CA_CERTS: "/rds.pem" })).toEqual({ PGSSLMODE: "verify-full" });
    expect(ssl("?sslmode=verify-ca")).toEqual({ PGSSLMODE: "verify-ca" });
    expect(ssl("?sslmode=no-verify", { NODE_EXTRA_CA_CERTS: "/rds.pem" })).toEqual({ PGSSLMODE: "require" });
  });
});

it("names backups by time, safe for any filesystem", () => {
  expect(backupName(new Date("2026-12-02T21:16:36.964Z"))).toBe("gustwork-backup-2026-12-02T21-16-36Z");
});
