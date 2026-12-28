import { describe, expect, it } from "vitest";
import { wrongCodeLimit } from "../src/throttle";

const T = 1_700_000_000_000;

describe("wrong codes", () => {
  it("run out per client address and come back after a minute", () => {
    const limit = wrongCodeLimit();
    for (let i = 0; i < 10; i++) expect(limit.take("203.0.113.9", T + i)).toBe(true);
    expect(limit.take("203.0.113.9", T + 10)).toBe(false);
    expect(limit.take("198.51.100.4", T + 10)).toBe(true);
    expect(limit.take("203.0.113.9", T + 60_001)).toBe(true);
  });

  it("don't count codes that turned out right", () => {
    const limit = wrongCodeLimit();
    for (let i = 0; i < 50; i++) {
      expect(limit.take("203.0.113.9", T)).toBe(true);
      limit.giveBack("203.0.113.9");
    }
  });

  it("are counted together for clients whose address isn't known", () => {
    const limit = wrongCodeLimit();
    for (let i = 0; i < 10; i++) limit.take(null, T);
    expect(limit.take(null, T)).toBe(false);
    expect(limit.take("203.0.113.9", T)).toBe(true);
  });

  it("have a limit for all addresses together, for a guesser who has many", () => {
    const limit = wrongCodeLimit();
    let taken = 0;
    for (let i = 0; i < 1000; i++) if (limit.take(`203.0.113.${i % 250}`, T)) taken++;
    expect(taken).toBe(100);
  });
});
