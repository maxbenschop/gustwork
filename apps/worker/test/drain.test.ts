import { describe, expect, it } from "vitest";
import { waitUntilIdle } from "../src/durable";

describe("waitUntilIdle (worker drain)", () => {
  it("returns at once when no run is active", async () => {
    expect(await waitUntilIdle(new Map(), 60_000)).toBe(true);
  });

  it("waits for the last run to finish", async () => {
    const active = new Map([["run", 1]]);
    setTimeout(() => active.clear(), 30);
    const started = Date.now();
    expect(await waitUntilIdle(active, 5_000, { pollMs: 5 })).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("gives up when the time is over, with runs left", async () => {
    const active = new Map([["run", 1]]);
    expect(await waitUntilIdle(active, 40, { pollMs: 5 })).toBe(false);
    expect(active.size).toBe(1);
  });

  it("ends early on a second signal", async () => {
    const active = new Map([["run", 1]]);
    const hurry = new AbortController();
    setTimeout(() => hurry.abort(), 20);
    const started = Date.now();
    expect(await waitUntilIdle(active, 60_000, { pollMs: 10_000, signal: hurry.signal })).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
