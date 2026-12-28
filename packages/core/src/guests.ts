/**
 * Guest teams on a shared repository (gustwork#221, docs/permissions.md "Guest teams").
 *
 * A workspace keeps one owning team and may add guest teams, each with a level:
 * - "view": its members see the workspace and everything in it, and may comment.
 * - "hand_off" ("Plan and hand off"): they may also start sessions, write plans and hand off,
 *   as far as their role allows. Their runs use the guest team's Access and budget.
 * A guest team may be limited to paths of the repository (`services/payments/**`): the git
 * gateway refuses a push from one of its runs that changes a file outside them
 * (@gustwork/egress git-paths.ts).
 *
 * Pure functions only. The rule that picks the team a run is billed to is also a trigger on
 * `runs` (migration 0062), so every way a run is inserted follows it: keep the two the same.
 */
import type { Forge } from "./ports";
import { CODEOWNERS_PATHS, parseCodeowners, patternRegex, teamSlug, type CodeownersRule } from "./review-inbox";

export const GUEST_LEVELS = ["view", "hand_off"] as const;
export type GuestLevel = (typeof GUEST_LEVELS)[number];

export const GUEST_LEVEL_LABELS: Record<GuestLevel, string> = { view: "View", hand_off: "Plan and hand off" };

export interface WorkspaceGuest {
  teamId: string;
  teamName?: string | null;
  level: GuestLevel;
  /** Path scopes (`services/payments/**`). Empty: the whole repository. */
  paths: readonly string[];
}

export const isGuestLevel = (v: unknown): v is GuestLevel => (GUEST_LEVELS as readonly unknown[]).includes(v);

// ── Path scopes ─────────────────────────────────────────────────────────────

/** Most path scopes one guest team may have. */
export const MAX_PATH_SCOPES = 50;

/**
 * Checks and normalises one path scope, as people type it: `services/payments/**`,
 * `services/payments/` (both: everything under that directory), `services/payments` (that path
 * and everything under it),
 * `libs/*.proto`, `/README.md`. Paths are from the repository's root.
 */
export function parsePathScope(input: string): { scope: string } | { error: string } {
  let s = input.trim().replace(/\\/g, "/");
  if (!s) return { error: "Enter a path." };
  s = s.replace(/^\/+/, "").replace(/^\.\//, "");
  if (!s) return { error: "Leave the paths empty to allow the whole repository." };
  if (s.length > 300) return { error: `"${input.trim().slice(0, 40)}…" is too long.` };
  if (/[\0\n\r]/.test(s)) return { error: "A path can't contain line breaks." };
  if (s.split("/").some((part) => part === "." || part === "..")) return { error: `"${s}" can't contain "." or ".." parts.` };
  if (s.includes("//")) return { error: `"${s}" has an empty part.` };
  if (/^\*\*\/?$/.test(s)) return { error: "Leave the paths empty to allow the whole repository." };
  // A directory with a trailing slash means everything under it. Without one, a path matches
  // itself and everything under it (patternRegex), so `services/payments` works either way.
  if (s.endsWith("/")) s = `${s}**`;
  return { scope: s };
}

/** Parses one scope per line or comma; returns the scopes, or the first problem. */
export function parsePathScopes(text: string): { scopes: string[] } | { error: string } {
  const parts = text.split(/[\n,]/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > MAX_PATH_SCOPES) return { error: `At most ${MAX_PATH_SCOPES} paths.` };
  const scopes: string[] = [];
  for (const p of parts) {
    const r = parsePathScope(p);
    if ("error" in r) return r;
    if (!scopes.includes(r.scope)) scopes.push(r.scope);
  }
  return { scopes };
}

const scopeRegex = (scope: string) => patternRegex(`/${scope}`);

/** Whether a repository path (`services/payments/api.ts`) is inside one of `scopes`. No scopes: everything is. */
export function pathInScopes(path: string, scopes: readonly string[]): boolean {
  if (scopes.length === 0) return true;
  const p = path.replace(/^\/+/, "");
  return scopes.some((s) => scopeRegex(s).test(p));
}

/** The paths of `paths` outside `scopes`, in order. */
export function pathsOutside(paths: readonly string[], scopes: readonly string[]): string[] {
  return scopes.length === 0 ? [] : paths.filter((p) => !pathInScopes(p, scopes));
}

/** "services/payments/** and libs/proto/**" */
export function describeScopes(scopes: readonly string[]): string {
  if (scopes.length <= 1) return scopes[0] ?? "the whole repository";
  return `${scopes.slice(0, -1).join(", ")} and ${scopes.at(-1)}`;
}

// ── Who a person works as ───────────────────────────────────────────────────

/**
 * Guests in the order that decides between two of them: by lower-cased name in code point order,
 * then id. The trigger in migration 0062 orders the same way (`lower(name) COLLATE "C", id`).
 */
export function sortGuests<T extends Pick<WorkspaceGuest, "teamId" | "teamName">>(guests: readonly T[]): T[] {
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...guests].sort((a, b) => cmp((a.teamName ?? "").toLowerCase(), (b.teamName ?? "").toLowerCase()) || cmp(a.teamId, b.teamId));
}

