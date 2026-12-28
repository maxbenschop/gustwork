import { createVerify, generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventStreamDecoder, signAws } from "../src/aws";
import { completeDirect } from "../src/chat";
import { CloudCredentials } from "../src/credentials";
import { type CallRecord, ModelGateway, type Route } from "../src/gateway";
import { parsePrices, priceFor, vendorModelName } from "../src/pricing";
import { probeAgent } from "../src/probe";

/** One AWS event stream message with string headers. Checksums are left zero: the decoder doesn't read them. */
function frame(headers: Record<string, string>, payload: string): Buffer {
  const h = Buffer.concat(
    Object.entries(headers).map(([k, v]) => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(Buffer.byteLength(v));
      return Buffer.concat([Buffer.from([Buffer.byteLength(k)]), Buffer.from(k), Buffer.from([7]), len, Buffer.from(v)]);
    }),
  );
  const p = Buffer.from(payload);
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(16 + h.length + p.length, 0);
  prelude.writeUInt32BE(h.length, 4);
  return Buffer.concat([prelude, h, p, Buffer.alloc(4)]);
}
const chunk = (event: object) => frame({ ":event-type": "chunk", ":content-type": "application/json", ":message-type": "event" }, JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString("base64") }));

describe("signAws", () => {
  it("matches the signature in AWS's own example", () => {
    const headers = signAws({
      method: "GET",
      url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: "",
      credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
      region: "us-east-1",
      service: "iam",
      now: Date.UTC(2015, 7, 30, 12, 36, 0),
    });
    expect(headers["x-amz-date"]).toBe("20150830T123600Z");
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
    );
  });

  it("signs the session token of temporary credentials", () => {
    const h = signAws({ method: "POST", url: "https://bedrock-runtime.us-east-1.amazonaws.com/model/a%3A0/invoke", headers: {}, body: "{}", credentials: { accessKeyId: "ASIA", secretAccessKey: "s", sessionToken: "tok" }, region: "us-east-1", service: "bedrock", now: 0 });
    expect(h["x-amz-security-token"]).toBe("tok");
    expect(h.authorization).toContain("SignedHeaders=host;x-amz-date;x-amz-security-token");
    expect(h.host).toBeUndefined();
  });
});

describe("EventStreamDecoder", () => {
  it("reads messages that arrive split across chunks", () => {
    const all = Buffer.concat([chunk({ type: "ping" }), chunk({ type: "message_stop" })]);
    const d = new EventStreamDecoder();
    const out = [...d.push(all.subarray(0, 7)), ...d.push(all.subarray(7, 90)), ...d.push(all.subarray(90))];
    expect(out).toHaveLength(2);
    expect(out[0]!.headers[":message-type"]).toBe("event");
    expect(JSON.parse(Buffer.from(JSON.parse(out[1]!.payload.toString()).bytes, "base64").toString())).toEqual({ type: "message_stop" });
  });

  it("refuses a frame that can't be one", () => {
    expect(() => new EventStreamDecoder().push(Buffer.alloc(12))).toThrow(/malformed/);
  });
});

describe("prices", () => {
  it("knows a cloud's name for a model in the built-in list", () => {
    expect(vendorModelName("us.anthropic.claude-sonnet-5-5-20260301-v1:0")).toBe("claude-sonnet-5-5");
    expect(vendorModelName("anthropic.claude-opus-5-5-v1")).toBe("claude-opus-5-5");
    expect(vendorModelName("arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.anthropic.claude-haiku-5-5-20260101-v1:0")).toBe("claude-haiku-5-5");
    expect(vendorModelName("claude-sonnet-5-5@20260301")).toBe("claude-sonnet-5-5");
    expect(vendorModelName("gpt-5")).toBe("gpt-5");
    expect(priceFor("us.anthropic.claude-sonnet-5-5-20260301-v1:0")).toEqual(priceFor("claude-sonnet-5-5"));
    expect(priceFor("us.anthropic.claude-sonnet-5-5-20260301-v1:0", { "us.anthropic.claude-sonnet-5-5-20260301-v1:0": { input: 9, output: 9 } })).toEqual({ input: 9, output: 9 });
  });

  it("reads prices for model names with colons in them", () => {
    expect(parsePrices("anthropic.claude-sonnet-5-5-v1:0: 3/15\narn:aws:bedrock:us-east-1:1:application-inference-profile/abc : 1/2")).toEqual({
      "anthropic.claude-sonnet-5-5-v1:0": { input: 3, output: 15 },
      "arn:aws:bedrock:us-east-1:1:application-inference-profile/abc": { input: 1, output: 2 },
    });
  });
});

