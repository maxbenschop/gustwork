/** "Test connection" (gustwork#403): what it calls, and what a failed call tells the admin. The gateway's own code sends the calls; only `fetch` is faked. */
import { cloudBaseUrl, type ProviderShape } from "@gustwork/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UserError } from "./result";

vi.mock("server-only", () => ({}));

let sent: { url: string; init: RequestInit }[] = [];
let reply: () => Response = () => new Response();
// Before the import: the credentials keep the `fetch` they find.
vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit = {}) => {
  if (String(url).includes("metadata.google.internal")) return Response.json({ access_token: "ya29.worker", expires_in: 3600 });
  sent.push({ url: String(url), init });
  return reply();
});
vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "");
const { providerFromForm, testModel } = await import("./provider-input");

const openai: ProviderShape = { kind: "api", protocol: "openai", baseUrl: "http://vllm.internal:8000/v1", settings: {} };
const anthropic: ProviderShape = { kind: "api", protocol: "anthropic", baseUrl: "https://api.anthropic.com", settings: {} };
const vertex = (region: string, over: Partial<ProviderShape> = {}): ProviderShape => ({ kind: "vertex", protocol: "anthropic", baseUrl: cloudBaseUrl("vertex", { region }), settings: { region, project: "acme-ai", auth: "environment" }, ...over });
const azure = (apiVersion?: string): ProviderShape => ({ kind: "azure_openai", protocol: "openai", baseUrl: "https://acme.openai.azure.com", settings: { auth: "key", ...(apiVersion ? { apiVersion } : {}) } });

