#!/usr/bin/env node
/**
 * Contributor license agreement check for pull requests (CONTRIBUTING.md).
 *
 * Passes when the pull request's author has signed the current CLA in .github/cla/signatures.json
 * (by GitHub user id, since logins can change), or is a member of the organization, a bot, or
 * someone the owner has exempted (EXEMPT_USERS below).
 * A contributor signs by adding their own entry to that file in their pull request; the check
 * prints the exact entry. It fails when the pull request adds or changes an entry for anyone other
 * than its author, so nobody can sign for someone else.
 *
 * Usage, from the workflow (.github/workflows/cla.yml):
 *   node scripts/check-cla.mjs <event.json> <signatures at base> <signatures at head>
 * A missing signatures file at base is fine (the first signature creates it).
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Bump with every change to docs/legal/cla.md that needs contributors to sign again. */
export const CLA_VERSION = "2";

/** Who is covered without signing: the organization's members are bound by their own agreements. */
const EXEMPT_ASSOCIATIONS = new Set(["OWNER", "MEMBER"]);

/**
 * People the owner lets contribute without signing, by GitHub user id (logins can change). The
 * check reads this file from the base branch, so a pull request can't add its own author. Without
 * a signature we have no license to sell their work under commercial terms: ask them before that.
 */
export const EXEMPT_USERS = new Set([
  124355223, // Yeltkat
]);

/** @typedef {{ id: number, login: string, name: string, version: string, date: string }} Signature */

/** @param {string | null} text @returns {Signature[]} */
export function parseSignatures(text) {
  if (text == null || !text.trim()) return [];
  const data = JSON.parse(text);
  if (!Array.isArray(data?.signatures)) throw new Error('signatures.json must be { "signatures": [ ... ] }');
  for (const s of data.signatures) {
    if (!Number.isInteger(s?.id) || typeof s.login !== "string" || typeof s.name !== "string" || !s.name.trim() || typeof s.version !== "string" || typeof s.date !== "string") {
      throw new Error(`Every signature needs a numeric "id", and "login", "name", "version" and "date" strings: ${JSON.stringify(s)}`);
    }
  }
  return data.signatures;
}

/** The entry a contributor adds to sign. */
export function signatureFor(user, today = new Date().toISOString().slice(0, 10)) {
  return { id: user.id, login: user.login, name: "Your full name", version: CLA_VERSION, date: today };
}

/**
 * @param {{ pull_request: { user: { id: number, login: string, type?: string }, author_association?: string } }} event
 * @param {string | null} baseText signatures.json where the pull request branched off (its merge base)
 * @param {string | null} headText signatures.json in the pull request
 * @returns {{ ok: boolean, message: string }}
 */
export function checkCla(event, baseText, headText) {
  const pr = event?.pull_request;
  if (!pr?.user) return { ok: false, message: "Not a pull_request event." };
  const author = pr.user;
  let base, head;
  try {
    base = parseSignatures(baseText);
    head = parseSignatures(headText);
  } catch (e) {
    return { ok: false, message: `.github/cla/signatures.json is not valid: ${e instanceof Error ? e.message : e}` };
  }

  // Entries this pull request adds or changes: only its author's own.
  const before = new Map(base.map((s) => [s.id, JSON.stringify(s)]));
  const touched = head.filter((s) => before.get(s.id) !== JSON.stringify(s));
  const others = touched.filter((s) => s.id !== author.id);
  if (others.length) {
    return { ok: false, message: `This pull request signs the CLA for someone else (${others.map((s) => `${s.login} (${s.id})`).join(", ")}). Each person signs in their own pull request.` };
  }
  const removed = base.filter((s) => !head.some((h) => h.id === s.id));
  if (removed.length) {
    return { ok: false, message: `This pull request removes signatures (${removed.map((s) => s.login).join(", ")}). Signatures are kept; ask a maintainer if one must go.` };
  }

  if (author.type === "Bot" || author.login.endsWith("[bot]")) return { ok: true, message: `${author.login} is a bot.` };
  if (EXEMPT_ASSOCIATIONS.has(pr.author_association ?? "")) return { ok: true, message: `${author.login} is a member of the organization.` };
  if (EXEMPT_USERS.has(author.id)) return { ok: true, message: `${author.login} doesn't need to sign.` };

  const mine = head.find((s) => s.id === author.id);
  if (mine?.version === CLA_VERSION) return { ok: true, message: `${author.login} signed version ${CLA_VERSION} of the CLA on ${mine.date}.` };

  const entry = JSON.stringify(signatureFor(author));
  return {
    ok: false,
    message: [
      mine ? `${author.login} signed version ${mine.version} of the CLA; the current version is ${CLA_VERSION}.` : `${author.login} has not signed the contributor license agreement.`,
      "",
      "Read docs/legal/cla.md. To agree to it, add this entry to the \"signatures\" list in .github/cla/signatures.json",
      `in this pull request, with your full legal name${mine ? " (replace your old entry)" : ""}:`,
      "",
      `  ${entry}`,
      "",
      "See CONTRIBUTING.md.",
    ].join("\n"),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [eventPath, basePath, headPath] = process.argv.slice(2);
  const read = (p) => (p && existsSync(p) ? readFileSync(p, "utf8") : null);
  if (!eventPath) {
    console.error("Usage: node scripts/check-cla.mjs <event.json> <signatures at base> <signatures at head>");
    process.exit(2);
  }
  const r = checkCla(JSON.parse(readFileSync(eventPath, "utf8")), read(basePath), read(headPath));
  (r.ok ? console.log : console.error)(r.message);
  process.exit(r.ok ? 0 : 1);
}
