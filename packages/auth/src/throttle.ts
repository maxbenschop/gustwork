import { WRONG_CODES_PER_MINUTE, WRONG_CODES_PER_MINUTE_TOTAL } from "./policy";

const WINDOW_MS = 60_000;

/**
 * How many wrong codes may be typed a minute: per client address, so one person guessing doesn't
 * keep the others out, and for all addresses together, so having many of them doesn't help much.
 * Kept in this process: several web processes each keep their own count.
 *
 * `from` is the client's address, or null when it isn't known (GUSTWORK_TRUSTED_PROXIES isn't
 * set); everyone whose address isn't known shares one count.
 *
 * Take a try before looking at the code and give it back when the code was right, so guesses made
 * at the same moment are counted too.
 */
export function wrongCodeLimit() {
  let tries: { from: string; at: number }[] = [];
  return {
    /** Takes a try for this address; false when none are left this minute. */
    take(from: string | null, now = Date.now()): boolean {
      const key = from ?? "";
      tries = tries.filter((t) => t.at > now - WINDOW_MS);
      if (tries.length >= WRONG_CODES_PER_MINUTE_TOTAL || tries.filter((t) => t.from === key).length >= WRONG_CODES_PER_MINUTE) return false;
      tries.push({ from: key, at: now });
      return true;
    },
    giveBack(from: string | null): void {
      const i = tries.findLastIndex((t) => t.from === (from ?? ""));
      if (i >= 0) tries.splice(i, 1);
    },
    /** For tests. */
    reset(): void {
      tries = [];
    },
  };
}
