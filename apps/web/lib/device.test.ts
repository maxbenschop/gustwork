import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./db", () => ({ db: {} }));
vi.mock("./api", () => ({ ApiError: class extends Error {} }));

const { allowDeviceCode, DEVICE_CODES_PER_MINUTE, normalizeUserCode } = await import("./device");

describe("gustwork login codes", () => {
  it("allows a few new codes a minute per address, then refuses until the minute is over", () => {
    const t = 1_000_000;
    for (let i = 0; i < DEVICE_CODES_PER_MINUTE; i++) expect(allowDeviceCode("10.0.0.1", t + i)).toBe(true);
    expect(allowDeviceCode("10.0.0.1", t + 100)).toBe(false);
    expect(allowDeviceCode("10.0.0.2", t + 100)).toBe(true);
    expect(allowDeviceCode("10.0.0.1", t + 60_000)).toBe(true);
  });

  it("reads codes however they are typed", () => {
    expect(normalizeUserCode("bcdf ghjk")).toBe("BCDF-GHJK");
    expect(normalizeUserCode("BCDF")).toBeNull();
  });
});
