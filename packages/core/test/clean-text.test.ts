import { describe, expect, it } from "vitest";
import { cleanJson, cleanText, cutText } from "../src/clean-text";
import { redactor } from "../src/redact";

/** What a cut to a length leaves of an emoji: one of the two units JavaScript keeps it as. */
const FIRST_HALF = "🚀".slice(0, 1);
const SECOND_HALF = "🚀".slice(1);

describe("cleanText (gustwork#454)", () => {
  it("leaves out NUL characters, marks half a character, and keeps the rest", () => {
    expect(cleanText("a\0b\0")).toBe("ab");
    expect(cleanText(`${SECOND_HALF} done 🚀 ${FIRST_HALF}`)).toBe("� done 🚀 �");
    expect(cleanText("naïve ✓ 日本語 👩‍💻\t\u001b[31mred\n")).toBe("naïve ✓ 日本語 👩‍💻\t\u001b[31mred\n");
  });

  it("happens before a secret is looked for, so a NUL can't hide one", () => {
    const key = ["sk", "ant-api03-0123456789abcdefghij"].join("-");
    expect(redactor(null)(`key ${key.slice(0, 12)}\0${key.slice(12)}`)).toBe("key [redacted]");
  });
});

describe("cutText", () => {
  it("cuts to a length, and leaves an emoji out rather than half of it", () => {
    expect(cutText("Add 🚀", 10)).toBe("Add 🚀");
    expect(cutText("Add 🚀", 6)).toBe("Add 🚀");
    expect(cutText("Add 🚀", 5)).toBe("Add ");
    expect(cutText("Add 🚀!", 6)).toBe("Add 🚀");
  });
});

describe("cleanJson (gustwork#454)", () => {
  it("does the same to every text and key in a document", () => {
    const doc = { "na\0me": ["a\0b", { cut: `x${FIRST_HALF}` }], whole: "🚀", n: 1, none: null };
    expect(JSON.parse(cleanJson(doc))).toEqual({ name: ["ab", { cut: "x�" }], whole: "🚀", n: 1, none: null });
  });

  it("leaves text alone that only looks like an escaped character", () => {
    const doc = { regex: String.raw`\u0000 \ud83d \\u0000`, control: "\u0001\u001f\n\"\\" };
    expect(cleanJson(doc)).toBe(JSON.stringify(doc));
    // A backslash right before a real one.
    expect(JSON.parse(cleanJson({ v: "\\\0u0000" }))).toEqual({ v: "\\u0000" });
  });
});
