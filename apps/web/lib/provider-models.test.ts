import { afterEach, describe, expect, it, vi } from "vitest";
import { UserError } from "./result";

vi.mock("server-only", () => ({}));
const { listProviderModels } = await import("./provider-models");

const calls: { url: string; headers: Record<string, string>; redirect?: string }[] = [];
const answer = (res: Response | Error) =>
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, redirect: init.redirect });
    if (res instanceof Error) throw res;
    return res.clone();
  });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const failure = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as UserError);

afterEach(() => {
  calls.length = 0;
  vi.unstubAllGlobals();
});

describe("listProviderModels", () => {
  it("asks an Anthropic API under /v1 with x-api-key, and never follows redirects", async () => {
    answer(json({ data: [{ id: "a" }, { id: "b" }, { id: "a" }] }));
    expect(await listProviderModels("anthropic", "https://api.x.com/", "k")).toEqual(["a", "b"]);
    expect(await listProviderModels("anthropic", "https://api.x.com/v1", "k")).toEqual(["a", "b"]);
    expect(calls.map((c) => c.url)).toEqual(["https://api.x.com/v1/models", "https://api.x.com/v1/models"]);
    expect(calls[0]!.headers).toEqual({ "anthropic-version": "2023-06-01", "x-api-key": "k" });
    expect(calls[0]!.redirect).toBe("manual");
  });

  it("asks an OpenAI-compatible API with a bearer key, or no header without a key", async () => {
    answer(json({ data: [{ id: "gpt" }], models: [{ name: "local" }, { name: 3 }] }));
    expect(await listProviderModels("openai", "https://api.x.com/v1", "k")).toEqual(["gpt", "local"]);
    await listProviderModels("openai", "http://localhost:11434/v1", null);
    expect(calls[0]).toMatchObject({ url: "https://api.x.com/v1/models", headers: { authorization: "Bearer k" } });
    expect(calls[1]!.headers).toEqual({});
  });

  it("says which field to fix", async () => {
    answer(json({}, 401));
    expect(await failure(listProviderModels("openai", "https://api.x.com/v1", "k"))).toMatchObject({ name: "UserError", field: "apiKey" });
    answer(json({}, 404));
    expect(await failure(listProviderModels("openai", "https://api.x.com", "k"))).toMatchObject({ field: "baseUrl", message: expect.stringContaining("/v1") });
    answer(new Response(null, { status: 302, headers: { location: "https://elsewhere" } }));
    expect(await failure(listProviderModels("openai", "https://api.x.com/v1", "k"))).toMatchObject({ field: "baseUrl", message: expect.stringContaining("redirected") });
    answer(json({}, 500));
    expect(await failure(listProviderModels("openai", "https://api.x.com/v1", "k"))).toMatchObject({ field: undefined, message: expect.stringContaining("HTTP 500") });
  });

  it("reports an unreachable server or a timeout without the underlying error", async () => {
    answer(new TypeError("fetch failed: getaddrinfo ENOTFOUND internal-host"));
    const down = await failure(listProviderModels("openai", "https://api.x.com/v1", "k"));
    expect(down).toMatchObject({ field: "baseUrl", message: "Couldn't reach api.x.com. Check the base URL." });
    answer(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
    expect((await failure(listProviderModels("openai", "https://api.x.com/v1", "k")))?.message).toContain("within 8 seconds");
  });

  it("returns no models for an answer that isn't a model list", async () => {
    answer(new Response("<html>", { status: 200 }));
    expect(await listProviderModels("openai", "https://api.x.com/v1", "k")).toEqual([]);
  });
});

/** docs/hosted.md section 3: on hosted the base URL is a tenant's, and may not lead to our own network. */
describe("listProviderModels on hosted", () => {
  afterEach(() => void delete process.env.GUSTWORK_HOSTED);

  it("refuses the metadata address, loopback, a name that resolves to loopback, and http, without a request", async () => {
    process.env.GUSTWORK_HOSTED = "1";
    answer(json({ data: [{ id: "a" }] }));
    for (const base of ["https://169.254.169.254", "https://127.0.0.1/v1", "https://localhost/v1", "https://10.0.0.1", "http://localhost:11434/v1"]) {
      for (const protocol of ["anthropic", "openai"] as const) {
        const e = await failure(listProviderModels(protocol, base, "k"));
        expect(e, base).toBeInstanceOf(UserError);
        expect(e!.field, base).toBe("baseUrl");
        expect(e!.message, base).toMatch(/can't be used: .* is not allowed/);
      }
    }
    expect(calls).toEqual([]);
  });
});