// ── Through the gateway ──────────────────────────────────────────────────────

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  redirect?: string;
}
let sent: Sent[] = [];
let reply: (s: Sent) => Response = () => new Response("no reply queued", { status: 500 });
const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const body = init?.body ? JSON.parse(Buffer.from(init.body as Uint8Array).toString("utf8")) : {};
  const s: Sent = { url: String(url), method: init?.method ?? "GET", headers: init?.headers as Record<string, string>, body, redirect: init?.redirect };
  sent.push(s);
  return reply(s);
}) as typeof fetch;

/** The identity services a worker would reach, answered from memory. */
let identityCalls: { url: string; init?: RequestInit }[] = [];
let clock = Date.UTC(2026, 0, 1);
const identityFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = String(url);
  identityCalls.push({ url: u, init });
  if (u.startsWith("https://sts.")) {
    return new Response(`<AssumeRoleWithWebIdentityResponse><Credentials><AccessKeyId>ASIAROLE</AccessKeyId><SecretAccessKey>role-secret</SecretAccessKey><SessionToken>role-session</SessionToken><Expiration>${new Date(clock + 3600_000).toISOString()}</Expiration></Credentials></AssumeRoleWithWebIdentityResponse>`);
  }
  if (u.includes("metadata.google.internal")) return Response.json({ access_token: "ya29.workload", expires_in: 3600, token_type: "Bearer" });
  if (u.startsWith("https://oauth2.googleapis.com/token")) return Response.json({ access_token: "ya29.from-key", expires_in: 3600 });
  if (u.startsWith("https://login.microsoftonline.com/")) return Response.json({ access_token: "entra-token", expires_in: 3600 });
  return new Response("not found", { status: 404 });
}) as typeof fetch;

const IRSA = { AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/secrets/eks.amazonaws.com/serviceaccount/token", AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/gustwork-worker", AWS_REGION: "eu-west-1" };
const AKS = { AZURE_FEDERATED_TOKEN_FILE: "/var/run/secrets/azure/tokens/azure-identity-token", AZURE_CLIENT_ID: "client-1", AZURE_TENANT_ID: "tenant-1" };
const credentials = (env: Record<string, string> = { ...IRSA, ...AKS }, over: { allowEnvironment?: boolean } = {}) =>
  new CloudCredentials({ fetch: identityFetch, now: () => clock, env, readFile: async (path) => `token-from:${path}`, ...over });

let gateway: ModelGateway;
let server: Server;
let gwUrl: string;
const records: CallRecord[] = [];