/**
 * The team a person's work in a workspace is billed to and checked against:
 * - in the owning team (or the workspace has none and they are in no guest team that may hand off): the owning team;
 * - otherwise the first guest team, by name, they are in that may plan and hand off.
 * `guest` is set when that is a guest team, with its path scopes.
 */
export function actingTeam(memberOf: readonly string[], ws: { teamId: string | null; guests?: readonly WorkspaceGuest[] }): { teamId: string | null; guest: WorkspaceGuest | null } {
  if (ws.teamId && memberOf.includes(ws.teamId)) return { teamId: ws.teamId, guest: null };
  const guest = sortGuests((ws.guests ?? []).filter((g) => g.level === "hand_off" && memberOf.includes(g.teamId)))[0];
  return guest ? { teamId: guest.teamId, guest } : { teamId: ws.teamId, guest: null };
}

/** The guest teams of `ws` that `memberOf` is in, best level first. */
export function guestTeamsOf(memberOf: readonly string[], guests: readonly WorkspaceGuest[] | undefined): WorkspaceGuest[] {
  return sortGuests((guests ?? []).filter((g) => memberOf.includes(g.teamId))).sort((a, b) => (a.level === b.level ? 0 : a.level === "hand_off" ? -1 : 1));
}

// ── CODEOWNERS suggestions ──────────────────────────────────────────────────

export interface GuestSuggestion {
  teamId: string;
  teamName: string;
  /** Path scopes from the CODEOWNERS patterns that name the team. */
  paths: string[];
  /** The code host team as CODEOWNERS names it: "@acme/payments". */
  owner: string;
}

/**
 * A CODEOWNERS pattern as a path scope that matches the same files: `/services/payments/` →
 * `services/payments/**`. A pattern without a slash at its start or middle matches anywhere on
 * GitHub (`*.md`, `docs/`), so it is kept matching at any depth. The catch-all `*` gives none.
 */
export function codeownersScope(pattern: string): string | null {
  if (pattern === "*" || pattern === "/*" || pattern === "**" || pattern === "/**") return null;
  const anchored = pattern.startsWith("/") || pattern.replace(/\/$/, "").includes("/");
  const raw = anchored ? pattern : `**/${pattern}`;
  const r = parsePathScope(raw);
  return "scope" in r ? r.scope : null;
}

/**
 * Guest teams to suggest for a workspace from its repository's CODEOWNERS: each Gustwork team
 * whose name matches a code host team named there (`@acme/payments` ↔ "Payments", as review
 * routing matches them), with the paths it owns. The owning team and teams already added are left out.
 */
export function suggestGuests(codeowners: string | CodeownersRule[], teams: readonly { id: string; name: string }[], exclude: readonly string[]): GuestSuggestion[] {
  const rules = typeof codeowners === "string" ? parseCodeowners(codeowners) : codeowners;
  const out = new Map<string, GuestSuggestion>();
  for (const rule of rules) {
    const scope = codeownersScope(rule.pattern);
    for (const owner of rule.owners) {
      if (!owner.startsWith("@") || !owner.includes("/")) continue;
      const slug = owner.split("/")[1]!.toLowerCase();
      const team = teams.find((t) => teamSlug(t.name) === slug);
      if (!team || exclude.includes(team.id)) continue;
      const s = out.get(team.id) ?? { teamId: team.id, teamName: team.name, paths: [], owner };
      if (scope && !s.paths.includes(scope)) s.paths.push(scope);
      out.set(team.id, s);
    }
  }
  return [...out.values()].sort((a, b) => a.teamName.localeCompare(b.teamName, "en"));
}

/**
 * The repository's CODEOWNERS on `ref`, from the first place GitHub looks that has one (`CODEOWNERS_PATHS`).
 * Null when there is none.
 */
export async function readCodeowners(forge: Pick<Forge, "readFiles">, repo: string, ref: string): Promise<string | null> {
  for (const path of CODEOWNERS_PATHS) {
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const name = path.slice(path.lastIndexOf("/") + 1);
    const [file] = await forge.readFiles({ repo, ref, dir, match: (n) => n === name });
    if (file) return file.content;
  }
  return null;
}
