/**
 * HALL-67: rotating keys on a running install, cloud key management services, and references to
 * external secret stores. On PGlite with the real migrations.
 */
import { randomBytes } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecret, encryptSecret } from "../src/crypto";
import { secretInputProblem, setSecretResolver, slackWebhookProblem } from "../src/external";
import { masterKey, openSecret, organizationKeyInfo, readStoredSecret, reencryptSecrets, rotateSecrets, rotationLeftovers, sealSecret, secretKeyVersion, secretsStatus, setMasterKey } from "../src/keys";
import * as s from "../src/schema";
import { hostedSettingProblems, scopedDb } from "../src/tenancy";
import { migratedPglite, pglitePool, pgliteSystemDb } from "../src/testing";
import type { Db } from "../src/index";

const K1 = randomBytes(32).toString("base64");
const K2 = randomBytes(32).toString("base64");
const SETTINGS = ["GUSTWORK_SECRET_KEY", "GUSTWORK_SECRET_KEY_NEXT", "GUSTWORK_SECRET_KEY_PREVIOUS", "GUSTWORK_ORGANIZATION_KEYS", "GUSTWORK_KMS_URL", "GUSTWORK_KMS_URL_PREVIOUS", "GUSTWORK_EXTERNAL_SECRETS", "GUSTWORK_HOSTED", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "VAULT_ADDR", "VAULT_TOKEN"];

let pg: PGlite;
let system: Db;
const scoped = (org: string) => scopedDb(pglitePool(pg), () => org);
const org = async (name: string) => (await system.insert(s.organizations).values({ name, slug: name.toLowerCase() }).returning())[0]!.id;
const provider = async (organizationId: string, apiKeyEnc: string) => (await system.insert(s.providers).values({ organizationId, name: "P", protocol: "anthropic", baseUrl: "https://p.example", apiKeyEnc }).returning())[0]!.id;
const stored = async (id: string) => (await system.select().from(s.providers).where(eq(s.providers.id, id)))[0]!.apiKeyEnc!;
/** A process that has just started with the settings as they are now: nothing cached. */
const restart = () => setMasterKey(null);

async function failsWith(p: PromiseLike<unknown>, re: RegExp) {
  const err = await Promise.resolve(p).then(() => null, (e: unknown) => e as Error);
  expect(err, "expected a failure").not.toBeNull();
  expect(err!.message).toMatch(re);
}

