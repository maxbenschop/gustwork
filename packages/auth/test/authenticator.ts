import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "../src/passkeys";

/**
 * A software passkey for tests: a real P-256 key pair, a real "none" attestation and real
 * signatures, so verification runs end to end without a browser.
 */
export class SoftAuthenticator {
  readonly credentialId = randomBytes(16);
  private readonly key: { privateKey: KeyObject; publicKey: KeyObject } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  counter: number;
  /** The user handle the browser stored with the passkey (registration's user.id). */
  userHandle: string | undefined;

  constructor(opts: { counter?: number } = {}) {
    this.counter = opts.counter ?? 0;
  }

  get id() {
    return this.credentialId.toString("base64url");
  }

  private authData(rpId: string, flags: number, attested?: Buffer) {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    return Buffer.concat([createHash("sha256").update(rpId).digest(), Buffer.from([flags]), counter, ...(attested ? [attested] : [])]);
  }

  private coseKey() {
    const jwk = this.key.publicKey.export({ format: "jwk" });
    const cose = new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x!, "base64url"))],
      [-3, new Uint8Array(Buffer.from(jwk.y!, "base64url"))],
    ]);
    return Buffer.from(isoCBOR.encode(cose));
  }

  /** What navigator.credentials.create() returns, as JSON. `uv: false` leaves out user verification. */
  create(opts: { challenge: string; origin: string; rpId: string; userId?: string; uv?: boolean }): RegistrationResponseJSON {
    this.userHandle = opts.userId;
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.credentialId.length);
    const attested = Buffer.concat([Buffer.alloc(16), len, this.credentialId, this.coseKey()]);
    // UP (0x01) | UV (0x04) | AT (0x40)
    const authData = this.authData(opts.rpId, 0x01 | (opts.uv === false ? 0 : 0x04) | 0x40, attested);
    const attestationObject = isoCBOR.encode(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", new Uint8Array(authData)]]) as never);
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: opts.challenge, origin: opts.origin, crossOrigin: false }));
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: clientDataJSON.toString("base64url"), attestationObject: Buffer.from(attestationObject).toString("base64url"), transports: ["internal", "hybrid"] },
    };
  }

  /** What navigator.credentials.get() returns, as JSON. Counting keys add one to the counter each time. */
  get(opts: { challenge: string; origin: string; rpId: string; uv?: boolean; userHandle?: string | null; count?: boolean }): AuthenticationResponseJSON {
    if (opts.count) this.counter += 1;
    const authData = this.authData(opts.rpId, 0x01 | (opts.uv === false ? 0 : 0x04));
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: opts.challenge, origin: opts.origin, crossOrigin: false }));
    const signature = createSign("sha256").update(Buffer.concat([authData, createHash("sha256").update(clientDataJSON).digest()])).sign(this.key.privateKey);
    const handle = opts.userHandle === undefined ? this.userHandle : opts.userHandle;
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString("base64url"),
        authenticatorData: authData.toString("base64url"),
        signature: signature.toString("base64url"),
        ...(handle ? { userHandle: handle } : {}),
      },
    };
  }
}