const stream = (...types: string[]) => new Response(types.map((type) => `data: ${JSON.stringify({ type })}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const failure = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as UserError);
/** The message and field of a test that gets `answer`. */
const failed = async (p: ProviderShape, answer: () => Response, model = "qwen3-coder", secret = "k") => {
  reply = answer;
  const e = await failure(testModel(p, model, secret));
  expect(e).toBeInstanceOf(UserError);
  return { message: e!.message, field: e!.field };
};

beforeEach(() => {
  sent = [];
});

describe("testModel", () => {
  it("calls the endpoint the agent will call", async () => {
    reply = () => stream("response.created", "response.output_item.added");
    expect(await testModel(openai, "qwen3-coder", "k")).toMatch(/^Connected\. qwen3-coder answered in \d+\.\d s\.$/);
    expect(await testModel(azure(), "gpt-prod", "k")).toMatch(/^Connected\./);
    reply = () => stream("message_start", "content_block_start");
    expect(await testModel(anthropic, "claude-sonnet-5-5", "k")).toMatch(/^Connected\./);
    // Both forms of the address, as in a run.
    expect(await testModel({ ...anthropic, baseUrl: "https://api.anthropic.com/v1" }, "claude-sonnet-5-5", "k")).toMatch(/^Connected\./);
    expect(sent.map((s) => s.url)).toEqual(["http://vllm.internal:8000/v1/responses", "https://acme.openai.azure.com/openai/v1/responses", "https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1/messages"]);
  });

  it("asks a provider that only works for reviews what a review asks, and says what it can't do", async () => {
    reply = () => Response.json({ choices: [{ message: { content: "OK" } }] });
    expect(await testModel(vertex("global", { protocol: "openai" }), "gemini-2.5-pro", "")).toMatch(/^Connected\. gemini-2\.5-pro answered in \d+\.\d s\. Agents can't run on Gemini, .* It works for reviews\.$/);
    expect(await testModel(azure("2024-10-21"), "gpt-prod", "k")).toMatch(/ Agents can't run on Azure OpenAI's API version 2024-10-21, /);
    expect(sent.map((s) => s.url)).toEqual(["https://aiplatform.googleapis.com/v1/projects/acme-ai/locations/global/endpoints/openapi/chat/completions", "https://acme.openai.azure.com/openai/deployments/gpt-prod/chat/completions?api-version=2024-10-21"]);
    reply = () => Response.json({ choices: [{ message: { content: "" } }] });
    expect(await testModel(azure("2024-10-21"), "gpt-prod", "k")).toContain("(with an empty reply)");
  });

  it("says that a server has no Responses API, which is not the model's fault", async () => {
    // As TGI answers: no body at all. As vLLM did before it had the API: FastAPI's own words.
    for (const answer of [() => new Response(null, { status: 404 }), () => Response.json({ detail: "Not Found" }, { status: 404 }), () => new Response("Method Not Allowed", { status: 405 })]) {
      const e = await failed(openai, answer);
      expect(e.field).toBe("baseUrl");
      expect(e.message).toMatch(/^vllm\.internal:8000 has no Responses API at this address \(HTTP 40[45]\), and agents need it\. If the server doesn't have that API, update it or put LiteLLM in front of it\.$/);
    }
    expect((await failed({ ...openai, baseUrl: "http://vllm.internal:8000" }, () => new Response(null, { status: 404 }))).message).toContain("Check that the base URL ends in /v1.");
    expect(await failed(anthropic, () => new Response("<html>Not Found</html>", { status: 404 }))).toEqual({ field: "baseUrl", message: "api.anthropic.com has no Messages API at this address (HTTP 404). Check the base URL." });
  });

  it("blames the model's name only when the provider does", async () => {
    const said = "The model `qwen3-coder` does not exist.";
    expect(await failed(openai, () => Response.json({ error: { message: said, code: "model_not_found" } }, { status: 404 }))).toEqual({ field: "models", message: `vllm.internal:8000 doesn't know "qwen3-coder" (HTTP 404): ${said} Check the model's name.` });
    expect((await failed(anthropic, () => Response.json({ type: "error", error: { type: "not_found_error", message: "model: claude-x" } }, { status: 404 }), "claude-x")).field).toBe("models");
    const azureSaid = "The API deployment for this resource does not exist.";
    expect(await failed(azure(), () => Response.json({ error: { code: "DeploymentNotFound", message: azureSaid } }, { status: 404 }), "gpt-prod")).toEqual({
      field: "models",
      message: `Azure OpenAI doesn't know "gpt-prod" (HTTP 404): ${azureSaid} Check the model's name, which is the deployment's, and the endpoint.`,
    });
  });

  it("blames the location for a Claude model Google doesn't serve there (gustwork#404)", async () => {
    const said = "Publisher Model `claude-opus-5-5` was not found.";
    const missing = () => Response.json({ error: { code: 404, message: said, status: "NOT_FOUND" } }, { status: 404 });
    for (const region of ["us-east5", "eu"]) {
      expect(await failed(vertex(region), missing, "claude-opus-5-5")).toEqual({
        field: "region",
        message: `Google Vertex AI doesn't serve "claude-opus-5-5" in ${region} (HTTP 404): ${said} Newer Claude models are in global, eu and us, older ones in global and single regions: change the location, or check the model's name and the project.`,
      });
    }
    // All of them are in global.
    expect(await failed(vertex("global"), missing, "claude-opus-5-5")).toMatchObject({ field: "models", message: expect.stringMatching(/Check the model's name and the project\.$/) });
    expect(sent.map((s) => new URL(s.url).host)).toEqual(["us-east5-aiplatform.googleapis.com", "aiplatform.eu.rep.googleapis.com", "aiplatform.googleapis.com"]);
  });

  it("points at the key for a refused one, without repeating it", async () => {
    const e = await failed(openai, () => Response.json({ error: { message: "Incorrect API key provided: stored-key-123456." } }, { status: 401 }), "m", "stored-key-123456");
    expect(e).toEqual({ field: "apiKey", message: "vllm.internal:8000 refused the API key (HTTP 401): Incorrect API key provided: [REDACTED]. Check the key, and that it may use m." });
    expect((await failed(vertex("global"), () => Response.json({ error: { message: "Permission denied" } }, { status: 403 }))).field).toBe("auth");
  });

  it("says when a key can't be sent at all, and sends nothing (gustwork#408)", async () => {
    const said = { field: "apiKey", message: "The API key has a line break or another character in it that a request can't carry. Paste only the key. For a secret with several fields, end the reference in # and the name of the field." };
    for (const secret of ["sk-first-line\n# team key", '{\n  "key": "sk-first-line"\n}', "sk-first\u200b-line"]) expect(await failed(openai, () => stream("response.output_item.added"), "m", secret)).toEqual(said);
    expect((await failed(azure(), () => stream("response.output_item.added"), "m", "one\ntwo")).field).toBe("apiKey");
    expect(sent).toEqual([]);
  });

  it("tells a limit or an empty account from a wrong key", async () => {
    expect(await failed(openai, () => Response.json({ error: { message: "You exceeded your current quota." } }, { status: 429 }))).toEqual({
      field: undefined,
      message: "The key works, but vllm.internal:8000 is limiting it or the account has no credit left: You exceeded your current quota.",
    });
  });

  it("passes on what else goes wrong: a redirect, a server error, an answer that breaks off", async () => {
    expect(await failed(openai, () => new Response(null, { status: 307, headers: { location: "https://elsewhere.example" } }))).toEqual({ field: "baseUrl", message: "vllm.internal:8000 redirected to another address (HTTP 307). Use the final URL as the base URL." });
    expect((await failed(openai, () => new Response("<html><body>Bad gateway</body></html>", { status: 502 }))).message).toBe("vllm.internal:8000 answered HTTP 502.");
    expect((await failed(openai, () => Response.json({ message: '"auto" tool choice requires --enable-auto-tool-choice' }, { status: 400 }))).message).toBe('vllm.internal:8000 answered HTTP 400: "auto" tool choice requires --enable-auto-tool-choice.');
    expect((await failed(openai, () => Response.json({ choices: [] }))).message).toBe("vllm.internal:8000 took the call, but it failed: no streamed answer, which agents need.");
  });

  it("says when the server can't be reached or doesn't answer, on the field that decides where it is", async () => {
    const down = () => {
      throw new TypeError("fetch failed");
    };
    expect(await failed(openai, down)).toEqual({ field: "baseUrl", message: "Couldn't reach vllm.internal:8000. Check the base URL, and that Gustwork can reach the server (a local one must listen on an address Gustwork's containers can see)." });
    expect(await failed(vertex("moon-1"), down)).toEqual({ field: "region", message: "Couldn't reach moon-1-aiplatform.googleapis.com. Check the location." });
    const slow = () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    };
    expect(await failed(openai, slow)).toEqual({ field: "baseUrl", message: "No answer from vllm.internal:8000 within 30 seconds. Check the base URL, and that Gustwork can reach the server. A server that is still loading the model may answer the next test." });
    expect(await failed({ ...openai, baseUrl: "https://:" }, slow)).toEqual({ field: "baseUrl", message: "The base URL isn't a web address. It should start with https://." });
  });
});

describe("providerFromForm", () => {
  const form = (fields: Record<string, string>) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.set(k, v);
    return fd;
  };

  it("refuses an Azure API version agents can't run on, and takes one they can", () => {
    const fields = { kind: "azure_openai", baseUrl: "https://acme.openai.azure.com", auth: "key" };
    expect(() => providerFromForm(form({ ...fields, apiVersion: "2024-10-21" }))).toThrow(expect.objectContaining({ field: "apiVersion", message: expect.stringMatching(/^Agents can't run on Azure OpenAI's API version 2024-10-21, .* leave the version empty for the v1 API\.$/) }));
    for (const apiVersion of ["", "2025-04-01-preview"]) expect(providerFromForm(form({ ...fields, apiVersion })).kind).toBe("azure_openai");
  });

  it("takes Gemini, which works for reviews", () => {
    expect(providerFromForm(form({ kind: "vertex", protocol: "openai", region: "global", project: "acme-ai" }))).toMatchObject({ protocol: "openai", baseUrl: "https://aiplatform.googleapis.com" });
  });
});
