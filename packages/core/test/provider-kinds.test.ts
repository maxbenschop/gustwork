import { describe, expect, it } from "vitest";
import { compactConfigItem, parseConfig, planConfig, type Config, type FullConfig } from "../src/config";
import { agentProblem, cloudBaseUrl, cloudHostProblem, resolveProvider } from "../src/provider-kinds";

const value = (r: ReturnType<typeof resolveProvider>) => {
  if (!r.ok) throw new Error(`${r.field}: ${r.message}`);
  return r.value;
};
const field = (r: ReturnType<typeof resolveProvider>) => (r.ok ? null : r.field);

describe("resolveProvider", () => {
  it("leaves an API endpoint as it is", () => {
    expect(value(resolveProvider({ protocol: "openai", baseUrl: "http://localhost:11434/v1", settings: { region: "ignored" } }))).toEqual({ kind: "api", protocol: "openai", baseUrl: "http://localhost:11434/v1", settings: {} });
    expect(field(resolveProvider({ kind: "api", baseUrl: "https://x" }))).toBe("protocol");
    expect(field(resolveProvider({ kind: "api", protocol: "anthropic", baseUrl: "x" }))).toBe("baseUrl");
    expect(field(resolveProvider({ kind: "sagemaker" }))).toBe("kind");
  });

  it("fills in what Bedrock implies: the Anthropic API, the region's endpoint, the worker's role", () => {
    expect(value(resolveProvider({ kind: "bedrock", settings: { region: "eu-west-1" } }))).toEqual({ kind: "bedrock", protocol: "anthropic", baseUrl: "https://bedrock-runtime.eu-west-1.amazonaws.com", settings: { auth: "environment", region: "eu-west-1" } });
    expect(value(resolveProvider({ kind: "bedrock", settings: { region: "us-east-1", auth: "key", accessKeyId: "AKIAIOSFODNN7EXAMPLE", project: "ignored" } })).settings).toEqual({ auth: "key", region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE" });
    expect(field(resolveProvider({ kind: "bedrock", settings: {} }))).toBe("region");
    expect(field(resolveProvider({ kind: "bedrock", protocol: "openai", settings: { region: "us-east-1" } }))).toBe("protocol");
    expect(field(resolveProvider({ kind: "bedrock", settings: { region: "us-east-1", auth: "key" } }))).toBe("accessKeyId");
    // A PrivateLink endpoint is still AWS's; anything else never gets a signed request.
    expect(value(resolveProvider({ kind: "bedrock", baseUrl: "https://vpce-1.bedrock-runtime.us-east-1.vpce.amazonaws.com/", settings: { region: "us-east-1" } })).baseUrl).toBe("https://vpce-1.bedrock-runtime.us-east-1.vpce.amazonaws.com");
    expect(field(resolveProvider({ kind: "bedrock", baseUrl: "https://bedrock.attacker.example", settings: { region: "us-east-1" } }))).toBe("baseUrl");
    expect(field(resolveProvider({ kind: "bedrock", baseUrl: "http://bedrock-runtime.us-east-1.amazonaws.com", settings: { region: "us-east-1" } }))).toBe("baseUrl");
  });

  it("serves Claude or Gemini on Vertex AI, in a project and a location", () => {
    expect(value(resolveProvider({ kind: "vertex", settings: { region: "us-east5", project: "acme-ai" } }))).toMatchObject({ protocol: "anthropic", baseUrl: "https://us-east5-aiplatform.googleapis.com" });
    expect(value(resolveProvider({ kind: "vertex", protocol: "openai", settings: { region: "global", project: "acme-ai", auth: "key" } }))).toMatchObject({ protocol: "openai", baseUrl: "https://aiplatform.googleapis.com", settings: { auth: "key" } });
    expect(field(resolveProvider({ kind: "vertex", settings: { region: "us-east5" } }))).toBe("project");
  });

  it("gives Vertex AI's multi-region locations the hosts Google serves them at", () => {
    const base = (region: string, baseUrl?: string) => value(resolveProvider({ kind: "vertex", baseUrl, settings: { region, project: "acme-ai" } })).baseUrl;
    expect(["global", "eu", "us", "europe-west1"].map((r) => base(r))).toEqual([
      "https://aiplatform.googleapis.com",
      "https://aiplatform.eu.rep.googleapis.com",
      "https://aiplatform.us.rep.googleapis.com",
      "https://europe-west1-aiplatform.googleapis.com",
    ]);
    // What was saved for them before gustwork#404 answers 404 to everything, so saving again never keeps it.
    expect(base("eu", "https://eu-aiplatform.googleapis.com/")).toBe("https://aiplatform.eu.rep.googleapis.com");
    // An endpoint of the customer's own is theirs to choose.
    expect(base("eu", "https://aiplatform-acme.p.googleapis.com")).toBe("https://aiplatform-acme.p.googleapis.com");
  });

  it("takes Azure OpenAI's resource endpoint, with or without the API's path", () => {
    expect(value(resolveProvider({ kind: "azure_openai", baseUrl: "https://acme.openai.azure.com/openai/v1/", settings: { auth: "key", apiVersion: "2024-10-21" } }))).toEqual({ kind: "azure_openai", protocol: "openai", baseUrl: "https://acme.openai.azure.com", settings: { auth: "key", apiVersion: "2024-10-21" } });
    expect(field(resolveProvider({ kind: "azure_openai", settings: {} }))).toBe("baseUrl");
    expect(field(resolveProvider({ kind: "azure_openai", baseUrl: "https://acme.openai.azure.com", settings: { apiVersion: "next week?" } }))).toBe("apiVersion");
    expect(field(resolveProvider({ kind: "azure_openai", baseUrl: "https://acme.openai.azure.com.attacker.example", settings: {} }))).toBe("baseUrl");
  });

  it("knows each cloud's hosts", () => {
    expect(cloudBaseUrl("bedrock", { region: "cn-north-1" })).toBe("https://bedrock-runtime.cn-north-1.amazonaws.com.cn");
    expect(cloudHostProblem("vertex", "https://us-east5-aiplatform.googleapis.com")).toBeUndefined();
    expect(cloudHostProblem("vertex", "https://googleapis.com.attacker.example")).toMatch(/not an Google Vertex AI address|not a/);
    expect(cloudHostProblem("bedrock", "https://amazonaws.com")).toBeDefined();
  });
});

describe("agentProblem", () => {
  const azure = (apiVersion?: string) => agentProblem({ kind: "azure_openai", protocol: "openai", settings: { auth: "key", apiVersion } });

  it("says that no agent runs on Gemini, which Vertex AI serves without the Responses API", () => {
    const settings = { region: "global", project: "acme-ai" };
    expect(agentProblem({ kind: "vertex", protocol: "openai", settings })).toEqual({ field: "protocol", message: expect.stringMatching(/^Agents can't run on Gemini.*Responses API.*works for reviews/) });
    expect(agentProblem({ kind: "vertex", protocol: "anthropic", settings })).toBeNull();
  });

  it("wants an Azure OpenAI version that has the Responses API, or none", () => {
    for (const v of ["2024-10-21", "2023-05-15", "2025-02-01-preview"]) expect(azure(v), v).toEqual({ field: "apiVersion", message: expect.stringContaining(`API version ${v}`) });
    expect(azure("2024-10-21")!.message).toMatch(/2025-03-01-preview or later, or leave the version empty/);
    for (const v of [undefined, "2025-03-01-preview", "2025-04-01-preview", "2026-01-01", "preview"]) expect(azure(v), v).toBeNull();
  });

  it("leaves the rest to the connection test", () => {
    expect(agentProblem({ kind: "api", protocol: "openai", settings: {} })).toBeNull();
    expect(agentProblem({ kind: "api", protocol: "anthropic", settings: {} })).toBeNull();
    expect(agentProblem({ kind: "bedrock", protocol: "anthropic", settings: { region: "us-east-1" } })).toBeNull();
  });
});

describe("cloud providers in a configuration file", () => {
  const FILE = `version: 1
providers:
  - name: Bedrock
    kind: bedrock
    region: us-east-1
    models: ["us.anthropic.claude-sonnet-5-5-v1:0"]
  - name: Azure
    kind: azure_openai
    baseUrl: https://acme.openai.azure.com
    apiVersion: "2024-10-21"
    auth: key
    models: [gpt-5-prod]
    apiKey: { secretRef: azure-key }
`;
  const empty: FullConfig = { providers: [], environments: [], mcpServers: [], roles: [], teams: [], budgets: [], reviewers: [], ownershipRules: [], workspaces: [] };

  it("reads them with what their kind implies filled in, and writes them back short", () => {
    const config = parseConfig(FILE);
    const [azure, bedrock] = config.providers!;
    expect(bedrock).toMatchObject({ kind: "bedrock", protocol: "anthropic", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com", region: "us-east-1", auth: "environment" });
    expect(azure).toMatchObject({ kind: "azure_openai", protocol: "openai", auth: "key", apiVersion: "2024-10-21" });
    expect(compactConfigItem("providers", bedrock!)).toEqual({ name: "Bedrock", kind: "bedrock", protocol: "anthropic", region: "us-east-1", auth: "environment", models: ["us.anthropic.claude-sonnet-5-5-v1:0"], enabled: true });
    expect(compactConfigItem("providers", parseConfig("version: 1\nproviders: [{ name: A, protocol: openai, baseUrl: https://x.example, models: [m] }]").providers![0]!)).not.toHaveProperty("kind");
    expect(planConfig(empty, new Map(), config, { "azure-key": "k" }).errors).toEqual([]);
  });

  it("says which key is wrong", () => {
    expect(() => parseConfig(FILE.replace("region: us-east-1", "region: US EAST"))).toThrow(/providers\[0\]\.region/);
    expect(() => parseConfig(FILE.replace("    baseUrl: https://acme.openai.azure.com\n", ""))).toThrow(/providers\[1\]\.baseUrl/);
  });

  it("notes a provider that no agent can run on, and still accepts it for reviews", () => {
    const plan = planConfig(empty, new Map(), parseConfig(FILE), { "azure-key": "k" });
    expect(plan.errors).toEqual([]);
    expect(plan.notes).toEqual([expect.stringMatching(/^Provider Azure: Agents can't run on Azure OpenAI's API version 2024-10-21/)]);
    expect(planConfig(empty, new Map(), parseConfig(FILE.replace('    apiVersion: "2024-10-21"\n', "")), { "azure-key": "k" }).notes).toEqual([]);
  });

  it("wants a secret exactly when the credentials are stored", () => {
    const withKey = parseConfig(FILE.replace("    models: [\"us.anthropic.claude-sonnet-5-5-v1:0\"]\n", "    models: [m]\n    apiKey: { secretRef: aws }\n")) as Config;
    expect(planConfig(empty, new Map(), withKey).errors.join("\n")).toMatch(/Bedrock uses the worker's own identity/);
    const withoutKey = parseConfig(FILE.replace("    apiKey: { secretRef: azure-key }\n", "")) as Config;
    expect(planConfig(empty, new Map(), withoutKey).errors.join("\n")).toMatch(/Azure uses stored credentials/);
  });
});
