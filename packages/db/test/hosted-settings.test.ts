import { describe, expect, it } from "vitest";
import { hostedSettingProblems, hostedTerms, hostedTermsProblem, hostedWorkerProblems } from "../src/tenancy";

const hosted = { GUSTWORK_HOSTED: "1", GUSTWORK_HOSTED_DOMAIN: "gustwork.example", GUSTWORK_KMS_URL: "https://vault.test/v1/transit", GUSTWORK_KMS_TOKEN: "t" };

describe("hostedSettingProblems", () => {
  it("has nothing to say off hosted, or about a clean hosted environment", () => {
    expect(hostedSettingProblems({ GUSTWORK_ALLOW_ACT_AS: "1", GUSTWORK_SLACK_BOT_TOKEN: "xoxb-1", GUSTWORK_SANDBOX_EGRESS: "open" })).toEqual([]);
    expect(hostedSettingProblems(hosted)).toEqual([]);
  });

  it("refuses act-as, open egress and a missing domain", () => {
    expect(hostedSettingProblems({ ...hosted, GUSTWORK_ALLOW_ACT_AS: "1" })[0]).toContain("GUSTWORK_ALLOW_ACT_AS");
    expect(hostedSettingProblems({ ...hosted, GUSTWORK_SANDBOX_EGRESS: "open" })[0]).toContain("GUSTWORK_SANDBOX_EGRESS=open");
    expect(hostedSettingProblems({ GUSTWORK_HOSTED: "1" })[0]).toContain("GUSTWORK_HOSTED_DOMAIN");
  });

  it("refuses to run without a key management service for organization data keys (HALL-53)", () => {
    const { GUSTWORK_KMS_URL: _url, ...noKms } = hosted;
    expect(hostedSettingProblems(noKms)).toEqual([expect.stringContaining("GUSTWORK_KMS_URL is not set")]);
    expect(hostedSettingProblems({ ...hosted, GUSTWORK_KMS_TOKEN: "" })).toEqual([expect.stringContaining("GUSTWORK_KMS_TOKEN is not set")]);
    expect(hostedSettingProblems({ ...hosted, GUSTWORK_ORGANIZATION_KEYS: "0" })).toEqual([expect.stringContaining("GUSTWORK_ORGANIZATION_KEYS=0")]);
  });

  it.each([
    "GUSTWORK_SLACK_BOT_TOKEN",
    "GUSTWORK_SLACK_SIGNING_SECRET",
    "GUSTWORK_SLACK_API_URL",
    "GUSTWORK_LINEAR_API_KEY",
    "GUSTWORK_LINEAR_WEBHOOK_SECRET",
    "GUSTWORK_JIRA_URL",
    "GUSTWORK_JIRA_EMAIL",
    "GUSTWORK_JIRA_API_TOKEN",
    "GUSTWORK_JIRA_WEBHOOK_SECRET",
  ])("refuses the install-wide %s", (name) => {
    const problems = hostedSettingProblems({ ...hosted, [name]: "x" });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(name);
    expect(problems[0]).toContain("every organization would share");
  });

  it("names every shared variable in one problem, and ignores empty ones", () => {
    const problems = hostedSettingProblems({ ...hosted, GUSTWORK_SLACK_BOT_TOKEN: "x", GUSTWORK_JIRA_URL: "https://jira.example", GUSTWORK_LINEAR_API_KEY: "" });
    expect(problems).toEqual([expect.stringMatching(/^GUSTWORK_JIRA_URL, GUSTWORK_SLACK_BOT_TOKEN are set/)]);
  });
});

describe("hostedWorkerProblems", () => {
  it("has nothing to say off hosted", () => {
    expect(hostedWorkerProblems({})).toEqual([]);
    expect(hostedWorkerProblems({ GUSTWORK_SANDBOX_PROVIDER: "docker" })).toEqual([]);
  });

  it("refuses Docker, named or by default", () => {
    const named = hostedWorkerProblems({ ...hosted, GUSTWORK_SANDBOX_PROVIDER: "docker" });
    expect(named).toEqual([expect.stringContaining("GUSTWORK_SANDBOX_PROVIDER is docker")]);
    expect(named[0]).toContain("firecracker");
    expect(named[0]).toContain("kubernetes with a sandboxed RuntimeClass");
    expect(hostedWorkerProblems(hosted)).toEqual([expect.stringContaining("not set, which means docker")]);
  });

  it("allows Firecracker only with the jailer", () => {
    expect(hostedWorkerProblems({ ...hosted, GUSTWORK_SANDBOX_PROVIDER: "firecracker" })).toEqual([expect.stringContaining("GUSTWORK_FIRECRACKER_JAILER")]);
    expect(hostedWorkerProblems({ ...hosted, GUSTWORK_SANDBOX_PROVIDER: "firecracker", GUSTWORK_FIRECRACKER_JAILER: "off" })).toHaveLength(1);
    expect(hostedWorkerProblems({ ...hosted, GUSTWORK_SANDBOX_PROVIDER: "firecracker", GUSTWORK_FIRECRACKER_JAILER: "/usr/bin/jailer" })).toEqual([]);
  });

  it("allows Kubernetes only with a sandboxed RuntimeClass", () => {
    const k8s = { ...hosted, GUSTWORK_SANDBOX_PROVIDER: "kubernetes" };
    expect(hostedWorkerProblems(k8s)).toEqual([expect.stringContaining("GUSTWORK_K8S_RUNTIME_CLASS")]);
    expect(hostedWorkerProblems({ ...k8s, GUSTWORK_K8S_RUNTIME_CLASS: "gvisor" })).toEqual([]);
    expect(hostedWorkerProblems({ ...k8s, GUSTWORK_K8S_RUNTIME_CLASS: "kata" })).toEqual([]);
    expect(hostedWorkerProblems({ ...k8s, GUSTWORK_K8S_RUNTIME_CLASS: "runc-like", GUSTWORK_K8S_ISOLATION: "container" })).toEqual([expect.stringContaining("GUSTWORK_K8S_ISOLATION=container")]);
  });
});

describe("hostedTerms", () => {
  const terms = { GUSTWORK_TERMS_URL: "https://gustwork.example/terms", GUSTWORK_PRIVACY_URL: "https://gustwork.example/privacy", GUSTWORK_TERMS_VERSION: " 2027-01-15 " };

  it("is null off hosted, even when set", () => {
    expect(hostedTerms(terms)).toBeNull();
    expect(hostedTermsProblem(terms)).toBeNull();
  });

  it("needs all three settings, with web addresses", () => {
    expect(hostedTerms({ ...hosted, ...terms })).toEqual({ termsUrl: "https://gustwork.example/terms", privacyUrl: "https://gustwork.example/privacy", version: "2027-01-15" });
    expect(hostedTermsProblem({ ...hosted, ...terms })).toBeNull();
    expect(hostedTerms({ ...hosted, ...terms, GUSTWORK_TERMS_VERSION: "" })).toBeNull();
    expect(hostedTerms({ ...hosted, ...terms, GUSTWORK_PRIVACY_URL: "javascript:alert(1)" })).toBeNull();
    expect(hostedTermsProblem({ ...hosted, ...terms, GUSTWORK_PRIVACY_URL: "/privacy" })).toMatch(/^GUSTWORK_PRIVACY_URL is not set/);
    expect(hostedTermsProblem(hosted)).toMatch(/^GUSTWORK_TERMS_URL, GUSTWORK_PRIVACY_URL, GUSTWORK_TERMS_VERSION are not set/);
  });
});
