import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";

/**
 * Who agent commits come from, and what they say about who handed the work off (HALL-99,
 * docs/commit-identity.md).
 *
 * Commits are made in the sandbox, but the worker settles them before every push: each commit the
 * push would send is rewritten with the configured committer, the `Co-authored-by` and
 * `Signed-off-by` trailers, and a signature made in the worker. The signing key never enters the
 * sandbox; only the finished commit object does.
 */

export interface CommitPerson {
  name: string;
  email: string;
}

export interface CommitSettings {
  /** The author and committer of agent commits. */
  identity: CommitPerson;
  /** Added as `Co-authored-by` to every commit the run makes: the person who handed the work off. */
  coAuthors?: CommitPerson[];
  /** Adds `Signed-off-by: <identity>` (Developer Certificate of Origin). */
  signOff?: boolean;
  /** Where people change these settings, linked from a push the host refused for them. */
  settingsUrl?: string;
}

/** Signs a commit object's payload in the worker. Returns the armored signature (`-----BEGIN SSH SIGNATURE-----`). */
export type CommitSigner = (payload: string) => Promise<string>;

/** What clones used before HALL-99. A commit with this author is the agent's own. */
export const LEGACY_IDENTITY: CommitPerson = { name: "gustwork[bot]", email: "bot@gustwork.local" };

/** `Name <email>`, with the characters git refuses in an identity taken out. */
export function formatPerson(p: CommitPerson): string {
  const clean = (s: string) => s.replace(/[<>\n\r]/g, "").trim();
  return `${clean(p.name)} <${clean(p.email)}>`;
}

const TRAILER_LINE = /^[A-Za-z0-9][A-Za-z0-9-]*:\s/;

/**
 * Appends trailers to a commit message: to its trailer block when it ends in one, otherwise after a
 * blank line. A trailer already there (same key and value, any case) is not added again.
 */
export function withTrailers(message: string, trailers: string[]): string {
  const body = message.replace(/\s+$/, "");
  const lines = body.split("\n");
  const have = new Set(lines.map((l) => l.trim().toLowerCase()));
  const add = trailers.filter((t) => !have.has(t.trim().toLowerCase()));
  if (!add.length) return message;
  const lastBlank = lines.lastIndexOf("");
  const last = lines.slice(lastBlank + 1);
  const endsInTrailers = lastBlank > 0 && last.length > 0 && last.every((l) => TRAILER_LINE.test(l));
  return `${body}${endsInTrailers ? "\n" : "\n\n"}${add.join("\n")}\n`;
}

/** The trailers `settings` asks for on a commit by `author`. */
export function commitTrailers(settings: CommitSettings, author: CommitPerson): string[] {
  const same = (a: CommitPerson, b: CommitPerson) => a.email.trim().toLowerCase() === b.email.trim().toLowerCase();
  const out = (settings.coAuthors ?? []).filter((p) => p.email && !same(p, author) && !same(p, settings.identity)).map((p) => `Co-authored-by: ${formatPerson(p)}`);
  if (settings.signOff) out.push(`Signed-off-by: ${formatPerson(settings.identity)}`);
  return out;
}

interface ParsedCommit {
  headers: { key: string; value: string }[];
  message: string;
}

/** Splits a raw commit object (`git cat-file commit`) into its headers and message. Multi-line headers keep their continuation lines. */
export function parseCommit(raw: string): ParsedCommit {
  const end = raw.indexOf("\n\n");
  const head = end < 0 ? raw.replace(/\n$/, "") : raw.slice(0, end);
  const message = end < 0 ? "" : raw.slice(end + 2);
  const headers: { key: string; value: string }[] = [];
  for (const line of head.split("\n")) {
    if (line.startsWith(" ") && headers.length) headers[headers.length - 1]!.value += `\n${line.slice(1)}`;
    else {
      const sp = line.indexOf(" ");
      headers.push({ key: sp < 0 ? line : line.slice(0, sp), value: sp < 0 ? "" : line.slice(sp + 1) });
    }
  }
  return { headers, message };
}

export function formatCommit(c: ParsedCommit): string {
  const head = c.headers.map((h) => `${h.key} ${h.value.replace(/\n/g, "\n ")}`).join("\n");
  return `${head}\n\n${c.message}`;
}

/** `Name <email> 1700000000 +0100` → the person and the `1700000000 +0100` part. */
function splitIdent(value: string): { person: CommitPerson; when: string } {
  const m = /^(.*?) ?<([^>]*)> ?(.*)$/.exec(value);
  if (!m) return { person: { name: value, email: "" }, when: "" };
  return { person: { name: m[1]!, email: m[2]! }, when: m[3]! };
}

/**
 * The commit as it should be pushed: parents moved to their rewritten ids, the configured committer,
 * the trailers, and no signature (one is added afterwards over exactly this text). The author is
 * kept unless it is the agent's (the configured identity or the identity clones had before), so a
 * person's commit made during a take-over stays theirs.
 */
