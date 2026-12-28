/**
 * Presence: who has a session open right now. Pure functions only.
 *
 * Each open tab sends a heartbeat. Presence is never stored: the web app keeps
 * the latest heartbeat of each tab in memory and forgets a tab that stops sending.
 */

/** What someone is doing that others should see next to the thing they are doing it to. */
export type PresenceActivity = { kind: "typing" } | { kind: "answering"; messageId: string } | { kind: "handing_off" };

/** One tab's heartbeat. `userId` and `name` are set by the server from the signed-in person, never by the browser. */
export interface PresenceBeat {
  /** Random id of the browser tab. */
  conn: string;
  userId: string;
  name: string;
  viewing: "conversation" | "plan";
  /** The plan version on screen and the section being read, when viewing a plan. */
  planVersionId?: string;
  section?: number;
  activity?: PresenceActivity;
  /** When the person last touched the page (ms since epoch). */
  activeAt: number;
  /** When the server received this heartbeat (ms since epoch). */
  seenAt: number;
}

/** One person in the session, however many tabs they have open. */
export interface Viewer {
  userId: string;
  name: string;
  viewing: "conversation" | "plan";
  planVersionId?: string;
  section?: number;
  activity?: PresenceActivity;
  activeAt: number;
}

export const HEARTBEAT_MS = 15_000;
/** A tab that has not sent a heartbeat for this long has closed or lost its connection. */
export const STALE_MS = 40_000;
/** Shown dimmed after five minutes without touching the page; removed after fifteen. */
export const IDLE_MS = 5 * 60_000;
export const GONE_MS = 15 * 60_000;

/** The people present, one entry each (their most recently active tab), most recently active first. */
export function viewers(beats: Iterable<PresenceBeat>, now: number): Viewer[] {
  const byUser = new Map<string, PresenceBeat>();
  const doing = new Map<string, PresenceActivity>();
  for (const b of beats) {
    if (now - b.seenAt > STALE_MS || now - b.activeAt > GONE_MS) continue;
    const best = byUser.get(b.userId);
    if (!best || b.activeAt > best.activeAt) byUser.set(b.userId, b);
    // Typing in one tab still counts when another tab of theirs was touched more recently.
    if (b.activity) doing.set(b.userId, b.activity);
  }
  return [...byUser.values()]
    .sort((a, b) => b.activeAt - a.activeAt || a.name.localeCompare(b.name))
    .map(({ userId, name, viewing, planVersionId, section, activity, activeAt }) => ({ userId, name, viewing, planVersionId, section, activity: activity ?? doing.get(userId), activeAt }));
}

export const isIdle = (v: Pick<Viewer, "activeAt">, now: number) => now - v.activeAt > IDLE_MS;
export const isGone = (v: Pick<Viewer, "activeAt">, now: number) => now - v.activeAt > GONE_MS;

/** "Ben, viewing the plan" */
export function describeViewer(v: Viewer, now: number): string {
  const where = v.viewing === "plan" ? "viewing the plan" : "viewing the conversation";
  return `${v.name}, ${isIdle(v, now) ? "idle" : where}`;
}

/** "Ben is typing", "Ben and Ana are typing", "Ben, Ana and 2 others are typing". Empty when nobody is. */
export function typingLine(names: readonly string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return `${names[0]} is typing`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing`;
  const others = names.length - 2;
  return `${names[0]}, ${names[1]} and ${others} ${others === 1 ? "other" : "others"} are typing`;
}

/**
 * Reads a heartbeat sent by a browser. Returns null when it is malformed; unknown fields are dropped.
 * The browser reports how long the person has been idle (`idleMs`) rather than a time, so its clock doesn't matter.
 */
export function parseBeat(input: unknown, now: number): Omit<PresenceBeat, "userId" | "name"> | null {
  if (!input || typeof input !== "object") return null;
  const b = input as Record<string, unknown>;
  if (typeof b.conn !== "string" || !/^[\w-]{8,64}$/.test(b.conn)) return null;
  if (b.viewing !== "conversation" && b.viewing !== "plan") return null;
  if (typeof b.idleMs !== "number" || !Number.isFinite(b.idleMs) || b.idleMs < 0) return null;
  const id = (v: unknown) => (typeof v === "string" && /^[\w-]{1,64}$/.test(v) ? v : undefined);
  const a = b.activity as Record<string, unknown> | undefined;
  let activity: PresenceActivity | undefined;
  if (a?.kind === "typing" || a?.kind === "handing_off") activity = { kind: a.kind };
  else if (a?.kind === "answering" && id(a.messageId)) activity = { kind: "answering", messageId: id(a.messageId)! };
  return {
    conn: b.conn,
    viewing: b.viewing,
    planVersionId: id(b.planVersionId),
    section: typeof b.section === "number" && Number.isInteger(b.section) && b.section >= 0 && b.section < 10_000 ? b.section : undefined,
    activity,
    activeAt: now - b.idleMs,
    seenAt: now,
  };
}

/**
 * Whether a request's Origin header names the host it was sent to. No header is fine (a
 * same-origin GET, or a non-browser client). Anything that isn't a URL is another site:
 * a sandboxed frame sends `Origin: null`.
 */
export function sameOrigin(origin: string | null, host: string | null): boolean {
  if (!origin) return true;
  if (!host || !URL.canParse(origin)) return false;
  return new URL(origin).host === host;
}
