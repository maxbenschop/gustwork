import { describe, expect, it } from "vitest";
import { hostWait, retryingFetch } from "../src/index";

/** A fetch that gives each answer in turn (an Error is thrown), and the waits the wrapper took between them. */
function scripted(answers: (Response | Error)[], opts: { now?: number; maxWaitMs?: number; retries?: number } = {}) {
  const waits: number[] = [];
  let calls = 0;
  const inner = (async () => {
    const a = answers[calls++];
    if (!a) throw new Error("no more answers");
    if (a instanceof Error) throw a;
    return a;
  }) as typeof fetch;
  // random: 1 makes the backoff exactly 1s, 2s, 4s.
  const f = retryingFetch(inner, { sleep: async (ms) => void waits.push(ms), random: () => 1, now: () => opts.now ?? 0, maxWaitMs: opts.maxWaitMs, retries: opts.retries });
  return { f, waits, calls: () => calls };
}

const ok = () => new Response("{}", { status: 200 });
const res = (status: number, headers: Record<string, string> = {}, body = "{}") => new Response(body, { status, headers });

describe("retryingFetch", () => {
  it("sends a read again after a 502, a 429 and a dropped connection", async () => {
    const s = scripted([res(502), res(429), new TypeError("fetch failed"), ok()]);
    expect((await s.f("https://host/x")).status).toBe(200);
    expect(s.calls()).toBe(4);
    expect(s.waits).toEqual([1000, 2000, 4000]);
  });

  it("waits at least as long as Retry-After says, in seconds or as a date", async () => {
    const s = scripted([res(429, { "retry-after": "17" }), res(503, { "retry-after": new Date(30_000).toUTCString() }), ok()]);
    expect((await s.f("https://host/x")).status).toBe(200);
    expect(s.waits).toEqual([17_000, 30_000]);
  });

  it("waits for the rate limit to reset when none is left", async () => {
    const s = scripted([res(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1020" }), ok()], { now: 1_000_000 });
    expect((await s.f("https://host/x")).status).toBe(200);
    expect(s.waits).toEqual([21_000]);
  });

  it("retries a 403 that says it is a rate limit, and no other 403", async () => {
    const limited = scripted([res(403, {}, '{"message":"You have exceeded a secondary rate limit."}'), ok()]);
    expect((await limited.f("https://host/x")).status).toBe(200);
    const refused = scripted([res(403, {}, '{"message":"Resource not accessible by integration"}'), ok()]);
    const answer = await refused.f("https://host/x");
    expect(answer.status).toBe(403);
    // The caller still gets the body to explain the failure with.
    expect(await answer.text()).toContain("Resource not accessible");
    expect(refused.calls()).toBe(1);
  });

  it("sends a write again after a rate limit, but not after a 5xx or a network error", async () => {
    const limited = scripted([res(429), res(201)]);
    expect((await limited.f("https://host/x", { method: "POST", body: "{}" })).status).toBe(201);
    const broken = scripted([res(502), res(201)]);
    expect((await broken.f("https://host/x", { method: "POST", body: "{}" })).status).toBe(502);
    expect(broken.calls()).toBe(1);
    const dropped = scripted([new TypeError("fetch failed"), res(201)]);
    await expect(dropped.f("https://host/x", { method: "post", body: "{}" })).rejects.toThrow("fetch failed");
    expect(dropped.calls()).toBe(1);
  });

  it("gives up after the last try and hands back what the host said", async () => {
    const s = scripted([res(429), res(429), res(429, {}, "slow down")], { retries: 2 });
    const answer = await s.f("https://host/x");
    expect(answer.status).toBe(429);
    expect(await answer.text()).toBe("slow down");
    const down = scripted([new TypeError("a"), new TypeError("b")], { retries: 1 });
    await expect(down.f("https://host/x")).rejects.toThrow("b");
  });

  it("doesn't sit out a wait longer than the cap", async () => {
    const s = scripted([res(403, { "retry-after": "3600" }), ok()]);
    expect((await s.f("https://host/x")).status).toBe(403);
    expect(s.waits).toEqual([]);
  });

  it("leaves other failures alone", async () => {
    for (const status of [400, 401, 404, 422]) {
      const s = scripted([res(status), ok()]);
      expect((await s.f("https://host/x")).status).toBe(status);
    }
  });

  it("doesn't retry a request its caller gave up on", async () => {
    const controller = new AbortController();
    controller.abort();
    const s = scripted([new DOMException("aborted", "AbortError"), ok()]);
    await expect(s.f("https://host/x", { signal: controller.signal })).rejects.toThrow("aborted");
    expect(s.calls()).toBe(1);
  });
});

describe("hostWait", () => {
  it("is 0 when the host didn't ask for anything", () => {
    expect(hostWait(res(502), 0)).toBe(0);
    expect(hostWait(res(429, { "x-ratelimit-remaining": "12", "x-ratelimit-reset": "99" }), 0)).toBe(0);
  });

  it("reads GitLab's reset header too", () => {
    expect(hostWait(res(429, { "ratelimit-remaining": "0", "ratelimit-reset": "5" }), 0)).toBe(6000);
  });
});
