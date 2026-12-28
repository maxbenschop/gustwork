import { organizations, passkeys, users } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  listPasskeys,
  MAX_PASSKEYS,
  organizationHasPasskeys,
  passkeyRegistrationOptions,
  passkeySignInOptions,
  registerPasskey,
  relyingParty,
  removePasskey,
  renamePasskey,
  verifyPasskeySignIn,
  type RelyingParty,
} from "../src/passkeys";
import { SoftAuthenticator } from "./authenticator";
import { testDb } from "./db";

const db = await testDb();
const rp: RelyingParty = { id: "gustwork.acme.com", name: "Acme", origin: "https://gustwork.acme.com" };
let org: string;
let other: string;
let ana: { id: string; name: string; email: string; organizationId: string };

beforeEach(async () => {
  await db.reset();
  const [o] = await db.insert(organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning();
  org = o!.id;
  other = (await db.insert(organizations).values({ name: "Globex", slug: "globex", setupCompletedAt: new Date() }).returning())[0]!.id;
  const [u] = await db.insert(users).values({ organizationId: org, name: "Ana", email: "ana@acme.com", role: "member" }).returning();
  ana = { id: u!.id, name: u!.name, email: u!.email, organizationId: org };
});

/** Registers a software passkey for Ana the way the account page does. */
async function enrol(device = new SoftAuthenticator(), name = "Work laptop") {
  const options = await passkeyRegistrationOptions(db, rp, ana);
  const response = device.create({ challenge: options.challenge, origin: rp.origin, rpId: rp.id, userId: options.user.id });
  const r = await registerPasskey(db, rp, ana, { response, expectedChallenge: options.challenge, name });
  if (!r.ok) throw new Error(r.error);
  return device;
}

async function signIn(device: SoftAuthenticator, opts: { origin?: string; rpId?: string; uv?: boolean; count?: boolean; userHandle?: string | null; challenge?: string; orgId?: string } = {}) {
  const options = await passkeySignInOptions(rp);
  const response = device.get({ challenge: opts.challenge ?? options.challenge, origin: opts.origin ?? rp.origin, rpId: opts.rpId ?? rp.id, uv: opts.uv, count: opts.count, userHandle: opts.userHandle });
  return verifyPasskeySignIn(db, opts.orgId ?? org, rp, { response, expectedChallenge: options.challenge });
}

describe("relying party", () => {
  it("is the host of the Gustwork URL, on https or localhost only", () => {
    expect(relyingParty("https://gustwork.acme.com/", "Acme")).toEqual({ id: "gustwork.acme.com", name: "Acme", origin: "https://gustwork.acme.com" });
    expect(relyingParty("https://gustwork.acme.com:8443", "Acme")?.origin).toBe("https://gustwork.acme.com:8443");
    expect(relyingParty("http://localhost:3000", "Acme")).toEqual({ id: "localhost", name: "Acme", origin: "http://localhost:3000" });
    expect(relyingParty("http://gustwork.acme.internal", "Acme")).toBeNull();
    expect(relyingParty("https://10.0.0.5", "Acme")).toBeNull();
    expect(relyingParty(null, "Acme")).toBeNull();
  });
});

describe("passkey registration", () => {
  it("stores the public key for a verified passkey, and asks for a resident key with user verification", async () => {
    const options = await passkeyRegistrationOptions(db, rp, ana);
    expect(options.rp).toEqual({ id: rp.id, name: "Acme" });
    expect(options.user.name).toBe("ana@acme.com");
    expect(options.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    expect(options.attestation).toBe("none");
    const device = await enrol();
    const [row] = await db.select().from(passkeys).where(eq(passkeys.userId, ana.id));
    expect(row).toMatchObject({ credentialId: device.id, name: "Work laptop", counter: 0, organizationId: org });
    expect(await listPasskeys(db, ana.id)).toHaveLength(1);
    expect(await organizationHasPasskeys(db, org)).toBe(true);
    // Already added: the browser is told not to make a second one on the same device.
    expect((await passkeyRegistrationOptions(db, rp, ana)).excludeCredentials?.map((c) => c.id)).toEqual([device.id]);
  });

  it("refuses a wrong challenge, origin or relying party, a missing user verification, and an expired prompt", async () => {
    const options = await passkeyRegistrationOptions(db, rp, ana);
    const cases = [
      { challenge: "not-the-challenge", origin: rp.origin, rpId: rp.id },
      { challenge: options.challenge, origin: "https://evil.example", rpId: rp.id },
      { challenge: options.challenge, origin: rp.origin, rpId: "evil.example" },
      { challenge: options.challenge, origin: rp.origin, rpId: rp.id, uv: false },
    ];
    for (const c of cases) {
      const r = await registerPasskey(db, rp, ana, { response: new SoftAuthenticator().create(c), expectedChallenge: options.challenge });
      expect(r.ok, JSON.stringify(c)).toBe(false);
    }
    const response = new SoftAuthenticator().create({ challenge: options.challenge, origin: rp.origin, rpId: rp.id });
    expect(await registerPasskey(db, rp, ana, { response, expectedChallenge: null })).toEqual({ ok: false, error: "This passkey prompt expired. Try again." });
    expect(await listPasskeys(db, ana.id)).toEqual([]);
  });

  it("keeps a clean name, and at most MAX_PASSKEYS per person", async () => {
    await enrol(new SoftAuthenticator(), "  Phone\u0007  ");
    expect((await listPasskeys(db, ana.id))[0]!.name).toBe("Phone");
    for (let i = 1; i < MAX_PASSKEYS; i++) await enrol(new SoftAuthenticator(), `Key ${i}`);
    const options = await passkeyRegistrationOptions(db, rp, ana);
    const response = new SoftAuthenticator().create({ challenge: options.challenge, origin: rp.origin, rpId: rp.id });
    expect(await registerPasskey(db, rp, ana, { response, expectedChallenge: options.challenge })).toMatchObject({ ok: false });
  });
});

describe("passkey sign-in", () => {
  it("signs in the person the passkey was made for, and records its use", async () => {
    const device = await enrol();
    const r = await signIn(device);
    expect(r).toMatchObject({ ok: true, userId: ana.id });
    expect((await listPasskeys(db, ana.id))[0]!.lastUsedAt).not.toBeNull();
  });

  it("refuses a wrong challenge, another site, or no user verification", async () => {
    const device = await enrol();
    expect(await signIn(device, { challenge: "replayed-challenge" })).toMatchObject({ ok: false, reason: "invalid" });
    expect(await signIn(device, { origin: "https://evil.example" })).toMatchObject({ ok: false, reason: "invalid" });
    expect(await signIn(device, { rpId: "evil.example" })).toMatchObject({ ok: false, reason: "invalid" });
    expect(await signIn(device, { uv: false })).toMatchObject({ ok: false, reason: "invalid" });
  });

  it("refuses a passkey that isn't registered, or whose signature doesn't match the stored key", async () => {
    const device = await enrol();
    expect(await signIn(new SoftAuthenticator())).toEqual({ ok: false, reason: "unknown" });
    // Same credential id, different private key: a forged passkey.
    const forged = new SoftAuthenticator();
    Object.assign(forged, { credentialId: device.credentialId, userHandle: device.userHandle });
    expect(await signIn(forged)).toMatchObject({ ok: false, reason: "invalid" });
  });

  it("refuses a user handle that names someone else", async () => {
    const device = await enrol();
    const bob = (await db.insert(users).values({ organizationId: org, name: "Bob", email: "bob@acme.com" }).returning())[0]!.id;
    expect(await signIn(device, { userHandle: Buffer.from(bob.replace(/-/g, ""), "hex").toString("base64url") })).toMatchObject({ ok: false, reason: "invalid" });
    // Some authenticators leave the handle out: the credential id alone decides.
    expect(await signIn(device, { userHandle: null })).toMatchObject({ ok: true, userId: ana.id });
  });

  it("refuses a counting key whose counter goes backwards (a cloned key)", async () => {
    const device = await enrol(new SoftAuthenticator({ counter: 5 }));
    expect(await signIn(device, { count: true })).toMatchObject({ ok: true });
    device.counter = 3;
    expect(await signIn(device)).toMatchObject({ ok: false, reason: "cloned" });
  });

  it("stops working for removed people, and in another organization", async () => {
    const device = await enrol();
    expect(await signIn(device, { orgId: other })).toEqual({ ok: false, reason: "unknown" });
    await db.update(users).set({ status: "removed" }).where(eq(users.id, ana.id));
    expect(await signIn(device)).toEqual({ ok: false, reason: "unknown" });
    expect(await organizationHasPasskeys(db, org)).toBe(false);
  });

  it("stops working once removed from Your account, and only its owner can rename or remove it", async () => {
    const device = await enrol();
    const [key] = await listPasskeys(db, ana.id);
    const bob = (await db.insert(users).values({ organizationId: org, name: "Bob", email: "bob@acme.com" }).returning())[0]!.id;
    expect(await renamePasskey(db, bob, key!.id, "Mine now")).toBeNull();
    expect(await removePasskey(db, bob, key!.id)).toBeNull();
    expect(await renamePasskey(db, ana.id, key!.id, "Desk key")).toEqual({ before: "Work laptop", after: "Desk key" });
    expect(await removePasskey(db, ana.id, key!.id)).toBe("Desk key");
    expect(await signIn(device)).toEqual({ ok: false, reason: "unknown" });
  });
});