export function settleCommit(raw: string, settings: CommitSettings, parents: ReadonlyMap<string, string> = new Map()): string {
  const c = parseCommit(raw);
  let author: CommitPerson = settings.identity;
  const headers = c.headers
    .filter((h) => h.key !== "gpgsig" && h.key !== "gpgsig-sha256")
    .map((h) => {
      if (h.key === "parent") return { key: h.key, value: parents.get(h.value) ?? h.value };
      if (h.key === "author") {
        const { person, when } = splitIdent(h.value);
        const agent = person.email === LEGACY_IDENTITY.email || person.email === settings.identity.email;
        author = agent ? settings.identity : person;
        return { key: h.key, value: `${formatPerson(author)} ${when}`.trimEnd() };
      }
      if (h.key === "committer") {
        const { when } = splitIdent(h.value);
        return { key: h.key, value: `${formatPerson(settings.identity)} ${when}`.trimEnd() };
      }
      return h;
    });
  return formatCommit({ headers, message: withTrailers(c.message, commitTrailers(settings, author)) });
}

/** Puts an armored signature into a commit object as git does: a `gpgsig` header at the end of the headers. */
export function addSignature(payload: string, signature: string): string {
  const c = parseCommit(payload);
  return formatCommit({ headers: [...c.headers, { key: "gpgsig", value: signature.replace(/\n+$/, "") }], message: c.message });
}

// ── SSH signatures ──────────────────────────────────────────────────────────

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const sshString = (s: Buffer | string) => {
  const b = typeof s === "string" ? Buffer.from(s, "utf8") : s;
  return Buffer.concat([u32(b.length), b]);
};

function ed25519Public(key: KeyObject): Buffer {
  const jwk = key.export({ format: "jwk" });
  if (jwk.crv !== "Ed25519" || !jwk.x) throw new Error("commit signing keys must be Ed25519");
  return Buffer.from(jwk.x, "base64url");
}

const publicBlob = (raw: Buffer) => Buffer.concat([sshString("ssh-ed25519"), sshString(raw)]);

/** A new Ed25519 signing key: the private key (PKCS#8 PEM, stored encrypted) and the public key to add to the bot account. */
export function generateSigningKey(comment = "gustwork commit signing"): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKey: `ssh-ed25519 ${publicBlob(ed25519Public(publicKey)).toString("base64")} ${comment}`,
  };
}

/** The OpenSSH public key line for a stored private key. */
export function signingPublicKey(privateKeyPem: string, comment = "gustwork commit signing"): string {
  return `ssh-ed25519 ${publicBlob(ed25519Public(createPublicKey(createPrivateKey(privateKeyPem)))).toString("base64")} ${comment}`;
}

/** `SHA256:…` as `ssh-keygen -l` prints it. */
export function signingKeyFingerprint(publicKey: string): string {
  const blob = Buffer.from(publicKey.trim().split(/\s+/)[1] ?? "", "base64");
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/**
 * An SSH signature (the SSHSIG format `ssh-keygen -Y sign -n git` writes, which git uses with
 * `gpg.format ssh`) over `payload`, armored. Ed25519 keys only.
 */
export function sshSign(payload: string, privateKeyPem: string, namespace = "git"): string {
  const key = createPrivateKey(privateKeyPem);
  const pub = ed25519Public(createPublicKey(key));
  const hash = createHash("sha512").update(payload, "utf8").digest();
  const magic = Buffer.from("SSHSIG");
  const signed = Buffer.concat([magic, sshString(namespace), sshString(""), sshString("sha512"), sshString(hash)]);
  const sig = sign(null, signed, key);
  const blob = Buffer.concat([magic, u32(1), sshString(publicBlob(pub)), sshString(namespace), sshString(""), sshString("sha512"), sshString(Buffer.concat([sshString("ssh-ed25519"), sshString(sig)]))]);
  const b64 = blob.toString("base64").match(/.{1,70}/g)!.join("\n");
  return `-----BEGIN SSH SIGNATURE-----\n${b64}\n-----END SSH SIGNATURE-----\n`;
}

// ── Refused pushes ──────────────────────────────────────────────────────────

/** What hosts say when they refuse a push for its commits' signature, author or sign-off. */
const IDENTITY_REFUSALS = [
  /verified signature/i,
  /must be signed/i,
  /commits? (?:are|is) not signed/i,
  /unsigned commit/i,
  /signature (?:is )?(?:invalid|unverified|required)/i,
  /committer (?:email|e-mail)/i,
  /author (?:email|e-mail)/i,
  /verified (?:email|e-mail)/i,
  /not (?:a )?verified/i,
  /signed-off-by/i,
  /\bDCO\b/,
  /push rule/i,
];

/**
 * The host's own words when `output` (a failed `git push`) refuses the commits for who made them or
 * how they are signed. Undefined for any other failure (a network error, a rejected non-fast-forward).
 */
export function identityRefusal(output: string): string | undefined {
  if (!IDENTITY_REFUSALS.some((r) => r.test(output))) return undefined;
  const remote = output
    .split("\n")
    .filter((l) => /^remote:/.test(l) || /^\s*!/.test(l) || /^error:/.test(l))
    .map((l) => l.replace(/^remote:\s?/, "").trimEnd())
    .filter((l) => l.trim());
  return (remote.length ? remote : output.trim().split("\n")).slice(0, 12).join("\n");
}
