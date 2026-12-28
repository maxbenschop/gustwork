/**
 * Data retention (HALL-68, docs/data.md): how long Gustwork keeps each kind of data an
 * organization produces. Pure: the kinds, their defaults and limits, and reading the settings.
 * A business unit or a workspace may set its own, shorter periods (gustwork#223,
 * `scopedRetentionDays`); longer ones only when the organization allows it.
 * The worker's nightly purge (apps/worker/src/retention.ts) deletes what is past its period
 * and records what it deleted in the audit log. Audit events have their own, longer rules
 * (`auditRetentionDays`, at least a year) and are not set here.
 */

export const RETENTION_KINDS = ["sessions", "messages", "run_events", "sandbox_logs", "model_call_bodies", "doc_pages", "archived_code_index"] as const;
export type RetentionKind = (typeof RETENTION_KINDS)[number];

/** Days to keep each kind; null keeps it until its session, run or source is deleted. */
export type RetentionSettings = Partial<Record<RetentionKind, number | null>>;

export interface RetentionKindInfo {
  label: string;
  /** What is deleted, in a sentence for the settings page. */
  description: string;
  /** Null: kept until deleted with what it belongs to. */
  defaultDays: number | null;
  /** The plural noun the purge's audit event counts in. */
  unit: string;
}

export const RETENTION_INFO: Record<RetentionKind, RetentionKindInfo> = {
  sessions: {
    label: "Sessions and plans",
    description:
      "Whole sessions with nothing new in them for this long: their messages, plans, plan versions, comments and runs. Off by default. Pull requests on the code host are not touched.",
    defaultDays: null,
    unit: "sessions",
  },
  messages: {
    label: "Messages",
    description: "Conversation messages in sessions: questions, answers and the agent's replies. Plans and their versions are kept.",
    defaultDays: null,
    unit: "messages",
  },
  run_events: {
    label: "Run events",
    description: "Every entry on runs' timelines, including steps, tool calls and pull request details. Runs themselves, their status and cost are kept.",
    defaultDays: null,
    unit: "run events",
  },
  sandbox_logs: {
    label: "Sandbox logs",
    description: "Command, check and test output, agent activity and tool results recorded from sandboxes. A shorter period than run events is common.",
    defaultDays: null,
    unit: "sandbox log entries",
  },
  model_call_bodies: {
    label: "Model call bodies",
    description: "Request and response bodies of model calls, when they are stored at all. Call metadata (model, tokens, cost, status) is kept for usage and budgets.",
    defaultDays: 30,
    unit: "model call bodies",
  },
  doc_pages: {
    label: "Docs page copies",
    description: "Copies of pages read from docs sources for search. A copy older than this is deleted and read again at the next sync, if the page is still shared.",
    defaultDays: null,
    unit: "docs page copies",
  },
  archived_code_index: {
    label: "Code search index of archived repositories",
    description: "Indexed files of repositories archived on GitHub, counted from when Gustwork noticed. Unarchiving one indexes it again.",
    defaultDays: 30,
    unit: "archived repository indexes",
  },
};

/** Run events that hold what ran in the sandbox and what it printed: the "Sandbox logs" kind. */
export const SANDBOX_LOG_EVENT_TYPES = ["log", "agent.activity", "check.finished", "tests.finished", "tool.call", "tool.result", "egress.blocked"] as const;

/** At least a day, at most ten years. */
export const MIN_RETENTION_DAYS = 1;
export const MAX_RETENTION_DAYS = 3650;

/** The period in force for `kind`: the setting, else the default. */
export function retentionDays(settings: RetentionSettings | null | undefined, kind: RetentionKind): number | null {
  const v = settings?.[kind];
  return v === undefined ? RETENTION_INFO[kind].defaultDays : v;
}

/** Every kind's period in force. */
export const effectiveRetention = (settings: RetentionSettings | null | undefined): Record<RetentionKind, number | null> =>
  Object.fromEntries(RETENTION_KINDS.map((k) => [k, retentionDays(settings, k)])) as Record<RetentionKind, number | null>;

/**
 * Reads one field of the settings form: empty or "forever" keeps data, a number is days.
 * Throws with a message for the page when the number is out of range.
 */
