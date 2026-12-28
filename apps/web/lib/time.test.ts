import { describe, expect, it } from "vitest";
import { SERVER_ZONE, timeText, timeTitle } from "./time";

const TOKYO = { locale: "en-US", timeZone: "Asia/Tokyo" };
const at = new Date("2026-12-02T23:30:00Z");
const now = at.getTime() + 60 * 60_000;

describe("timeText", () => {
  it("shows the same instant differently on the server and in the viewer's zone", () => {
    // <Time> relies on this: its second render must produce new text, or React leaves the server's UTC text in the page.
    expect(timeText(at, "datetime", now, SERVER_ZONE)).toBe("Dec 2, 11:30 PM");
    expect(timeText(at, "datetime", now, TOKYO)).toBe("Dec 3, 08:30 AM");
    expect(timeText(at, "clock", now, SERVER_ZONE)).toBe("11:30:00 PM");
    expect(timeText(at, "clock", now, TOKYO)).toBe("08:30:00 AM");
    expect(timeText(at, "date", now, SERVER_ZONE)).toBe("Dec 2");
    expect(timeText(at, "date", now, TOKYO)).toBe("Dec 3");
  });

  it("follows the locale's 12- or 24-hour clock the same way with and without the date", () => {
    const berlin = { locale: "de-DE", timeZone: "Europe/Berlin" };
    const evening = new Date("2026-12-16T15:35:51Z");
    expect(timeText(evening, "clock", now, berlin)).toBe("16:35:51");
    expect(timeText(evening, "datetime", now, berlin)).toContain("16:35");
    const us = { ...berlin, locale: "en-US" };
    expect(timeText(evening, "clock", now, us)).toBe("04:35:51 PM");
    expect(timeText(evening, "datetime", now, us)).toContain("04:35 PM");
  });

  it("uses the process's own zone when none is given", () => {
    const before = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    try {
      expect(timeText(at, "datetime", now)).not.toBe(timeText(at, "datetime", now, SERVER_ZONE));
      expect(timeTitle(at)).not.toBe(timeTitle(at, SERVER_ZONE));
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it("adds the year to a date only when it isn't this year, judged in the zone shown", () => {
    const newYear = new Date("2026-12-31T23:30:00Z");
    expect(timeText(newYear, "date", newYear.getTime(), SERVER_ZONE)).toBe("Dec 31");
    expect(timeText(new Date("2025-06-01T12:00:00Z"), "date", now, SERVER_ZONE)).toBe("Jun 1, 2025");
    // In Tokyo both the date and "now" are already in 2027.
    expect(timeText(newYear, "date", newYear.getTime(), TOKYO)).toBe("Jan 1");
  });

  it("counts relative time, then falls back to a date after a week", () => {
    const t = at.getTime();
    expect(timeText(at, "ago", t + 30_000)).toBe("just now");
    expect(timeText(at, "ago", t + 4 * 60_000)).toBe("4m ago");
    expect(timeText(at, "ago", t + 3 * 3_600_000)).toBe("3h ago");
    expect(timeText(at, "ago", t + 2 * 86_400_000)).toBe("2d ago");
    expect(timeText(at, "ago", t + 8 * 86_400_000, TOKYO)).toBe("Dec 3");
    expect(timeText(at, "ago", t - 5_000)).toBe("just now");
  });

  it("names the zone in the server's hover text", () => {
    expect(timeTitle(at, SERVER_ZONE)).toContain("UTC");
  });
});
