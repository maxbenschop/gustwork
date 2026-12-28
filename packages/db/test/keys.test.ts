/**
 * HALL-53: a data key per organization (envelope encryption). On PGlite with the real migrations;
 * the key management service is an in-memory stand-in for Vault's transit engine.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { encryptSecret } from "../src/crypto";
import {
  localMasterKey,
  openSecret,
  reencryptSecrets,
  rotateOrganizationKey,
  sealSecret,
  SECRET_COLUMNS,
  secretKeyVersion,
  setMasterKey,
  vaultTransitMasterKey,
} from "../src/keys";
import { deleteOrganization } from "../src/operations";
import * as s from "../src/schema";
import { scopedDb } from "../src/tenancy";
import { migratedPglite, pglitePool, pgliteSystemDb } from "../src/testing";
import type { Db } from "../src/index";

/** Vault's transit engine, as far as Gustwork uses it: named keys, encrypt, decrypt, delete. */
function fakeTransit() {
  const keys = new Map<string, { key: Buffer; deletable: boolean }>();
  const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const [, , , op, name, sub] = url.pathname.split("/"); // /v1/transit/<op>/<name>[/<sub>]
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if ((init?.headers as Record<string, string>)["x-vault-token"] !== "root") return json(403, { errors: ["permission denied"] });
    const k = keys.get(name!);
    if (op === "keys" && init?.method === "POST" && !sub) {
      if (!k) keys.set(name!, { key: randomBytes(32), deletable: false });
      return json(204);
    }
    if (!k) {
      // As Vault answers a missing transit key: 404 on read, 400 everywhere else.
      if (op === "keys" && init?.method === "GET" && !sub) return json(404, { errors: [] });
      if (op === "keys" && sub === "config") return json(400, { errors: [`no existing key named ${name} could be found`] });
      if (op === "keys" && init?.method === "DELETE") return json(400, { errors: ["could not delete key; not found"] });
      return json(400, { errors: ["encryption key not found"] });
    }
    if (op === "keys" && init?.method === "GET" && !sub) return json(200, { data: { name, deletion_allowed: k.deletable } });
    if (op === "keys" && sub === "config") return (k.deletable = body.deletion_allowed === true), json(204);
    if (op === "keys" && init?.method === "DELETE") {
      if (!k.deletable) return json(400, { errors: ["deletion is not allowed for this key"] });
      keys.delete(name!);
      return json(204);
    }
    if (op === "encrypt") {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", k.key, iv);
      const enc = Buffer.concat([c.update(Buffer.from(String(body.plaintext), "base64")), c.final()]);
      return json(200, { data: { ciphertext: `vault:v1:${Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64")}` } });
    }
    if (op === "decrypt") {
      const buf = Buffer.from(String(body.ciphertext).replace(/^vault:v1:/, ""), "base64");
      const d = createDecipheriv("aes-256-gcm", k.key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return json(200, { data: { plaintext: Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("base64") } });
    }
    return json(404);
  };
  return { keys, fetch, master: vaultTransitMasterKey({ url: "https://vault.test/v1/transit", token: "root", fetch: fetch as typeof globalThis.fetch }) };
}

async function failsWith(p: PromiseLike<unknown>, re?: RegExp) {
  const err = await Promise.resolve(p).then(() => null, (e: unknown) => e as Error);
  expect(err, "expected a failure").not.toBeNull();
  if (re) expect(`${err!.message} ${(err as Error & { cause?: Error }).cause?.message ?? ""}`).toMatch(re);
}

let pg: PGlite;
let system: Db;
const scoped = (org: string) => scopedDb(pglitePool(pg), () => org);
const org = async (name: string) => (await system.insert(s.organizations).values({ name, slug: name.toLowerCase() }).returning())[0]!.id;

beforeAll(async () => {
  process.env.GUSTWORK_SECRET_KEY = randomBytes(32).toString("base64");
  pg = await migratedPglite();
  system = pgliteSystemDb(pg);
});
beforeEach(() => {
  process.env.GUSTWORK_ORGANIZATION_KEYS = "1";
});
afterEach(() => {
  setMasterKey(null);
  delete process.env.GUSTWORK_ORGANIZATION_KEYS;
});
afterAll(() => pg.close());