export function parseRetentionDays(raw: string | null | undefined): number | null {
  const s = (raw ?? "").trim().toLowerCase();
  if (!s || s === "forever" || s === "keep") return null;
  const n = Number(s);
  if (!Number.isInteger(n)) throw new RangeError("Enter a whole number of days, or leave it empty to keep data.");
  if (n < MIN_RETENTION_DAYS || n > MAX_RETENTION_DAYS) throw new RangeError(`Between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS} days.`);
  return n;
}

/** "30 days", "Kept": for the page and the audit log. */
export const retentionLabel = (days: number | null) => (days === null ? "Kept" : `${days} ${days === 1 ? "day" : "days"}`);

/** The moment before which `kind` is deleted, or null when it is kept. */
export function retentionCutoff(settings: RetentionSettings | null | undefined, kind: RetentionKind, now: Date): Date | null {
  const days = retentionDays(settings, kind);
  return days === null ? null : new Date(now.getTime() - days * 86_400_000);
}

// ── Retention per business unit and workspace (gustwork#223) ────────────────

/**
 * The kinds a business unit or workspace may set its own period for. The code search index of
 * archived repositories belongs to the organization's repositories, not to a workspace.
 */
export const SCOPED_RETENTION_KINDS = RETENTION_KINDS.filter((k) => k !== "archived_code_index");

/** A unit's or workspace's own periods, in days. A kind left out follows the organization. */
export type ScopeRetention = Partial<Record<RetentionKind, number>>;

const stricter = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));

/**
 * The period in force for `kind` in a workspace: the organization's, and the business unit's and
 * workspace's own (`scopes`, either may be null), whichever is strictest. When the organization
 * lets units and workspaces keep data longer (`allowLonger`), a period they set replaces the
 * organization's instead, and the strictest of the unit's and the workspace's applies.
 */
export function scopedRetentionDays(org: RetentionSettings | null | undefined, allowLonger: boolean, scopes: readonly (ScopeRetention | null | undefined)[], kind: RetentionKind): number | null {
  const orgDays = retentionDays(org, kind);
  if (kind === "archived_code_index") return orgDays;
  const own = scopes.map((s) => s?.[kind]).filter((v): v is number => typeof v === "number");
  if (!own.length) return orgDays;
  const strictest = own.reduce<number | null>(stricter, null);
  return allowLonger ? strictest : stricter(orgDays, strictest);
}

/**
 * Why a unit or workspace can't keep `kind` for `days`, or null when it can: longer than the
 * organization keeps it, unless the organization allows longer periods.
 */
export function scopeRetentionProblem(org: RetentionSettings | null | undefined, allowLonger: boolean, kind: RetentionKind, days: number): string | null {
  const orgDays = retentionDays(org, kind);
  if (allowLonger || orgDays === null || days <= orgDays) return null;
  return `${RETENTION_INFO[kind].label}: the organization keeps them ${retentionLabel(orgDays).toLowerCase()}, and only an owner can allow longer here (Admin → Data).`;
}

/**
 * Reads a unit's or workspace's retention form: one field per kind, empty to follow the
 * organization. Throws a RangeError naming the kind for a number out of range or a period longer
 * than the organization allows.
 */
export function parseScopeRetention(get: (kind: RetentionKind) => string | null | undefined, org: RetentionSettings | null | undefined, allowLonger: boolean): { settings: ScopeRetention; problem: { kind: RetentionKind; message: string } | null } {
  const settings: ScopeRetention = {};
  for (const kind of SCOPED_RETENTION_KINDS) {
    const raw = (get(kind) ?? "").trim();
    if (!raw) continue;
    let days: number | null;
    try {
      days = parseRetentionDays(raw);
    } catch (e) {
      return { settings, problem: { kind, message: `${RETENTION_INFO[kind].label}: ${(e as Error).message}` } };
    }
    if (days === null) continue;
    const problem = scopeRetentionProblem(org, allowLonger, kind, days);
    if (problem) return { settings, problem: { kind, message: problem } };
    settings[kind] = days;
  }
  return { settings, problem: null };
}

/** "Inherited" or "30 days": a unit's or workspace's own setting, for the audit log. */
export const scopeRetentionLabel = (own: number | undefined) => (own === undefined ? "Inherited" : retentionLabel(own));
