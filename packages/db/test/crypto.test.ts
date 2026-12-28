import { randomBytes } from "node:crypto";
import { beforeAll, expect, it, vi } from "vitest";
import { decryptSecret, encryptSecret } from "../src/crypto";

beforeAll(() => {
  process.env.GUSTWORK_SECRET_KEY = randomBytes(32).toString("base64");
});

it("round-trips and never stores the plaintext", () => {
  const enc = encryptSecret("sk-live-123");
  expect(enc).not.toContain("sk-live");
  expect(decryptSecret(enc)).toBe("sk-live-123");
});

it("says that GUSTWORK_SECRET_KEY is another one than a secret was saved with, and what to do (gustwork#410)", () => {
  const enc = encryptSecret("sk-live-123");
  vi.stubEnv("GUSTWORK_SECRET_KEY", randomBytes(32).toString("base64"));
  const words = /^A stored secret can't be decrypted with this install's GUSTWORK_SECRET_KEY\. Set the old GUSTWORK_SECRET_KEY as GUSTWORK_SECRET_KEY_PREVIOUS, .*docs\/security\.md, "Rotating keys"/;
  expect(() => decryptSecret(enc)).toThrow(words);
  // Not even something this encryption could have made.
  expect(() => decryptSecret("c2hvcnQ=")).toThrow(words);
  // Without a key there is another thing to fix.
  vi.stubEnv("GUSTWORK_SECRET_KEY", "");
  expect(() => decryptSecret(enc)).toThrow("GUSTWORK_SECRET_KEY is not set");
  vi.unstubAllEnvs();
  expect(decryptSecret(enc)).toBe("sk-live-123");
});

it("detects tampering", () => {
  const enc = Buffer.from(encryptSecret("secret"), "base64");
  enc[enc.length - 1]! ^= 1;
  expect(() => decryptSecret(enc.toString("base64"))).toThrow();
});
