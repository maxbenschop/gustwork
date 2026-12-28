import { AUDIT_CATEGORIES, isAuditAction, type AuditAction, type AuditCategory } from "@gustwork/core";

/** The audit log's filters, as they appear in the URL. The page and the export read the same ones. */
export interface AuditFilters {
  category: AuditCategory | null;
  action: AuditAction | null;
  /** A person's id, or "system". */
  actor: string | null;
  team: string | null;
  workspace: string | null;
  /** Inclusive day bounds, "YYYY-MM-DD". Null means no bound. */
  from: string | null;
  to: string | null;
  q: string;
  page: number;
}

export const DEFAULT_DAYS = 30;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (s: string) => UUID.test(s);
const day = (d: Date) => d.toISOString().slice(0, 10);
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export type RawParams = Record<string, string | string[] | undefined>;

/**
 * Reads filters from search params, ignoring anything malformed. With no `from` at all
 * the log shows the last 30 days; an empty `from` (a cleared date field) means all time.
 */
export function parseAuditFilters(params: RawParams, now = new Date()): AuditFilters {
  const category = one(params.category);
  const action = one(params.action);
  const actor = one(params.actor);
  const team = one(params.team);
  const workspace = one(params.workspace);
  const from = one(params.from);
  const to = one(params.to);
  const page = Number(one(params.page));
  return {
    category: AUDIT_CATEGORIES.some((c) => c.id === category) ? (category as AuditCategory) : null,
    action: action && isAuditAction(action) ? action : null,
    actor: actor && (actor === "system" || isUuid(actor)) ? actor : null,
    team: team && isUuid(team) ? team : null,
    workspace: workspace && isUuid(workspace) ? workspace : null,
    from: from === undefined ? day(new Date(now.getTime() - DEFAULT_DAYS * 86_400_000)) : from && DAY.test(from) ? from : null,
    to: to && DAY.test(to) ? to : null,
    q: (one(params.q) ?? "").trim().slice(0, 200),
    page: Number.isInteger(page) && page > 1 ? page : 1,
  };
}

/** Back to search params, leaving out defaults so links stay short. `from` is always kept so "all time" survives. */
export function filtersToParams(f: AuditFilters, overrides: Partial<AuditFilters> = {}): URLSearchParams {
  const merged = { ...f, ...overrides };
  const p = new URLSearchParams();
  if (merged.category) p.set("category", merged.category);
  if (merged.action) p.set("action", merged.action);
  if (merged.actor) p.set("actor", merged.actor);
  if (merged.team) p.set("team", merged.team);
  if (merged.workspace) p.set("workspace", merged.workspace);
  p.set("from", merged.from ?? "");
  if (merged.to) p.set("to", merged.to);
  if (merged.q) p.set("q", merged.q);
  if (merged.page > 1) p.set("page", String(merged.page));
  return p;
}

/** True when anything narrows the log beyond the default last 30 days. */
export function isFiltered(f: AuditFilters, now = new Date()): boolean {
  const d = parseAuditFilters({}, now);
  return !!(f.category || f.action || f.actor || f.team || f.workspace || f.to || f.q || f.from !== d.from);
}

/** Escapes % and _ for a LIKE pattern. */
export const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
