/**
 * Legal holds (gustwork#223, docs/data.md "Legal holds"). An owner holds a workspace, a session or
 * a person, with a reason. What a hold covers is skipped by the nightly purge and can't be deleted
 * by hand until the hold is released:
 *
 * - a workspace: everything in it;
 * - a session: the session with its messages, plans, comments and runs;
 * - a person: the sessions and runs they started and the messages they wrote, wherever they are.
 *
 * Pure: the kinds, and which hold keeps something. The database side is in @gustwork/db holds.ts.
 */

export const HOLD_KINDS = ["workspace", "session", "person"] as const;
export type HoldKind = (typeof HOLD_KINDS)[number];

export const HOLD_KIND_LABEL: Record<HoldKind, string> = { workspace: "Workspace", session: "Session", person: "Person" };

/** At most this many characters of reason: a case number and a line about it. */
export const MAX_HOLD_REASON = 500;

export interface LegalHold {
  id: string;
  kind: HoldKind;
  targetId: string;
  /** The name the workspace, session or person had when the hold was placed. */
  targetName: string;
  reason: string;
}

/** What a delete or the purge is about to remove: the session, its workspace, and the people whose work it holds. */
export interface HeldScope {
  workspaceIds?: readonly string[];
  sessionIds?: readonly string[];
  personIds?: readonly (string | null | undefined)[];
}

/** The first hold that covers anything in `scope`, or null. */
export function holdOn(holds: readonly LegalHold[], scope: HeldScope): LegalHold | null {
  const has = (list: readonly (string | null | undefined)[] | undefined, id: string) => !!list?.includes(id);
  return (
    holds.find(
      (h) => (h.kind === "workspace" && has(scope.workspaceIds, h.targetId)) || (h.kind === "session" && has(scope.sessionIds, h.targetId)) || (h.kind === "person" && has(scope.personIds, h.targetId)),
    ) ?? null
  );
}

const holdName = (h: LegalHold) => (h.kind === "workspace" ? `the workspace ${h.targetName}` : h.kind === "session" ? `the session ${h.targetName}` : `${h.targetName}'s work`);

/**
 * Why `what` can't be deleted, in a sentence for the page: "This session is under the legal hold
 * on the workspace API (Case 2026-14). An owner can release it on Admin → Data." What is held and
 * why is for the people who place holds (`manage_organization`): to anyone else, who may be the
 * person on hold, pass `details: false` and it only says that there is one (gustwork#417).
 */
export const heldSentence = (what: string, h: LegalHold, { details }: { details: boolean }) =>
  `${what} is under ${details ? `the legal hold on ${holdName(h)} (${h.reason})` : "a legal hold"}, so it can't be deleted. An owner can release the hold on Admin → Data.`;

/** Reads the reason field: required, one paragraph, at most MAX_HOLD_REASON characters. */
export function parseHoldReason(raw: string | null | undefined): string {
  const s = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!s) throw new RangeError("Say why, for example the case or request it is for.");
  if (s.length > MAX_HOLD_REASON) throw new RangeError(`At most ${MAX_HOLD_REASON} characters.`);
  return s;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** A session's id from its link (`/w/<workspace>/s/<session>`) or the id itself; null when there is none. */
export function sessionIdFrom(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  const path = /\/s\/([0-9a-f-]{36})/i.exec(s);
  if (path) return path[1]!.toLowerCase();
  const ids = s.match(UUID);
  return ids && ids.length === 1 && ids[0] === s ? s.toLowerCase() : null;
}