beforeAll(async () => {
  pg = await migratedPglite();
  system = pgliteSystemDb(pg);
});
beforeEach(async () => {
  for (const k of SETTINGS) delete process.env[k];
  process.env.GUSTWORK_SECRET_KEY = K1;
  process.env.GUSTWORK_ORGANIZATION_KEYS = "1";
  restart();
  setSecretResolver(null);
  // Each test is its own install.
  await system.delete(s.organizations);
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => pg.close());

describe("rotating GUSTWORK_SECRET_KEY", () => {
  it("step by step, with every secret readable at every step", async () => {
    const a = await org("Alpha");
    const id = await provider(a, await sealSecret(scoped(a), a, "sk-alpha"));
    const read = async () => openSecret(scoped(a), a, await stored(id));

    // 1. The new key is announced. Processes still write with the old one, and already read the new one.
    process.env.GUSTWORK_SECRET_KEY_NEXT = K2;
    restart();
    expect(await read()).toBe("sk-alpha");
    const cookie = encryptSecret("pending sign-in");
    process.env.GUSTWORK_SECRET_KEY = K2; // …what a process that restarted into step 2 writes
    const newer = encryptSecret("from a newer process");
    process.env.GUSTWORK_SECRET_KEY = K1;
    expect(decryptSecret(newer)).toBe("from a newer process");

    // 2. The keys swap places.
    process.env.GUSTWORK_SECRET_KEY = K2;
    delete process.env.GUSTWORK_SECRET_KEY_NEXT;
    process.env.GUSTWORK_SECRET_KEY_PREVIOUS = K1;
    restart();
    expect(await read()).toBe("sk-alpha");
    expect(decryptSecret(cookie)).toBe("pending sign-in");
    expect(rotationLeftovers(await secretsStatus(system))).toEqual([expect.stringMatching(/^1 data key is still wrapped by local:/)]);

    // 3. gustwork secrets rotate.
    const result = await rotateSecrets(system);
    expect(result).toMatchObject({ organizations: 1, secrets: 1, rewrapped: 1, problems: [] });
    expect(rotationLeftovers(result.status)).toEqual([]);
    expect(secretKeyVersion(await stored(id))).toBe(2);
    expect(await read()).toBe("sk-alpha");

    // 4. The old key is removed; nothing needs it, the retired data key included.
    delete process.env.GUSTWORK_SECRET_KEY_PREVIOUS;
    restart();
    expect(await read()).toBe("sk-alpha");
    const keys = await system.select().from(s.organizationKeys).where(eq(s.organizationKeys.organizationId, a));
    expect(new Set(keys.map((k) => k.masterKey))).toEqual(new Set([masterKey().id]));
    expect(keys.map((k) => [k.version, k.retiredAt !== null]).sort()).toEqual([[1, true], [2, false]]);
    expect(await organizationKeyInfo(scoped(a), a)).toMatchObject({ version: 2, external: false, rotatedAt: expect.any(Date) });
  });

  it("says the same when the old key was dropped too early, with data keys and without (gustwork#410)", async () => {
    const a = await org("Bravo");
    const sealed = [await sealSecret(scoped(a), a, "sk-bravo"), encryptSecret("sk-bravo")];
    process.env.GUSTWORK_SECRET_KEY = K2;
    restart();
    for (const value of sealed) {
      await failsWith(openSecret(scoped(a), a, value), /^A stored secret can't be decrypted with this install's GUSTWORK_SECRET_KEY\. .*GUSTWORK_SECRET_KEY_PREVIOUS.*docs\/security\.md/);
      // Whoever knows which secret it is says so.
      await failsWith(openSecret(scoped(a), a, value, "The saved key of Anthropic"), /^The saved key of Anthropic can't be decrypted with this install's GUSTWORK_SECRET_KEY\. /);
    }
    const result = await rotateSecrets(system);
    expect(result.problems).toEqual([expect.stringMatching(/could not rotate the keys of organization/)]);
    expect(result.status.missingMasterKeys).toHaveLength(1);
    expect(rotationLeftovers(result.status)).toEqual([expect.stringMatching(/a key this process does not have$/)]);
  });

  it("nothing fails to read while the rotation runs, and it can be run again", async () => {
    const orgs = await Promise.all(["Charlie", "Delta", "Echo"].map(org));
    const ids = await Promise.all(orgs.map(async (o) => provider(o, await sealSecret(scoped(o), o, `sk-${o}`))));
    process.env.GUSTWORK_SECRET_KEY = K2;
    process.env.GUSTWORK_SECRET_KEY_PREVIOUS = K1;
    restart();

    let reading = true;
    let reads = 0;
    const readers = orgs.map(async (o, i) => {
      while (reading) {
        // What a run does: read the row, then open what it read.
        expect(await openSecret(scoped(o), o, await stored(ids[i]!))).toBe(`sk-${o}`);
        // And a change made in the web app meanwhile.
        if (reads++ % 5 === 0) await system.update(s.providers).set({ apiKeyEnc: await sealSecret(scoped(o), o, `sk-${o}`) }).where(eq(s.providers.id, ids[i]!));
      }
    });
    const first = await rotateSecrets(system);
    const second = await rotateSecrets(system);
    reading = false;
    await Promise.all(readers);
    expect(reads).toBeGreaterThan(3);
    expect(first.problems).toEqual([]);
    expect(first.rewrapped).toBe(3);
    expect(second).toMatchObject({ rewrapped: 0, problems: [] });
    expect(rotationLeftovers((await rotateSecrets(system)).status)).toEqual([]);
  });

  it("re-encrypts the old format when data keys are off", async () => {
    delete process.env.GUSTWORK_ORGANIZATION_KEYS;
    const a = await org("Foxtrot");
    const id = await provider(a, await sealSecret(scoped(a), a, "sk-fox"));
    expect(secretKeyVersion(await stored(id))).toBeNull();
    process.env.GUSTWORK_SECRET_KEY = K2;
    process.env.GUSTWORK_SECRET_KEY_PREVIOUS = K1;
    restart();
    expect(await secretsStatus(system)).toMatchObject({ secrets: 1, secretKeyOnly: 1, previousSecretKey: 1 });
    const result = await rotateSecrets(system);
    expect(result).toMatchObject({ organizations: 0, secrets: 1, problems: [] });
    expect(rotationLeftovers(result.status)).toEqual([]);
    delete process.env.GUSTWORK_SECRET_KEY_PREVIOUS;
    restart();
    expect(await openSecret(scoped(a), a, await stored(id))).toBe("sk-fox");
    // Still the format the previous release reads.
    expect(secretKeyVersion(await stored(id))).toBeNull();
  });

  it("shows the last rotation when data keys are off, where no data key version dates it", async () => {
    delete process.env.GUSTWORK_ORGANIZATION_KEYS;
    const a = await org("Golf");
    const b = await org("Hotel");
    await provider(a, await sealSecret(scoped(a), a, "sk-golf"));
    expect((await secretsStatus(system)).lastRotation).toBeNull();
    expect(await organizationKeyInfo(scoped(a), a)).toMatchObject({ dataKeys: false, version: null, rotatedAt: null });
    // Nothing to move yet: running it is not a rotation.
    await rotateSecrets(system);
    expect((await secretsStatus(system)).lastRotation).toBeNull();

    process.env.GUSTWORK_SECRET_KEY = K2;
    process.env.GUSTWORK_SECRET_KEY_PREVIOUS = K1;
    restart();
    const result = await rotateSecrets(system);
    expect(result.status.lastRotation).toBeInstanceOf(Date);
    expect(await organizationKeyInfo(scoped(a), a)).toMatchObject({ dataKeys: false, version: null, rotatedAt: expect.any(Date) });
    // On record in the organization's audit log, and only where something was rotated.
    const events = await system.select().from(s.auditEvents).where(eq(s.auditEvents.action, "secrets.rotated"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ organizationId: a, source: "cli", actorKind: "system", category: "settings", summary: "Rotated the encryption keys with gustwork secrets rotate; 1 stored secret re-encrypted" });
    expect((await organizationKeyInfo(scoped(b), b)).rotatedAt).toBeNull();
  });

  it("refuses a key that is not 32 bytes", async () => {
    process.env.GUSTWORK_SECRET_KEY_PREVIOUS = "c2hvcnQ=";
    expect(() => encryptSecret("x")).toThrow(/GUSTWORK_SECRET_KEY_PREVIOUS must be 32 bytes/);
  });
});

describe("a cloud key management service as the master key", () => {
  /** AWS KMS, as far as wrapping goes; `open` is whether Gustwork's identity may use the key. */
  function fakeKms() {
    const state = { open: true, calls: 0 };
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.host !== "kms.eu-west-1.amazonaws.com") throw new Error(`unexpected request to ${url.host}`);
      state.calls++;
      if (!state.open) return new Response(JSON.stringify({ __type: "AccessDeniedException" }), { status: 400 });
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      const ctx = JSON.stringify(body.EncryptionContext);
      const target = (init?.headers as Record<string, string>)["x-amz-target"];
      if (target === "TrentService.Encrypt") return new Response(JSON.stringify({ CiphertextBlob: Buffer.from(`${ctx}|${body.Plaintext}`).toString("base64") }));
      const [sealedCtx, plain] = Buffer.from(body.CiphertextBlob!, "base64").toString().split("|");
      return sealedCtx === ctx ? new Response(JSON.stringify({ Plaintext: plain })) : new Response(JSON.stringify({ __type: "InvalidCiphertextException" }), { status: 400 });
    });
    return state;
  }
  const useKms = () => {
    Object.assign(process.env, { GUSTWORK_KMS_URL: "aws-kms://arn:aws:kms:eu-west-1:111122223333:key/abcd", AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "secret" });
    restart();
  };

  it("moves an install to KMS; afterwards the database and the environment alone decrypt nothing", async () => {
    // An install with a secret from before data keys, and one under a data key wrapped by GUSTWORK_SECRET_KEY.
    const a = await org("Golf");
    const b = await org("Hotel");
    const old = await provider(a, encryptSecret("sk-golf"));
    const wrapped = await provider(b, await sealSecret(scoped(b), b, "sk-hotel"));

    const kms = fakeKms();
    useKms();
    expect(masterKey()).toMatchObject({ id: "aws-kms:arn:aws:kms:eu-west-1:111122223333:key/abcd", shreds: false });
    // Both still read before anything is moved.
    expect(await openSecret(scoped(a), a, await stored(old))).toBe("sk-golf");
    expect(await openSecret(scoped(b), b, await stored(wrapped))).toBe("sk-hotel");
    expect(await secretsStatus(system)).toMatchObject({ masterKey: { external: true }, secretKeyOnly: 1 });

    const result = await rotateSecrets(system);
    expect(result.problems).toEqual([]);
    expect(result.status).toMatchObject({ secrets: 2, current: 2, secretKeyOnly: 0, otherMasterKeys: {} });
    expect(await openSecret(scoped(a), a, await stored(old))).toBe("sk-golf");

    // Someone with a copy of the database and every environment variable, but not KMS:
    kms.open = false;
    restart();
    for (const [o, id] of [[a, old], [b, wrapped]] as const) {
      const value = await stored(id);
      expect(() => decryptSecret(value)).toThrow();
      await failsWith(openSecret(system, o, value), /AWS KMS answered 400: AccessDeniedException/);
    }
    const keys = await system.select().from(s.organizationKeys);
    expect(keys.every((k) => k.masterKey.startsWith("aws-kms:"))).toBe(true);
  });

  it("a data key wrapped for one organization does not unwrap for another", async () => {
    fakeKms();
    useKms();
    const a = await org("India");
    const b = await org("Juliett");
    await sealSecret(scoped(a), a, "sk-india");
    const [key] = await system.select().from(s.organizationKeys).where(eq(s.organizationKeys.organizationId, a));
    await failsWith(masterKey().unwrap(b, key!.wrappedKey), /InvalidCiphertextException/);
  });

  it("asks the service once per data key, not once per secret", async () => {
    const kms = fakeKms();
    useKms();
    const a = await org("Kilo");
    const sealed = await Promise.all([1, 2, 3].map(async (n) => sealSecret(system, a, `sk-${n}`)));
    const before = kms.calls;
    for (const v of sealed) await openSecret(scoped(a), a, v);
    expect(kms.calls).toBe(before);
  });

  it("hosted needs a master key that can be destroyed per organization", () => {
    const hosted = { GUSTWORK_HOSTED: "1", GUSTWORK_HOSTED_DOMAIN: "gustwork.example" };
    expect(hostedSettingProblems({ ...hosted, GUSTWORK_KMS_URL: "aws-kms://alias/gustwork" }).join("\n")).toMatch(/GUSTWORK_KMS_URL is a cloud key/);
    expect(hostedSettingProblems({ ...hosted, GUSTWORK_KMS_URL: "https://vault.test/v1/transit", GUSTWORK_KMS_TOKEN: "t" }).join("\n")).not.toMatch(/KMS/);
    expect(hostedSettingProblems({ ...hosted, GUSTWORK_KMS_URL: "https://vault.test/v1/transit", GUSTWORK_KMS_TOKEN: "t", GUSTWORK_EXTERNAL_SECRETS: "vault://x/" }).join("\n")).toMatch(/GUSTWORK_EXTERNAL_SECRETS/);
  });
});

