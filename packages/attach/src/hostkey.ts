import { createHash, createPrivateKey, createPublicKey, hkdfSync } from "node:crypto";

/**
 * The SSH gateway's host key, derived from the install's secret key. Workers
 * keep no state of their own, and this way every worker presents the same host
 * key and a restart does not make everyone's SSH client warn about a changed host.
 */
export function deriveHostKey(secret: Buffer): { privateKey: string; publicKey: string; fingerprint: string } {
  const seed = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), "gustwork-ssh-host-key-v1", 32));
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const pub = createPublicKey(createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }).subarray(-32);

  const str = (b: Buffer | string) => {
    const buf = Buffer.from(b);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(buf.length);
    return Buffer.concat([len, buf]);
  };
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const blob = Buffer.concat([str("ssh-ed25519"), str(pub)]);
  // openssh-key-v1, unencrypted (PROTOCOL.key in the OpenSSH source).
  const check = seed.readUInt32BE(0);
  let priv = Buffer.concat([u32(check), u32(check), str("ssh-ed25519"), str(pub), str(Buffer.concat([seed, pub])), str("gustwork")]);
  for (let i = 1; priv.length % 8; i++) priv = Buffer.concat([priv, Buffer.from([i])]);
  const key = Buffer.concat([Buffer.from("openssh-key-v1\0"), str("none"), str("none"), str(""), u32(1), str(blob), str(priv)]);
  const pem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${key.toString("base64").replace(/(.{70})/g, "$1\n")}\n-----END OPENSSH PRIVATE KEY-----\n`;
  return {
    privateKey: pem,
    publicKey: `ssh-ed25519 ${blob.toString("base64")}`,
    fingerprint: `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`,
  };
}