beforeAll(async () => {
  server = createServer((req, res) => gateway.handler(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  gwUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => void server.close());
beforeEach(() => {
  sent = [];
  identityCalls = [];
  records.length = 0;
  clock = Date.UTC(2026, 0, 1);
  gateway = new ModelGateway({ fetch: fakeFetch, sleep: async () => {}, now: () => clock, retries: 0, credentials: credentials() });
});

const BEDROCK_MODEL = "us.anthropic.claude-sonnet-5-5-20260301-v1:0";
const bedrock = (over: Partial<Route> = {}): Route => ({
  providerId: "p-bedrock",
  providerName: "Bedrock",
  model: BEDROCK_MODEL,
  protocol: "anthropic",
  kind: "bedrock",
  settings: { region: "us-east-1", auth: "environment" },
  baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
  apiKey: "",
  ...over,
});
const vertex = (over: Partial<Route> = {}): Route => ({
  providerId: "p-vertex",
  providerName: "Vertex",
  model: "claude-sonnet-5-5@20260301",
  protocol: "anthropic",
  kind: "vertex",
  settings: { region: "us-east5", project: "acme-ai", auth: "environment" },
  baseUrl: "https://us-east5-aiplatform.googleapis.com",
  apiKey: "",
  ...over,
});
const azure = (over: Partial<Route> = {}): Route => ({
  providerId: "p-azure",
  providerName: "Azure",
  model: "gpt-5-prod",
  protocol: "openai",
  kind: "azure_openai",
  settings: { auth: "key", apiVersion: "2024-10-21" },
  baseUrl: "https://acme.openai.azure.com",
  apiKey: "azure-key",
  ...over,
});

const grant = (routes: Route[]) => gateway.grant({ runId: "run-1", routes, record: (c) => void records.push(c) });
const call = (g: { key: string }, path: string, body: Record<string, unknown> | undefined, headers: Record<string, string> = {}, anthropic = true) =>
  fetch(`${gwUrl}/model${path}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(anthropic ? { "x-api-key": g.key, "anthropic-version": "2023-06-01" } : { authorization: `Bearer ${g.key}` }), ...headers },
    body: body && JSON.stringify(body),
  });
const MESSAGE = { id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 1000, output_tokens: 200 } };

describe("Bedrock", () => {
  it("sends a Messages call as a signed InvokeModel, with the worker's IAM role and no static key", async () => {
    reply = () => Response.json(MESSAGE, { headers: { "x-amzn-requestid": "req-1" } });
    const g = grant([bedrock()]);
    expect(g.access("http://gw")).toMatchObject({ model: BEDROCK_MODEL, protocol: "anthropic", platform: "bedrock" });
    const res = await call(g, "/v1/messages", { model: BEDROCK_MODEL, max_tokens: 64, messages: [{ role: "user", content: "hi" }] }, { "anthropic-beta": "a-2025, b-2025" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: "msg_1" });

    const [s] = sent;
    expect(s!.url).toBe(`https://bedrock-runtime.us-east-1.amazonaws.com/model/${encodeURIComponent(BEDROCK_MODEL)}/invoke`);
    expect(s!.body).toEqual({ anthropic_version: "bedrock-2023-05-31", anthropic_beta: ["a-2025", "b-2025"], max_tokens: 64, messages: [{ role: "user", content: "hi" }] });
    expect(s!.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=ASIAROLE\/20260101\/us-east-1\/bedrock\/aws4_request, SignedHeaders=.*x-amz-security-token, Signature=[0-9a-f]{64}$/);
    expect(s!.headers["x-amz-security-token"]).toBe("role-session");
    expect(s!.headers["x-api-key"]).toBeUndefined();
    expect(JSON.stringify(s)).not.toContain(g.key);

    // The role came from the pod's web identity token (IRSA), exchanged at the region's STS.
    expect(identityCalls).toHaveLength(1);
    expect(identityCalls[0]!.url).toBe("https://sts.eu-west-1.amazonaws.com/");
    const form = new URLSearchParams(String(identityCalls[0]!.init!.body));
    expect(Object.fromEntries(form)).toMatchObject({ Action: "AssumeRoleWithWebIdentity", RoleArn: IRSA.AWS_ROLE_ARN, WebIdentityToken: `token-from:${IRSA.AWS_WEB_IDENTITY_TOKEN_FILE}` });

    // Tokens and cost are metered like a direct provider's: the list price, and 10 percent for a profile that stays in the US (gustwork#399).
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ providerId: "p-bedrock", model: BEDROCK_MODEL, status: 200, usage: { inputTokens: 1000, outputTokens: 200 } });
    expect(records[0]!.costUsd).toBeCloseTo((1.1 * (1000 * 2 + 200 * 10)) / 1e6, 10);
  });

  it("turns Bedrock's event stream into Anthropic's server-sent events and meters them", async () => {
    const events = [
      { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 50, output_tokens: 1 } } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } },
      { type: "message_stop", "amazon-bedrock-invocationMetrics": { inputTokenCount: 50 } },
    ];
    reply = () => new Response(Buffer.concat(events.map(chunk)), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    const g = grant([bedrock()]);
    const res = await call(g, "/v1/messages", { model: BEDROCK_MODEL, max_tokens: 64, stream: true, messages: [] });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const text = await res.text();
    expect(text.split("\n\n").filter(Boolean).map((e) => e.split("\n")[0])).toEqual(["event: message_start", "event: content_block_delta", "event: message_delta", "event: message_stop"]);
    expect(text).toContain(`data: ${JSON.stringify(events[1])}`);
    expect(sent[0]!.url).toMatch(/\/invoke-with-response-stream$/);
    expect(sent[0]!.body.stream).toBeUndefined();
    expect(sent[0]!.headers.accept).toBe("application/vnd.amazon.eventstream");
    await expect.poll(() => records[0]?.usage).toMatchObject({ inputTokens: 50, outputTokens: 7 });
  });

  it("reports an exception inside the stream as an Anthropic error event", async () => {
    reply = () => new Response(frame({ ":message-type": "exception", ":exception-type": "throttlingException" }, JSON.stringify({ message: "slow down" })), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    const text = await (await call(grant([bedrock()]), "/v1/messages", { model: BEDROCK_MODEL, stream: true, messages: [] })).text();
    expect(text).toBe(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } })}\n\n`);
  });

  it("gives AWS's errors the shape Anthropic clients read", async () => {
    reply = () => Response.json({ message: "The provided model identifier is invalid." }, { status: 400 });
    const res = await call(grant([bedrock()]), "/v1/messages", { model: BEDROCK_MODEL, messages: [] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ type: "error", error: { type: "invalid_request_error", message: "The provided model identifier is invalid." } });
  });

  it("uses a stored access key when the provider has one, and falls back when throttled", async () => {
    reply = (s) => (s.url.includes("amazonaws.com") ? Response.json({ message: "Too many requests" }, { status: 429 }) : Response.json(MESSAGE));
    const g = grant([bedrock({ settings: { region: "eu-central-1", auth: "key", accessKeyId: "AKIASTORED" }, apiKey: "stored-secret", baseUrl: "https://bedrock-runtime.eu-central-1.amazonaws.com" }), { providerId: "p-direct", providerName: "Anthropic", model: "claude-sonnet-5-5", protocol: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "sk-ant" }]);
    const res = await call(g, "/v1/messages", { model: BEDROCK_MODEL, max_tokens: 8, messages: [] });
    expect(res.status).toBe(200);
    expect(sent[0]!.headers.authorization).toContain("Credential=AKIASTORED/20260101/eu-central-1/bedrock/aws4_request");
    expect(sent[0]!.headers["x-amz-security-token"]).toBeUndefined();
    expect(identityCalls).toHaveLength(0);
    expect(sent[1]).toMatchObject({ url: "https://api.anthropic.com/v1/messages", body: { model: "claude-sonnet-5-5", max_tokens: 8 } });
    expect(sent[1]!.headers["x-api-key"]).toBe("sk-ant");
    expect(records.map((r) => [r.providerId, r.status, r.fallback])).toEqual([["p-bedrock", 429, false], ["p-direct", 200, true]]);
  });

  it("counts tokens with CountTokens and lists the run's own model", async () => {
    reply = () => Response.json({ inputTokens: 42 });
    const g = grant([bedrock()]);
    expect(await (await call(g, "/v1/messages/count_tokens", { model: BEDROCK_MODEL, messages: [{ role: "user", content: "hi" }] })).json()).toEqual({ input_tokens: 42 });
    expect(sent[0]!.url).toMatch(/\/count-tokens$/);
    const inner = JSON.parse(Buffer.from((sent[0]!.body.input as { invokeModel: { body: string } }).invokeModel.body, "base64").toString());
    expect(inner).toEqual({ anthropic_version: "bedrock-2023-05-31", max_tokens: 1, messages: [{ role: "user", content: "hi" }] });

    const models = (await (await call(g, "/v1/models", undefined)).json()) as { data: { id: string }[] };
    expect(models.data.map((m) => m.id)).toEqual([BEDROCK_MODEL]);
    expect(sent).toHaveLength(1);
  });

  it("refreshes the role's credentials before they expire, and not before", async () => {
    reply = () => Response.json(MESSAGE);
    const g = grant([bedrock()]);
    const body = { model: BEDROCK_MODEL, max_tokens: 8, messages: [] };
    await call(g, "/v1/messages", body);
    clock += 30 * 60_000;
    await call(g, "/v1/messages", body);
    expect(identityCalls).toHaveLength(1);
    clock += 26 * 60_000;
    await call(g, "/v1/messages", body);
    expect(identityCalls).toHaveLength(2);
  });

  it("never signs a request to an address that isn't AWS's", async () => {
    const g = grant([bedrock({ baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com.evil.example" })]);
    const res = await call(g, "/v1/messages", { model: BEDROCK_MODEL, messages: [] });
    expect(res.status).toBe(502);
    expect(sent).toHaveLength(0);
    expect(identityCalls).toHaveLength(0);
    expect(records[0]!.error).toContain("is not an Amazon Bedrock address");
  });

  it("does not use the worker's identity where that is turned off", async () => {
    gateway = new ModelGateway({ fetch: fakeFetch, sleep: async () => {}, retries: 0, credentials: credentials(undefined, { allowEnvironment: false }) });
    const res = await call(grant([bedrock()]), "/v1/messages", { model: BEDROCK_MODEL, messages: [] });
    expect(res.status).toBe(502);
    expect(sent).toHaveLength(0);
    expect(identityCalls).toHaveLength(0);
    expect(records[0]!.error).toMatch(/no credentials for Bedrock: this install does not let providers use the worker's own AWS identity/);
  });
});

describe("An Anthropic address", () => {
  it("may end in /v1, which the API's paths start with already (gustwork#403)", async () => {
    reply = () => Response.json(MESSAGE);
    for (const baseUrl of ["https://api.anthropic.com", "https://api.anthropic.com/v1", "https://api.anthropic.com/v1/"]) {
      await call(grant([{ providerId: "p", providerName: "Anthropic", model: "claude-sonnet-5-5", protocol: "anthropic", baseUrl, apiKey: "sk-ant" }]), "/v1/messages", { model: "claude-sonnet-5-5", messages: [] });
    }
    expect(sent.map((s) => s.url)).toEqual(Array(3).fill("https://api.anthropic.com/v1/messages"));
  });
});

describe("Vertex AI", () => {
  it("sends Claude calls to rawPredict with a Workload Identity token", async () => {
    reply = () => Response.json(MESSAGE);
    const g = grant([vertex()]);
    await call(g, "/v1/messages", { model: "claude-sonnet-5-5@20260301", max_tokens: 8, messages: [] }, { "anthropic-beta": "a-2025" });
    await call(g, "/v1/messages", { model: "claude-sonnet-5-5@20260301", max_tokens: 8, stream: true, messages: [] });
    await call(g, "/v1/messages/count_tokens", { model: "claude-sonnet-5-5@20260301", messages: [] });
    const base = "https://us-east5-aiplatform.googleapis.com/v1/projects/acme-ai/locations/us-east5/publishers/anthropic/models";
    expect(sent.map((s) => s.url)).toEqual([`${base}/claude-sonnet-5-5@20260301:rawPredict`, `${base}/claude-sonnet-5-5@20260301:streamRawPredict`, `${base}/count-tokens:rawPredict`]);
    expect(sent[0]!.body).toEqual({ anthropic_version: "vertex-2023-10-16", max_tokens: 8, messages: [] });
    expect(sent[1]!.body).toMatchObject({ anthropic_version: "vertex-2023-10-16", stream: true });
    expect(sent[2]!.body).toEqual({ model: "claude-sonnet-5-5@20260301", messages: [] });
    expect(sent[0]!.headers).toMatchObject({ authorization: "Bearer ya29.workload", "anthropic-beta": "a-2025" });
    expect(sent[0]!.headers["x-api-key"]).toBeUndefined();
    expect(identityCalls).toHaveLength(1);
    expect((identityCalls[0]!.init!.headers as Record<string, string>)["metadata-flavor"]).toBe("Google");
    // A single region costs 10 percent more than `global` (gustwork#399).
    expect(records[0]!.costUsd).toBeCloseTo((1.1 * (1000 * 2 + 200 * 10)) / 1e6, 10);
  });

  it("signs a stored service account key itself, for Google's token endpoint only", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = JSON.stringify({ type: "service_account", client_email: "gustwork@acme-ai.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), token_uri: "https://evil.example/token" });
    reply = () => Response.json(MESSAGE);
    await call(grant([vertex({ settings: { region: "global", project: "acme-ai", auth: "key" }, baseUrl: "https://aiplatform.googleapis.com", apiKey: key })]), "/v1/messages", { model: "claude-sonnet-5-5@20260301", messages: [] });
    expect(sent[0]!.url).toContain("https://aiplatform.googleapis.com/v1/projects/acme-ai/locations/global/");
    expect(sent[0]!.headers.authorization).toBe("Bearer ya29.from-key");
    expect(identityCalls.map((c) => c.url)).toEqual(["https://oauth2.googleapis.com/token"]);
    const assertion = new URLSearchParams(String(identityCalls[0]!.init!.body)).get("assertion")!;
    const [h, c, sig] = assertion.split(".");
    expect(JSON.parse(Buffer.from(c!, "base64url").toString())).toMatchObject({ iss: "gustwork@acme-ai.iam.gserviceaccount.com", aud: "https://oauth2.googleapis.com/token", scope: "https://www.googleapis.com/auth/cloud-platform" });
    expect(createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, sig!, "base64url")).toBe(true);
  });

  it("reaches a multi-region location that was saved with the address from before gustwork#404", async () => {
    reply = () => Response.json(MESSAGE);
    for (const baseUrl of ["https://aiplatform.eu.rep.googleapis.com", "https://eu-aiplatform.googleapis.com"]) {
      await call(grant([vertex({ settings: { region: "eu", project: "acme-ai", auth: "environment" }, baseUrl })]), "/v1/messages", { model: "claude-sonnet-5-5@20260301", messages: [] });
    }
    expect(sent.map((s) => s.url)).toEqual(Array(2).fill("https://aiplatform.eu.rep.googleapis.com/v1/projects/acme-ai/locations/eu/publishers/anthropic/models/claude-sonnet-5-5@20260301:rawPredict"));
  });

  it("serves Gemini over Chat Completions, and has no Responses API", async () => {
    reply = () => Response.json({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
    const g = grant([vertex({ model: "gemini-2.5-pro", protocol: "openai" })]);
    expect((await call(g, "/chat/completions", { model: "gemini-2.5-pro", messages: [] }, {}, false)).status).toBe(200);
    expect(sent[0]!.url).toBe("https://us-east5-aiplatform.googleapis.com/v1/projects/acme-ai/locations/us-east5/endpoints/openapi/chat/completions");
    expect(sent[0]!.body.model).toBe("google/gemini-2.5-pro");
    expect(records[0]!.usage).toMatchObject({ inputTokens: 10, outputTokens: 2 });
    expect((await call(g, "/responses", { model: "gemini-2.5-pro", input: "hi" }, {}, false)).status).toBe(404);
    expect(sent).toHaveLength(1);
  });
});

describe("Azure OpenAI", () => {
  it("calls the deployment with its api-version and the stored key", async () => {
    reply = () => Response.json({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
    const g = grant([azure()]);
    await call(g, "/chat/completions", { model: "gpt-5-prod", messages: [] }, {}, false);
    await call(g, "/responses", { model: "gpt-5-prod", input: "hi" }, {}, false);
    expect(sent.map((s) => s.url)).toEqual(["https://acme.openai.azure.com/openai/deployments/gpt-5-prod/chat/completions?api-version=2024-10-21", "https://acme.openai.azure.com/openai/responses?api-version=2024-10-21"]);
    expect(sent[0]!.headers["api-key"]).toBe("azure-key");
    expect(sent[0]!.headers.authorization).toBeUndefined();
    expect(identityCalls).toHaveLength(0);
  });

  it("uses the v1 API without an api-version, and an Entra ID token from workload identity", async () => {
    reply = () => Response.json({ choices: [{ message: { content: "hi" } }] });
    await call(grant([azure({ settings: { auth: "environment" }, apiKey: "" })]), "/chat/completions", { model: "gpt-5-prod", messages: [] }, {}, false);
    expect(sent[0]!.url).toBe("https://acme.openai.azure.com/openai/v1/chat/completions");
    expect(sent[0]!.headers.authorization).toBe("Bearer entra-token");
    expect(sent[0]!.headers["api-key"]).toBeUndefined();
    expect(identityCalls[0]!.url).toBe("https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token");
    expect(Object.fromEntries(new URLSearchParams(String(identityCalls[0]!.init!.body)))).toMatchObject({ client_id: "client-1", scope: "https://cognitiveservices.azure.com/.default", client_assertion: `token-from:${AKS.AZURE_FEDERATED_TOKEN_FILE}` });
  });
});

describe("completeDirect", () => {
  it("tests a provider the way the gateway would call it", async () => {
    reply = () => Response.json(MESSAGE);
    expect(await completeDirect(bedrock(), { system: "s", user: "u" }, { fetch: fakeFetch, credentials: credentials() })).toBe("hi");
    expect(sent[0]!.url).toMatch(/\/invoke$/);
    reply = () => Response.json({ message: "User is not authorized to perform: bedrock:InvokeModel" }, { status: 403 });
    await expect(completeDirect(bedrock(), { system: "s", user: "u" }, { fetch: fakeFetch, credentials: credentials() })).rejects.toThrow(/403.*not authorized to perform: bedrock:InvokeModel/);
    // The key stays with the address it was typed for (gustwork#408).
    expect(sent.map((s) => s.redirect)).toEqual(["manual", "manual"]);
  });

  it("says where it looked when the environment has no credentials", async () => {
    await expect(completeDirect(bedrock(), { system: "s", user: "u" }, { fetch: fakeFetch, credentials: credentials({ AWS_EC2_METADATA_DISABLED: "true" }) })).rejects.toThrow(/no AWS credentials in the worker's environment/);
    expect(sent).toHaveLength(0);
  });
});

describe("probeAgent", () => {
  const local = (over: Partial<Route> = {}): Route => ({ providerId: "p-local", providerName: "Local", model: "qwen3-coder", protocol: "openai", baseUrl: "http://vllm.internal:8000/v1", apiKey: "local-key", ...over });
  const claude = (over: Partial<Route> = {}): Route => ({ providerId: "p-direct", providerName: "Anthropic", model: "claude-sonnet-5-5", protocol: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "sk-ant", ...over });
  const sse = (...events: { type: string; [k: string]: unknown }[]) => new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  const probe = (route: Route) => probeAgent(route, { fetch: fakeFetch, credentials: credentials() });

  it("calls what Codex calls: the Responses API, streamed and with a tool", async () => {
    reply = () => sse({ type: "response.created" }, { type: "response.in_progress" }, { type: "response.output_item.added" });
    await probe(local());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: "http://vllm.internal:8000/v1/responses", method: "POST", body: { model: "qwen3-coder", stream: true, store: false, tools: [{ type: "function" }] } });
    expect(sent[0]!.headers.authorization).toBe("Bearer local-key");
  });

  it("calls what Claude Code calls: the Messages API, streamed and with a tool", async () => {
    reply = () => sse({ type: "message_start" }, { type: "ping" }, { type: "content_block_start", index: 0 });
    await probe(claude());
    expect(sent[0]).toMatchObject({ url: "https://api.anthropic.com/v1/messages", body: { model: "claude-sonnet-5-5", stream: true, tools: [{ input_schema: { type: "object" } }] } });
    expect(sent[0]!.headers).toMatchObject({ "x-api-key": "sk-ant", "anthropic-version": "2023-06-01" });
  });

  it("goes through the clouds' own APIs, as a run does", async () => {
    reply = (s) =>
      s.url.includes("amazonaws.com")
        ? new Response(Buffer.concat([{ type: "message_start" }, { type: "content_block_start", index: 0 }].map(chunk)), { headers: { "content-type": "application/vnd.amazon.eventstream" } })
        : sse({ type: s.url.includes("azure") ? "response.output_item.added" : "content_block_start" });
    await probe(bedrock());
    await probe(vertex());
    await probe(azure({ settings: { auth: "key" } }));
    expect(sent.map((s) => s.url.replace(/^https:\/\/[^/]+/, ""))).toEqual([
      `/model/${encodeURIComponent(BEDROCK_MODEL)}/invoke-with-response-stream`,
      "/v1/projects/acme-ai/locations/us-east5/publishers/anthropic/models/claude-sonnet-5-5@20260301:streamRawPredict",
      "/openai/v1/responses",
    ]);
  });

  it("hangs up once the model starts to answer", async () => {
    const cancel = vi.fn();
    // Split in the middle of an event, and never ending: only the first sign of an answer counts.
    const parts = ['data: {"type":"response.cre', 'ated"}\n\ndata: {"type":"response.output_text.delta"}\r\n\r\n'];
    reply = () => new Response(new ReadableStream({ pull: (c) => (parts.length ? c.enqueue(new TextEncoder().encode(parts.shift())) : new Promise(() => {})), cancel }), { headers: { "content-type": "text/event-stream" } });
    await probe(local());
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("fails with the provider's status and words", async () => {
    reply = () => Response.json({ detail: "Not Found" }, { status: 404 });
    await expect(probe(local())).rejects.toMatchObject({ name: "ModelCallError", status: 404, message: 'model call failed: 404 {"detail":"Not Found"}' });
    // A redirect isn't followed: the key stays with the address it was typed for.
    reply = () => new Response(null, { status: 308, headers: { location: "https://elsewhere.example/v1/responses" } });
    await expect(probe(local())).rejects.toMatchObject({ status: 308 });
    expect(sent).toHaveLength(2);
  });

  it("fails when the answer breaks off, whichever way the provider says so", async () => {
    const said: [Route, Response, string][] = [
      [claude(), sse({ type: "message_start" }, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), "Overloaded"],
      [local(), sse({ type: "response.created" }, { type: "response.failed", response: { error: { code: "insufficient_quota", message: "You exceeded your current quota." } } }), "You exceeded your current quota."],
      [local(), sse({ type: "error", code: "server_error", message: "The engine died." }), "The engine died."],
      [local(), sse({ type: "response.created" }), "no streamed answer, which agents need"],
      [local(), Response.json({ choices: [{ message: { content: "OK" } }] }), "no streamed answer, which agents need"],
    ];
    for (const [route, answer, message] of said) {
      reply = () => answer;
      await expect(probe(route), message).rejects.toMatchObject({ name: "ModelCallError", status: 200, message: `model call failed: 200 ${message}` });
    }
  });
});
