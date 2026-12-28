/** "just now", "4m ago", "3h ago", then "Nov 29". */
export function ago(d: Date | null | undefined): string {
  if (!d) return "";
  const s = Math.max(0, (Date.now() - d.getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return d.toLocaleDateString("en", { month: "short", day: "numeric" });
}

export function clock(d: Date): string {
  return d.toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

export function duration(from: Date | null, to: Date | null): string {
  if (!from) return "";
  const s = Math.round(((to ?? new Date()).getTime() - from.getTime()) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function wallClockOffset(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return wall - Math.floor(at.getTime() / 1000) * 1000;
}

/** An IANA time zone name we can use, or "UTC". */
export function safeTimeZone(tz: string | undefined | null): string {
  if (!tz) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

/** Midnight of `now`'s calendar day in `timeZone`, so "today" matches the viewer's clock, not the server's. */
export function startOfDay(now: Date, timeZone: string): Date {
  const tz = safeTimeZone(timeZone);
  const local = new Date(now.getTime() + wallClockOffset(now, tz));
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  // Use the offset in force at midnight itself, which differs from now's on daylight-saving days.
  const guess = new Date(midnight - wallClockOffset(now, tz));
  return new Date(midnight - wallClockOffset(guess, tz));
}

/** How long something has waited: "4m", "3h", "2d". */
export function elapsed(since: Date, now = new Date()): string {
  const s = Math.max(0, (now.getTime() - since.getTime()) / 1000);
  if (s < 60) return "Under 1m";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export type TimeMode = "ago" | "clock" | "date" | "datetime";
/** A fixed locale and time zone; leave it out to use the viewer's own. */
export type Zone = { locale: string; timeZone: string };
/** What <Time> renders on the server and while hydrating, so both write the same text. */
export const SERVER_ZONE: Zone = { locale: "en-US", timeZone: "UTC" };

/** The text <Time> shows for `d`: a clock, a date, a date and time, or how long ago it was at `now`. */
export function timeText(d: Date, mode: TimeMode, now: number, zone?: Zone): string {
  const locale = zone?.locale;
  const timeZone = zone?.timeZone;
  if (mode === "clock") return d.toLocaleTimeString(locale, { timeZone, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  if (mode === "date") {
    const year = (x: Date) => x.toLocaleDateString("en-US", { timeZone, year: "numeric" });
    return d.toLocaleDateString(locale, { timeZone, month: "short", day: "numeric", year: year(d) === year(new Date(now)) ? undefined : "numeric" });
  }
  if (mode === "datetime") return d.toLocaleString(locale, { timeZone, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const s = Math.max(0, (now - d.getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return d.toLocaleDateString(locale, { timeZone, month: "short", day: "numeric" });
}

/** The full date and time <Time> shows on hover. With a fixed zone it names the zone, so UTC is never mistaken for local time. */
export function timeTitle(d: Date, zone?: Zone): string {
  return d.toLocaleString(zone?.locale, { timeZone: zone?.timeZone, dateStyle: "full", timeStyle: zone ? "long" : "short" });
}