describe("references to an external secret store", () => {
  const REF = "vault://secret/data/gustwork/anthropic#api_key";
  function fakeVault() {
    const state = { value: "sk-in-vault", reads: 0 };
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      state.reads++;
      return new URL(String(input)).pathname === "/v1/secret/data/gustwork/anthropic"
        ? new Response(JSON.stringify({ data: { data: { api_key: state.value }, metadata: {} } }))
        : new Response(JSON.stringify({ errors: [] }), { status: 404 });
    });
    Object.assign(process.env, { VAULT_ADDR: "https://vault.test", VAULT_TOKEN: "t", GUSTWORK_EXTERNAL_SECRETS: "vault://secret/data/gustwork/" });
    return state;
  }

  it("stores the reference and reads the secret from the store when it is used", async () => {
    const vault = fakeVault();
    const a = await org("Lima");
    expect(await secretInputProblem(REF)).toBeNull();
    const id = await provider(a, await sealSecret(scoped(a), a, REF));
    expect(await stored(id)).not.toContain("vault://");
    expect(await readStoredSecret(scoped(a), a, await stored(id))).toBe(REF);
    expect(await openSecret(scoped(a), a, await stored(id))).toBe("sk-in-vault");
    // Used again within the minute: not read again.
    const reads = vault.reads;
    expect(await openSecret(scoped(a), a, await stored(id))).toBe("sk-in-vault");
    expect(vault.reads).toBe(reads);
  });

  it("a budget's Slack webhook must be one, also behind a reference, and the problem never repeats the secret", async () => {
    const vault = fakeVault();
    expect(await slackWebhookProblem("https://hooks.slack.com/services/T0/B0/x")).toBeNull();
    expect(await slackWebhookProblem("https://example.com/x")).toMatch(/must start with https:\/\/hooks\.slack\.com\//);
    // The reference is fine, but names a provider key: the wrong secret, or the wrong field.
    const problem = await slackWebhookProblem(REF);
    expect(problem).toMatch(/not a Slack webhook/);
    expect(problem).not.toContain("sk-in-vault");
    vault.value = "https://hooks.slack.com.evil.test/services/x";
    setSecretResolver(null);
    expect(await slackWebhookProblem(REF)).toMatch(/not a Slack webhook/);
    vault.value = "https://hooks.slack.com/services/T0/B0/x";
    setSecretResolver(null);
    expect(await slackWebhookProblem(REF)).toBeNull();
    expect(await slackWebhookProblem("vault://secret/data/prod/db#password")).toMatch(/must start with vault:\/\/secret\/data\/gustwork\//);
  });

  it("rotation keeps the reference, and never writes the secret into the database", async () => {
    fakeVault();
    const a = await org("Mike");
    const id = await provider(a, await sealSecret(scoped(a), a, REF));
    expect((await rotateSecrets(system)).problems).toEqual([]);
    expect(secretKeyVersion(await stored(id))).toBe(2);
    expect(await readStoredSecret(scoped(a), a, await stored(id))).toBe(REF);
    expect(await reencryptSecrets(system)).toBe(0);
  });

  it("refuses a reference on save when it is off, outside the allowed prefixes, or unreadable", async () => {
    expect(await secretInputProblem("sk-ant-plain")).toBeNull();
    expect(await secretInputProblem(REF)).toMatch(/not switched on/);
    fakeVault();
    expect(await secretInputProblem("vault://secret/data/prod/db#password")).toMatch(/must start with vault:\/\/secret\/data\/gustwork\//);
    expect(await secretInputProblem("vault://secret/data/gustwork/missing#api_key")).toMatch(/Could not read .*Vault answered 404 \(not found\)$/);
  });

  it("is never followed on hosted, or once the operator switches references off", async () => {
    fakeVault();
    const a = await org("November");
    const sealed = await sealSecret(scoped(a), a, REF);
    delete process.env.GUSTWORK_EXTERNAL_SECRETS;
    await failsWith(openSecret(scoped(a), a, sealed), /not switched on/);
    process.env.GUSTWORK_EXTERNAL_SECRETS = "vault://secret/data/gustwork/";
    process.env.GUSTWORK_HOSTED = "1";
    await failsWith(openSecret(scoped(a), a, sealed), /not switched on/);
    expect(await secretInputProblem(REF)).toMatch(/not available on hosted/);
  });
});

describe("an environment's config files (HALL-70)", () => {
  it("are stored secrets: counted, rotated with the rest and gone with their environment", async () => {
    const a = await org("Mirror");
    const [env] = await system.insert(s.environments).values({ organizationId: a, name: "node", image: "img" }).returning();
    const npmrc = "//npm.internal/:_authToken=registry-token\n";
    const [file] = await system
      .insert(s.environmentFiles)
      .values({ organizationId: a, environmentId: env!.id, path: "~/.npmrc", contentEnc: await sealSecret(scoped(a), a, npmrc) })
      .returning();
    const stored = async () => (await system.select().from(s.environmentFiles).where(eq(s.environmentFiles.id, file!.id)))[0]!.contentEnc;
    expect(await stored()).not.toContain("registry-token");
    expect(await secretsStatus(system)).toMatchObject({ secrets: 1, current: 1 });

    process.env.GUSTWORK_SECRET_KEY = K2;
    process.env.GUSTWORK_SECRET_KEY_PREVIOUS = K1;
    restart();
    const result = await rotateSecrets(system);
    expect(result).toMatchObject({ organizations: 1, secrets: 1, rewrapped: 1, problems: [] });
    expect(rotationLeftovers(result.status)).toEqual([]);
    expect(secretKeyVersion(await stored())).toBe(2);

    // The old key is gone: the file still reads.
    delete process.env.GUSTWORK_SECRET_KEY_PREVIOUS;
    restart();
    expect(await readStoredSecret(scoped(a), a, await stored())).toBe(npmrc);

    await system.delete(s.environments).where(eq(s.environments.id, env!.id));
    expect(await system.select().from(s.environmentFiles)).toEqual([]);
  });
});
