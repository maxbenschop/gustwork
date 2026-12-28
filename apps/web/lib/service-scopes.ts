import { type AnyPermission, CONFIG_SECTIONS, configPermission } from "@gustwork/core";

/**
 * What a service account may do, and when its tokens stop working (docs/integrations.md, "Service
 * accounts"). A service account is no person: it has no role, and reaches only the /api/v1 routes
 * one of its scopes names. Pure rules, shared by the API, the admin pages and the tests.
 */
export const SERVICE_SCOPES = [
  { id: "deployments:write", label: "Report deployments", route: "POST /api/v1/deployments" },
  { id: "test-maps:write", label: "Upload test maps", route: "POST /api/v1/test-maps" },
  { id: "runs:read", label: "Read runs", route: "GET /api/v1/runs" },
  { id: "config:read", label: "Export configuration", route: "GET /api/v1/admin/config" },
] as const;
export type ServiceScope = (typeof SERVICE_SCOPES)[number]["id"];

/**
 * The permissions each scope stands in for. Giving an account a scope, or minting a token for it,
 * grants what the scope can do, so the person doing it must hold these: "You can't grant
 * permissions you don't hold" (checkGrantPermissions), as for roles.
 * - Deployments and test maps need Manage workspaces on a person's token too.
 * - runs:read reads runs in every workspace; only Manage workspaces sees them all.
 * - config:read exports every section, so it needs each section's own permission.
 */
export const SCOPE_PERMISSIONS: Record<ServiceScope, readonly AnyPermission[]> = {
  "deployments:write": ["manage_workspaces"],
  "test-maps:write": ["manage_workspaces"],
  "runs:read": ["view_workspaces", "manage_workspaces"],
  "config:read": [...new Set(CONFIG_SECTIONS.map(configPermission))],
};

/** Every permission `scopes` stand in for. */
export const scopePermissions = (scopes: readonly string[]): AnyPermission[] => [
  ...new Set(SERVICE_SCOPES.filter((s) => scopes.includes(s.id)).flatMap((s) => SCOPE_PERMISSIONS[s.id])),
];

export const SERVICE_TOKEN_PREFIX = "gustwork_svc_";
export const isServiceToken = (token: string) => token.startsWith(SERVICE_TOKEN_PREFIX);

import { SERVICE_TOKEN_DAY_OPTIONS } from "./service-token-days";

export { DEFAULT_SERVICE_TOKEN_DAYS, SERVICE_TOKEN_DAY_OPTIONS } from "./service-token-days";
/** How long a rotated token keeps working, so a pipeline can switch to the new one. */
export const ROTATION_OVERLAP_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const scopeLabel = (scope: string) => SERVICE_SCOPES.find((s) => s.id === scope)?.label ?? scope;

/** The scopes ticked on a form, in a fixed order. Unknown ones are refused, none is allowed. */
export function parseServiceScopes(values: readonly string[]): ServiceScope[] {
  const unknown = values.find((v) => !SERVICE_SCOPES.some((s) => s.id === v));
  if (unknown) throw new Error(`There is no scope called ${unknown}.`);
  return SERVICE_SCOPES.map((s) => s.id).filter((id) => values.includes(id));
}

/** A token lifetime in days from a form: one of the offered choices, at most a year. */
export function serviceTokenDays(value: string | number | null | undefined): number {
  const n = Number(value);
  if (!(SERVICE_TOKEN_DAY_OPTIONS as readonly number[]).includes(n)) throw new Error("Choose when the token expires.");
  return n;
}

export const serviceTokenExpiry = (days: number, now = new Date()) => new Date(now.getTime() + days * DAY_MS);

/** A rotated token's new expiry: the overlap from now, never later than it already had. */
export function rotatedExpiry(current: Date, now = new Date()): Date {
  return new Date(Math.min(current.getTime(), now.getTime() + ROTATION_OVERLAP_MS));
}

/** The lifetime a rotation gives the new token: the old token's, rounded to whole days, within the limits. */
export function rotationDays(token: { createdAt: Date; expiresAt: Date }): number {
  const days = Math.round((token.expiresAt.getTime() - token.createdAt.getTime()) / DAY_MS);
  return Math.min(Math.max(days, 1), 365);
}

export type ServiceTokenState = "ok" | "revoked" | "expired" | "disabled";

/**
 * Whether a token may be used now. An account is disabled by Disable, or when its owner team was
 * deleted (`ownerTeamId` null): it never outlives the team that answers for it.
 */
export function serviceTokenState(
  token: { expiresAt: Date; revokedAt: Date | null },
  account: { disabledAt: Date | null; ownerTeamId: string | null },
  now = new Date(),
): ServiceTokenState {
  if (token.revokedAt) return "revoked";
  if (account.disabledAt || !account.ownerTeamId) return "disabled";
  if (token.expiresAt.getTime() <= now.getTime()) return "expired";
  return "ok";
}

/** Whether a token limited to `workspaceIds` (null: every workspace) reaches `workspaceId`. */
export const reachesWorkspace = (workspaceIds: readonly string[] | null, workspaceId: string) => workspaceIds === null || workspaceIds.includes(workspaceId);
