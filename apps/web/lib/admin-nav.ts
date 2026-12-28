/*
 * The Admin group of the sidebar (gustwork#198): which pages show at once and which sit under
 * "Advanced". A four-person company needs Models, People and Usage in week one; Policies, Data or
 * the audit log mean something once there is a compliance team. Every page keeps its URL and stays
 * in the command palette; only the default list is short.
 *
 * Pure, so the rules are tested without rendering the sidebar (admin-nav.test.ts).
 */

export type AdminPageKey = "setup" | "models" | "people" | "usage" | "environments" | "integrations" | "security" | "tools" | "code-search" | "blueprints" | "reviewers" | "insights" | "audit" | "policies" | "data";

export interface AdminPage {
  key: AdminPageKey;
  href: string;
  label: string;
  /** Other routes that belong to this entry: Evals opens from Reviewers. */
  also?: string[];
}

/** The pages every organization sees, in this order. */
export const CORE_ADMIN_PAGES: readonly AdminPage[] = [
  { key: "setup", href: "/admin/setup", label: "Setup" },
  { key: "models", href: "/admin/models", label: "Models" },
  { key: "people", href: "/admin/people", label: "People" },
  { key: "usage", href: "/admin/usage", label: "Usage" },
  { key: "environments", href: "/admin/environments", label: "Environments" },
  { key: "integrations", href: "/admin/integrations", label: "Integrations" },
  { key: "security", href: "/admin/security", label: "Security" },
];

/** The pages under "Advanced" until the organization uses them. */
export const ADVANCED_ADMIN_PAGES: readonly AdminPage[] = [
  { key: "tools", href: "/admin/tools", label: "Tools" },
  { key: "code-search", href: "/admin/code-search", label: "Code search" },
  { key: "blueprints", href: "/admin/blueprints", label: "Blueprints" },
  { key: "reviewers", href: "/admin/reviewers", label: "Reviewers", also: ["/admin/evals"] },
  { key: "insights", href: "/admin/insights", label: "Insights" },
  { key: "audit", href: "/admin/audit", label: "Audit log" },
  { key: "policies", href: "/admin/policies", label: "Policies" },
  { key: "data", href: "/admin/data", label: "Data" },
];

export const ADMIN_PAGES: readonly AdminPage[] = [...CORE_ADMIN_PAGES, ...ADVANCED_ADMIN_PAGES];

/** Whether `path` is this page or something under it. */
export function onAdminPage(page: AdminPage, path: string): boolean {
  return [page.href, ...(page.also ?? [])].some((href) => path === href || path.startsWith(`${href}/`));
}

export interface AdminNavInput {
  /** Setup's checklist is complete: Setup leaves the main list. */
  setupDone: boolean;
  /** Advanced pages the organization has put something in (a tool, a policy). */
  used: readonly AdminPageKey[];
  /** Audit log is only listed for people with "View audit log". */
  canViewAuditLog: boolean;
}

/**
 * The two lists of the Admin group. A page with data in it is in the main list, after the core
 * pages; Setup moves to Advanced once it is done. Neither list depends on the page being viewed,
 * so nothing moves under the pointer when a link is followed: being on an Advanced page opens the
 * subgroup instead (`advancedHolds`).
 */
export function adminNav({ setupDone, used, canViewAuditLog }: AdminNavInput): { main: AdminPage[]; advanced: AdminPage[] } {
  const allowed = (p: AdminPage) => p.key !== "audit" || canViewAuditLog;
  const inUse = new Set(used);
  const core = CORE_ADMIN_PAGES.filter((p) => p.key !== "setup" || !setupDone);
  const promoted = ADVANCED_ADMIN_PAGES.filter((p) => inUse.has(p.key) && allowed(p));
  const rest = ADVANCED_ADMIN_PAGES.filter((p) => !inUse.has(p.key) && allowed(p));
  return { main: [...core, ...promoted], advanced: [...(setupDone ? CORE_ADMIN_PAGES.filter((p) => p.key === "setup") : []), ...rest] };
}

/**
 * Where /admin goes (gustwork#344): the first page of the sidebar's Admin group. Setup and Models
 * open for everyone, read-only without the permission to change them, so no check is needed here.
 */
export const firstAdminPage = (setupDone: boolean): AdminPage => adminNav({ setupDone, used: [], canViewAuditLog: false }).main[0]!;

/** Whether the page being viewed is one of `advanced`: the subgroup then opens so the current page is in view. */
export const advancedHolds = (advanced: readonly AdminPage[], path: string) => advanced.some((p) => onAdminPage(p, path));

/** What "used" is decided from; the layout loads it in one query (app/(app)/layout.tsx). */
export interface AdminUsageFacts {
  /** A tool (MCP server) was added. */
  tools: boolean;
  /** A code search backend was chosen on Admin → Code search (null: never saved). */
  codeSearch: unknown;
  /** Reviewers: a custom prompt version was saved, an eval set built or an eval run. */
  reviewerVersions: boolean;
  evalSets: boolean;
  evalRuns: boolean;
  /** The audit log is streamed somewhere (Audit log → Streaming). */
  auditStreams: boolean;
  policy: object | null | undefined;
  /** "Agent branch names" on Policies: saved next to `policy`, not in it (null: the default). */
  branchPattern: string | null | undefined;
  retention: object | null | undefined;
  redaction: { cardNumbers?: boolean; patterns?: readonly unknown[] } | null | undefined;
  storeModelCallBodies: boolean | null | undefined;
}

const filled = (v: unknown): boolean => {
  if (v === null || v === undefined || v === false || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
};

/**
 * The Advanced pages this organization has used. Blueprints and Insights have no setting of their
 * own to go by (they list what runs already produced), so they stay under Advanced. The audit log
 * counts once it is streamed; `adminNav` still hides it from people who may not view it.
 */
export function usedAdminPages(f: AdminUsageFacts): AdminPageKey[] {
  const used: AdminPageKey[] = [];
  if (f.tools) used.push("tools");
  if (filled(f.codeSearch)) used.push("code-search");
  if (f.reviewerVersions || f.evalSets || f.evalRuns) used.push("reviewers");
  if (f.auditStreams) used.push("audit");
  if (Object.values(f.policy ?? {}).some(filled) || filled(f.branchPattern)) used.push("policies");
  if (filled(f.retention) || filled(f.redaction?.patterns) || f.redaction?.cardNumbers || f.storeModelCallBodies) used.push("data");
  return used;
}
