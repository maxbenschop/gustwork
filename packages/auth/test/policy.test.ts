import { describe, expect, it } from "vitest";
import { clampSessionDays, normalizeBaseUrl, safeReturnTo, sessionAlive } from "../src/policy";
import { describeDevice } from "../src/sessions";

const DAY = 86_400_000;

describe("sessions", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  const later = (days: number) => new Date(now.getTime() + days * DAY);

  it("end after the idle limit", () => {
    expect(sessionAlive({ lastActiveAt: ago(13), expiresAt: later(10) }, 14, now)).toBe(true);
    expect(sessionAlive({ lastActiveAt: ago(14.01), expiresAt: later(10) }, 14, now)).toBe(false);
  });

  it("end at their absolute expiry however active", () => {
    expect(sessionAlive({ lastActiveAt: now, expiresAt: now }, 14, now)).toBe(false);
  });

  it("end the organization's chosen number of days after sign-in, however active (re-authentication)", () => {
    expect(sessionAlive({ createdAt: ago(6.9), lastActiveAt: now, expiresAt: later(20) }, 14, now, 7)).toBe(true);
    expect(sessionAlive({ createdAt: ago(7), lastActiveAt: now, expiresAt: later(20) }, 14, now, 7)).toBe(false);
    // Never past MAX_SESSION_DAYS, whatever is stored.
    expect(sessionAlive({ createdAt: ago(31), lastActiveAt: now, expiresAt: later(20) }, 14, now, 90)).toBe(false);
  });

  it("never allow more than 30 idle days", () => {
    expect(clampSessionDays(90)).toBe(30);
    expect(clampSessionDays(0)).toBe(1);
    expect(clampSessionDays(Number.NaN)).toBe(14);
  });
});

describe("returning after sign-in", () => {
  it("stays on this site", () => {
    for (const good of ["/", "/w/1/s/2?x=1", "/runs?status=failed#top", "/search?q=a%20b", "/admin/people/members/00000000-0000-4000-8000-000000000001"]) expect(safeReturnTo(good)).toBe(good);
    const bad = [
      "//evil.com",
      "https://evil.com",
      "/\\evil.com",
      "/\\/evil.com",
      "/\t/evil.com",
      "/\n/evil.com",
      "/\r/evil.com",
      "/\t\t/evil.com",
      "/%09/evil.com", // encoded: stays a path on this site, so allowed below
      "javascript:alert(1)",
      "",
      undefined,
      "/a\r\nSet-Cookie: x",
      "/ /evil.com",
      "/\u0000/evil.com",
      "/\u007f/evil.com",
      "/\u00a0/evil.com",
    ];
    for (const b of bad.filter((b) => b !== "/%09/evil.com")) expect(safeReturnTo(b)).toBe("/");
  });

  it("never lets the browser leave the site, whatever it is given", () => {
    // What the OIDC callback and the sign-in actions do with the value: resolve it against Gustwork's URL.
    const base = "https://gustwork.acme.internal";
    const tries = ["/%09/evil.com", "/%2F/evil.com", "/%5C/evil.com", "/..//evil.com", "/./evil.com", "/@evil.com", "/:evil.com", "/?next=//evil.com", "/#//evil.com"];
    for (const t of tries) expect(new URL(safeReturnTo(t), base).origin).toBe(base);
    for (let c = 0; c < 0x80; c++) expect(new URL(safeReturnTo(`/${String.fromCharCode(c)}/evil.com`), base).origin).toBe(base);
  });
});

describe("base URL", () => {
  it("is normalised and must be http(s)", () => {
    expect(normalizeBaseUrl(" https://gustwork.acme.internal/ ")).toBe("https://gustwork.acme.internal");
    expect(normalizeBaseUrl("http://localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeBaseUrl("ftp://x")).toBeNull();
    expect(normalizeBaseUrl("gustwork")).toBeNull();
  });
});

describe("device names", () => {
  it("are readable", () => {
    expect(describeDevice("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36")).toBe("Chrome on macOS");
    expect(describeDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1")).toBe("Safari on iOS");
    expect(describeDevice(null)).toBe("Unknown device");
  });
});