describe("organization data keys", () => {
  it("encrypts with the organization's own key and records its version", async () => {
    const a = await org("Alpha");
    const sealed = await sealSecret(scoped(a), a, "sk-alpha");
    expect(sealed).toMatch(/^k1:/);
    expect(sealed).not.toContain("sk-alpha");
    expect(secretKeyVersion(sealed)).toBe(1);
    expect(await openSecret(scoped(a), a, sealed)).toBe("sk-alpha");
    const [key] = await system.select().from(s.organizationKeys).where(eq(s.organizationKeys.organizationId, a));
    expect(key).toMatchObject({ version: 1, masterKey: expect.stringMatching(/^local:/) });
    expect(key!.wrappedKey).not.toBe("");
  });

  it("a secret of organization A can't be decrypted with organization B's data key", async () => {
    const a = await org("Bravo");
    const b = await org("Charlie");
    const sealed = await sealSecret(scoped(a), a, "sk-bravo");
    await sealSecret(scoped(b), b, "sk-charlie"); // B has a key with the same version number
    // Even with every key visible (the system handle), B's key doesn't open A's secret.
    await failsWith(openSecret(system, b, sealed), /^A stored secret can't be decrypted: it was changed after it was saved, or belongs to another organization\. Enter it again\. $/);
    // And B's own handle can't read A's key at all.
    await failsWith(openSecret(scoped(b), a, sealed), /no data key/);
    expect(await openSecret(system, a, sealed)).toBe("sk-bravo");
  });

  it("the app can add and read keys, but not change or delete them", async () => {
    const a = await org("Delta");
    await sealSecret(scoped(a), a, "x");
    await failsWith(scoped(a).delete(s.organizationKeys).where(eq(s.organizationKeys.organizationId, a)), /permission denied/);
    await failsWith(scoped(a).update(s.organizationKeys).set({ wrappedKey: "x" }).where(eq(s.organizationKeys.organizationId, a)), /permission denied/);
  });

  it("every column ending in _enc is a SECRET_COLUMN", () => {
    const schema = readFileSync(resolve(import.meta.dirname, "../src/schema.ts"), "utf8");
    const tables = [...schema.matchAll(/pgTable\(\s*"(\w+)"/g)].map((m) => ({ name: m[1]!, at: m.index }));
    const listed = new Set(SECRET_COLUMNS.map((c) => `${c.table}.${c.column}`));
    for (const m of schema.matchAll(/text\("(\w+_enc)"\)/g)) {
      const table = tables.filter((t) => t.at < m.index).at(-1)!.name;
      expect(listed, `${table}.${m[1]} holds a secret: add it to SECRET_COLUMNS in keys.ts`).toContain(`${table}.${m[1]}`);
    }
  });
});

describe("upgrading an install", () => {
  it("reads secrets stored before data keys, then re-encrypts them without anyone re-entering them", async () => {
    const a = await org("Echo");
    const legacy = encryptSecret("sk-echo"); // what an existing install has stored
    const [p] = await system.insert(s.providers).values({ organizationId: a, name: "Echo", protocol: "anthropic", baseUrl: "https://echo.example", apiKeyEnc: legacy }).returning();
    const [m] = await system.insert(s.mcpServers).values({ organizationId: a, name: "echo", url: "https://echo.example/mcp", authorizationEnc: encryptSecret("Bearer echo") }).returning();
    expect(await openSecret(scoped(a), a, legacy)).toBe("sk-echo");

    expect(await reencryptSecrets(system, { organizationId: a })).toBe(2);
    const [after] = await system.select().from(s.providers).where(eq(s.providers.id, p!.id));
    expect(secretKeyVersion(after!.apiKeyEnc!)).toBe(1);
    expect(await openSecret(scoped(a), a, after!.apiKeyEnc!)).toBe("sk-echo");
    const [tool] = await system.select().from(s.mcpServers).where(eq(s.mcpServers.id, m!.id));
    expect(await openSecret(scoped(a), a, tool!.authorizationEnc!)).toBe("Bearer echo");
    // Running it again changes nothing.
    expect(await reencryptSecrets(system, { organizationId: a })).toBe(0);
  });

  it("keeps writing the old format while data keys are off, so the previous release can still read it", async () => {
    delete process.env.GUSTWORK_ORGANIZATION_KEYS;
    const a = await org("Foxtrot");
    const sealed = await sealSecret(scoped(a), a, "sk-fox");
    expect(secretKeyVersion(sealed)).toBeNull();
    expect(await openSecret(scoped(a), a, sealed)).toBe("sk-fox");
    expect(await reencryptSecrets(system)).toBe(0);
  });

  it("rotates an organization's key: new version, everything re-encrypted, the old one retired", async () => {
    const a = await org("Golf");
    const [p] = await system.insert(s.providers).values({ organizationId: a, name: "Golf", protocol: "openai", baseUrl: "https://golf.example", apiKeyEnc: await sealSecret(system, a, "sk-golf") }).returning();
    expect(await rotateOrganizationKey(system, a)).toBe(1);
    const [after] = await system.select().from(s.providers).where(eq(s.providers.id, p!.id));
    expect(secretKeyVersion(after!.apiKeyEnc!)).toBe(2);
    expect(await openSecret(scoped(a), a, after!.apiKeyEnc!)).toBe("sk-golf");
    const keys = await system.select().from(s.organizationKeys).where(eq(s.organizationKeys.organizationId, a));
    expect(keys.map((k) => [k.version, k.retiredAt !== null]).sort()).toEqual([[1, true], [2, false]]);
  });
});

describe("with a key management service", () => {
  it("wraps each organization's data key with that organization's own key there", async () => {
    const kms = fakeTransit();
    setMasterKey(kms.master);
    const a = await org("Hotel");
    const sealed = await sealSecret(scoped(a), a, "sk-hotel");
    expect(kms.keys.has(`gustwork-org-${a}`)).toBe(true);
    const [key] = await system.select().from(s.organizationKeys).where(eq(s.organizationKeys.organizationId, a));
    expect(key).toMatchObject({ masterKey: "vault-transit", wrappedKey: expect.stringMatching(/^vault:v1:/) });
    // GUSTWORK_SECRET_KEY and the database alone can't unwrap it.
    await failsWith(localMasterKey().unwrap(a, key!.wrappedKey));
    expect(await openSecret(scoped(a), a, sealed)).toBe("sk-hotel");
  });

  it("after an organization's key is destroyed, its secrets can't be decrypted from a database copy", async () => {
    const kms = fakeTransit();
    setMasterKey(kms.master);
    const a = await org("India");
    const b = await org("Juliett");
    await system.insert(s.providers).values({ organizationId: a, name: "India", protocol: "anthropic", baseUrl: "https://india.example", apiKeyEnc: await sealSecret(scoped(a), a, "sk-india") });
    await system.insert(s.providers).values({ organizationId: b, name: "Juliett", protocol: "anthropic", baseUrl: "https://juliett.example", apiKeyEnc: await sealSecret(scoped(b), b, "sk-juliett") });

    // A backup taken before the deletion.
    const backup = new PGlite({ loadDataDir: await pg.dumpDataDir("none"), extensions: { pg_trgm } });
    const copy = pgliteSystemDb(backup);

    expect(await deleteOrganization(system, a)).toBe(true);
    expect(kms.keys.has(`gustwork-org-${a}`)).toBe(false);
    expect(await system.select().from(s.organizationKeys).where(eq(s.organizationKeys.organizationId, a))).toEqual([]);

    // The copy still has the wrapped key and the ciphertext, but nothing can unwrap the key any more.
    const [old] = await copy.select().from(s.providers).where(eq(s.providers.organizationId, a));
    expect(old!.apiKeyEnc).toMatch(/^k1:/);
    await failsWith(openSecret(copy, a, old!.apiKeyEnc!), /answered 400 .*not found/);
    // The other organization in the same copy is untouched.
    const [other] = await copy.select().from(s.providers).where(eq(s.providers.organizationId, b));
    expect(await openSecret(copy, b, other!.apiKeyEnc!)).toBe("sk-juliett");
    await backup.close();
  });

  it("finishes deleting an organization whose transit key is already gone", async () => {
    // A purge that rolled back after deleting the transit key leaves the rows behind; the next one must succeed.
    const kms = fakeTransit();
    setMasterKey(kms.master);
    const a = await org("Kilo");
    await sealSecret(scoped(a), a, "sk-kilo");
    await kms.master.destroy(a);
    expect(kms.keys.has(`gustwork-org-${a}`)).toBe(false);
    expect(await system.select().from(s.organizationKeys).where(eq(s.organizationKeys.organizationId, a))).toHaveLength(1);

    expect(await deleteOrganization(system, a)).toBe(true);
    expect(await system.select().from(s.organizationKeys).where(eq(s.organizationKeys.organizationId, a))).toEqual([]);
    // And destroying again is a no-op.
    await kms.master.destroy(a);
  });

  it("still fails the purge when the key management service refuses the deletion", async () => {
    const kms = fakeTransit();
    setMasterKey(kms.master);
    const a = await org("Lima");
    await sealSecret(scoped(a), a, "sk-lima");
    const refusing = vaultTransitMasterKey({
      url: "https://vault.test/v1/transit",
      token: "root",
      fetch: (async (input: string | URL | Request, init?: RequestInit) =>
        init?.method === "DELETE" ? new Response(JSON.stringify({ errors: ["permission denied"] }), { status: 403 }) : kms.fetch(input, init)) as typeof globalThis.fetch,
    });
    setMasterKey(refusing);
    await failsWith(deleteOrganization(system, a), /answered 403 to DELETE/);
    expect(await system.select().from(s.organizationKeys).where(eq(s.organizationKeys.organizationId, a))).toHaveLength(1);
  });

  it("names the key management service's answer when it refuses", async () => {
    const kms = fakeTransit();
    const wrong = vaultTransitMasterKey({ url: "https://vault.test/v1/transit/", token: "nope", fetch: kms.fetch as typeof globalThis.fetch });
    await failsWith(wrong.wrap("00000000-0000-0000-0000-000000000000", randomBytes(32)), /answered 403 to POST keys\/gustwork-org-/);
  });
});
