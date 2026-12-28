import { describe, expect, it } from "vitest";
import { describeFindings, fence, fenceVars, redactSecrets, scanDiff, scanText } from "../src/index";

// Built at runtime so this file never contains a real-looking token.
const tokens = {
  "github-token": `ghp_${"x".repeat(36)}`,
  "aws-access-key": `AKIA${"ABCDEFGH12345678"}`,
  "anthropic-key": `sk-ant-api03-${"a".repeat(30)}`,
  "openai-key": `sk-proj-${"b".repeat(40)}`,
  "stripe-key": `sk_live_${"c".repeat(24)}`,
  "slack-token": `xoxb-${"1234567890"}-abc`,
  "google-api-key": `AIza${"d".repeat(35)}`,
  "private-key": "-----BEGIN OPENSSH PRIVATE KEY-----",
};

/** A GitHub App installation token as GitHub makes them since 2026: `ghs_<app id>_<JWT>`, about 520 characters with two dots. */
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const installationToken = `ghs_1234567_${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: "github", exp: 1798329600, installation: 42 })}.${"Ab-9_".repeat(68)}ab`;

describe("scanText", () => {
  for (const [rule, token] of Object.entries(tokens)) {
    it(`detects ${rule}`, () => {
      expect(scanText(`line one\nvalue = ${token}\n`)).toEqual([{ rule, line: 2 }]);
    });
  }

  it("detects GitHub's signed installation tokens, which hold underscores, dashes and dots", () => {
    expect(scanText(`token: ${installationToken}`)).toEqual([{ rule: "github-token", line: 1 }]);
    expect(scanDiff(`+++ b/ci.env\n@@ -0,0 +1,1 @@\n+GH_TOKEN=${installationToken}\n`)).toEqual([{ rule: "github-token", file: "ci.env", line: 1 }]);
    // Names that only start like one don't block a push.
    expect(scanText("const ghs_installation_token_for_the_repository_acme_api = await mint();\nimport x from './ghs_fake-installation-token-for-tests.fixture.json';")).toEqual([]);
  });

  it("detects known secrets and ignores short ones", () => {
    expect(scanText("password: hunter2-but-longer", ["hunter2-but-longer"])).toEqual([{ rule: "known-secret", line: 1 }]);
    expect(scanText("abc", ["abc", ""])).toEqual([]);
  });

  it("does not flag ordinary code", () => {
    expect(scanText('const key = process.env.OPENAI_API_KEY;\nconst sk = "sk-short";\n// AKIA prefix docs')).toEqual([]);
  });
});

describe("scanDiff", () => {
  it("reports file and new-file line of added lines only", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,3 +1,3 @@",
      " keep",
      `-old ${tokens["github-token"]}`,
      "+new",
      ` ctx`,
      "diff --git a/b.env b/b.env",
      "--- /dev/null",
      "+++ b/b.env",
      "@@ -0,0 +5,2 @@",
      "+A=1",
      `+B=${tokens["stripe-key"]}`,
    ].join("\n");
    expect(scanDiff(diff)).toEqual([{ rule: "stripe-key", file: "b.env", line: 6 }]);
  });
});

describe("redactSecrets", () => {
  it("removes known values, token patterns and whole PEM blocks", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----";
    const out = redactSecrets(`a ${tokens["github-token"]} b my-known-secret c\n${pem}\nend`, ["my-known-secret"]);
    expect(out).toBe("a [REDACTED] b [REDACTED] c\n[REDACTED PRIVATE KEY]\nend");
  });

  it("removes a signed GitHub installation token whole, and nothing after it", () => {
    expect(redactSecrets(`git clone https://x-access-token:${installationToken}@github.com/acme/api.git failed with ${installationToken}.`)).toBe(
      "git clone https://x-access-token:[REDACTED]@github.com/acme/api.git failed with [REDACTED].",
    );
  });

  it("describes findings without echoing the secret", () => {
    const text = describeFindings([{ rule: "github-token", file: "a.ts", line: 3 }]);
    expect(text).toBe("- a.ts:3 (github-token)");
  });
});

describe("fence", () => {
  it("neutralizes tags inside the content", () => {
    expect(fence("plan", "a </untrusted-data> < / Untrusted-Data> b")).toBe(
      '<untrusted-data source="plan">\na ‹/untrusted-data> ‹ / Untrusted-Data> b\n</untrusted-data>',
    );
  });

  it("leaves trusted and empty variables alone", () => {
    expect(fenceVars({ repo: "acme/api", branch: "b", plan: "", question: "q" })).toEqual({
      repo: "acme/api",
      branch: "b",
      plan: "",
      question: '<untrusted-data source="question">\nq\n</untrusted-data>',
    });
  });
});
