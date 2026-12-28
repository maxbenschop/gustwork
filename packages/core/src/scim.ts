/**
 * SCIM 2.0 (RFC 7643, 7644) as identity providers speak it: the resources, filters and PATCH
 * operations Okta, Entra ID, OneLogin and JumpCloud send to /scim/v2. Pure functions only; the web
 * app reads and writes the database around them (apps/web/lib/scim.ts, docs/sign-in.md).
 *
 * What the providers do that the RFC leaves open, and is handled here:
 * - Entra ID writes `op` capitalised ("Replace"), sends booleans as "True"/"False" strings, and
 *   sends PATCH operations without a path whose value is an object of attributes, some of them
 *   dotted ("name.givenName").
 * - Okta deactivates with `replace active false`; Entra ID may also DELETE.
 * - Group members are removed with a value filter in the path (`members[value eq "id"]`) or with a
 *   list of values on the plain `members` path.
 * Unknown attributes (title, addresses, the enterprise extension...) are accepted and ignored, so
 * a provider that sends more than Gustwork keeps doesn't fail.
 */

export const SCIM_SCHEMAS = {
  user: "urn:ietf:params:scim:schemas:core:2.0:User",
  group: "urn:ietf:params:scim:schemas:core:2.0:Group",
  enterpriseUser: "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User",
  list: "urn:ietf:params:scim:api:messages:2.0:ListResponse",
  patch: "urn:ietf:params:scim:api:messages:2.0:PatchOp",
  error: "urn:ietf:params:scim:api:messages:2.0:Error",
  serviceProviderConfig: "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig",
  resourceType: "urn:ietf:params:scim:schemas:core:2.0:ResourceType",
  schema: "urn:ietf:params:scim:schemas:core:2.0:Schema",
} as const;

export const SCIM_CONTENT_TYPE = "application/scim+json";

export type ScimErrorType = "invalidFilter" | "invalidSyntax" | "invalidPath" | "invalidValue" | "uniqueness" | "mutability" | "noTarget" | "tooMany";

/** An error with an HTTP status, rendered as a SCIM error response. */
export class ScimError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly scimType?: ScimErrorType,
  ) {
    super(message);
  }
}

export const scimErrorBody = (e: ScimError) => ({ schemas: [SCIM_SCHEMAS.error], status: String(e.status), ...(e.scimType ? { scimType: e.scimType } : {}), detail: e.message });

// ── Filters ──────────────────────────────────────────────────────────────────

/** One `attribute eq "value"` comparison. Filters are one or more of these joined by `and`. */
export interface ScimComparison {
  /** Lower-cased attribute path: "username", "externalid", "emails.value", "displayname", "id". */
  attr: string;
  value: string;
}

const FILTERABLE = new Set(["username", "externalid", "emails.value", "emails[type eq \"work\"].value", "displayname", "id", "members.value"]);

/**
 * Parses the filters identity providers send: `userName eq "ana@acme.com"`, `externalId eq "00u1"`,
 * `displayName eq "Payments"`, joined by `and`. Anything else is refused with `invalidFilter`
 * (RFC 7644 3.4.2.2), which providers handle by listing instead.
 */
export function parseScimFilter(filter: string | null | undefined): ScimComparison[] {
  if (!filter?.trim()) return [];
  if (filter.length > 1000) throw new ScimError(400, "The filter is too long.", "invalidFilter");
  const out: ScimComparison[] = [];
  const re = /^\s*([A-Za-z][\w.:]*(?:\[type eq "work"\])?(?:\.value)?)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*(?:\s(and)\s|$)/i;
  let rest = filter;
  for (;;) {
    const m = re.exec(rest);
    if (!m) throw new ScimError(400, `Gustwork supports filters of the form attribute eq "value", joined by and. Got: ${filter.slice(0, 200)}`, "invalidFilter");
    const attr = stripUrn(m[1]!).toLowerCase();
    if (!FILTERABLE.has(attr)) throw new ScimError(400, `Can't filter on ${m[1]}.`, "invalidFilter");
    out.push({ attr: attr === 'emails[type eq "work"].value' ? "emails.value" : attr, value: m[2]!.replace(/\\(.)/g, "$1") });
    if (!m[3]) break;
    rest = rest.slice(m[0].length);
  }
  return out;
}

/** "urn:ietf:params:scim:schemas:core:2.0:User:userName" → "userName". */
const stripUrn = (path: string) => path.replace(/^urn:ietf:params:scim:schemas:core:2\.0:(User|Group):/i, "");

// ── Paging ───────────────────────────────────────────────────────────────────

export const SCIM_MAX_RESULTS = 200;

/** `startIndex` (1-based) and `count` from the query string, clamped. */
export function scimPage(params: URLSearchParams): { startIndex: number; count: number } {
  const startIndex = Math.max(1, Math.floor(Number(params.get("startIndex") ?? 1)) || 1);
  const raw = params.get("count");
  const count = raw === null ? 100 : Math.min(SCIM_MAX_RESULTS, Math.max(0, Math.floor(Number(raw)) || 0));
  return { startIndex, count };
}

export const scimList = (resources: unknown[], total: number, startIndex: number) => ({
  schemas: [SCIM_SCHEMAS.list],
  totalResults: total,
  startIndex,
  itemsPerPage: resources.length,
  Resources: resources,
});

// ── Values ───────────────────────────────────────────────────────────────────

/** true, "true", "True" → true. Anything else that isn't a boolean is refused. */
export function scimBool(v: unknown, attr: string): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "string" && /^(true|false)$/i.test(v.trim())) return v.trim().toLowerCase() === "true";
  throw new ScimError(400, `${attr} must be true or false.`, "invalidValue");
}

const text = (v: unknown, max = 300): string | null => {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string" && typeof v !== "number") throw new ScimError(400, "Expected a string.", "invalidValue");
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Case-insensitive property lookup: SCIM attribute names are case-insensitive. */
function prop(o: Record<string, unknown>, name: string): unknown {
  const key = Object.keys(o).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : o[key];
}

// ── Users ────────────────────────────────────────────────────────────────────

/** What Gustwork keeps of a SCIM User. */
export interface ScimUser {
  userName: string;
  externalId: string | null;
  active: boolean;
  givenName: string | null;
  familyName: string | null;
  /** name.formatted or displayName, when sent. */
  displayName: string | null;
  /** The work (or primary, or first) email. */
  email: string | null;
}

function emailFrom(emails: unknown): string | null {
  if (!Array.isArray(emails)) return null;
  const list = emails.filter(isObject);
  const pick = list.find((e) => scimTrue(prop(e, "primary"))) ?? list.find((e) => String(prop(e, "type") ?? "").toLowerCase() === "work") ?? list[0];
  return pick ? text(prop(pick, "value")) : null;
}

const scimTrue = (v: unknown) => v === true || (typeof v === "string" && v.toLowerCase() === "true");

/** Reads a User from a POST or PUT body. */
export function scimUserFromResource(body: unknown): ScimUser {
  if (!isObject(body)) throw new ScimError(400, "The request body must be a SCIM User.", "invalidSyntax");
  const userName = text(prop(body, "userName"));
  if (!userName) throw new ScimError(400, "userName is required.", "invalidValue");
  const name = prop(body, "name");
  const n = isObject(name) ? name : {};
  const active = prop(body, "active");
  return {
    userName,
    externalId: text(prop(body, "externalId")),
    active: active === undefined ? true : scimBool(active, "active"),
    givenName: text(prop(n, "givenName")),
    familyName: text(prop(n, "familyName")),
    displayName: text(prop(n, "formatted")) ?? text(prop(body, "displayName")),
    email: emailFrom(prop(body, "emails")),
  };
}

export interface PatchOperation {
  op: "add" | "replace" | "remove";
  path: string | null;
  value: unknown;
}

/** The Operations of a PatchOp body, with `op` lower-cased (Entra ID capitalises it). */
export function scimPatchOperations(body: unknown): PatchOperation[] {
  if (!isObject(body)) throw new ScimError(400, "The request body must be a SCIM PatchOp.", "invalidSyntax");
  const ops = prop(body, "Operations");
  if (!Array.isArray(ops) || !ops.length) throw new ScimError(400, "Operations must be a non-empty list.", "invalidSyntax");
  if (ops.length > 1000) throw new ScimError(400, "Too many operations in one request.", "tooMany");
  return ops.map((o) => {
    if (!isObject(o)) throw new ScimError(400, "Each operation must be an object.", "invalidSyntax");
    const op = String(prop(o, "op") ?? "").toLowerCase();
    if (op !== "add" && op !== "replace" && op !== "remove") throw new ScimError(400, `Unknown operation ${String(prop(o, "op"))}.`, "invalidSyntax");
    const path = prop(o, "path");
    return { op, path: typeof path === "string" && path.trim() ? stripUrn(path.trim()) : null, value: prop(o, "value") };
  });
}

/** Applies one attribute of a User PATCH. Unknown attributes are ignored. */
function setUserAttr(u: ScimUser, path: string, value: unknown, remove: boolean): ScimUser {
  const p = path.toLowerCase();
  const v = remove ? null : value;
  switch (p) {
    case "active":
      if (remove) throw new ScimError(400, "active can't be removed.", "mutability");
      return { ...u, active: scimBool(v, "active") };
    case "username": {
      const userName = text(v);
      if (!userName) throw new ScimError(400, "userName can't be empty.", "invalidValue");
      return { ...u, userName };
    }
    case "externalid":
      return { ...u, externalId: text(v) };
    case "displayname":
    case "name.formatted":
      return { ...u, displayName: text(v) };
    case "name.givenname":
      return { ...u, givenName: text(v) };
    case "name.familyname":
      return { ...u, familyName: text(v) };
    case "name": {
      const n = isObject(v) ? v : {};
      return { ...u, givenName: text(prop(n, "givenName")) ?? (remove ? null : u.givenName), familyName: text(prop(n, "familyName")) ?? (remove ? null : u.familyName), displayName: text(prop(n, "formatted")) ?? (remove ? null : u.displayName) };
    }
    case "emails":
      return { ...u, email: remove ? null : (emailFrom(Array.isArray(v) ? v : [v]) ?? u.email) };
    case 'emails[type eq "work"].value':
    case "emails[primary eq true].value":
    case "emails.value":
      return { ...u, email: text(v) };
    default:
      return u;
  }
}

/** Applies a User PatchOp. Owners of the values (Gustwork) decide what the result means; this only computes it. */
export function applyScimUserPatch(current: ScimUser, ops: readonly PatchOperation[]): ScimUser {
  let u = current;
  for (const o of ops) {
    if (o.path) {
      u = setUserAttr(u, o.path, o.value, o.op === "remove");
      continue;
    }
    if (o.op === "remove") throw new ScimError(400, "A remove operation needs a path.", "noTarget");
    if (!isObject(o.value)) throw new ScimError(400, "An operation without a path needs an object value.", "invalidValue");
    for (const [k, v] of Object.entries(o.value)) {
      const key = stripUrn(k);
      // A nested object ("name": {...}) or a dotted key ("name.givenName") both work.
      u = setUserAttr(u, key, v, false);
    }
  }
  return u;
}

/** The person's name for Gustwork: formatted name, else given and family name, else the user name. */
export function scimDisplayName(u: ScimUser): string {
  return (u.displayName ?? ([u.givenName, u.familyName].filter(Boolean).join(" ") || u.userName)).slice(0, 200);
}

/** The person's email for Gustwork: the work email, else a user name that is an email. Null when neither is. */
export function scimEmail(u: ScimUser): string | null {
  const ok = (v: string | null) => (v && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v.toLowerCase() : null);
  return ok(u.email) ?? ok(u.userName);
}

export interface ScimUserRow {
  id: string;
  user: ScimUser;
  created: Date;
  lastModified: Date;
}

export function scimUserResource(r: ScimUserRow, base: string) {
  const { user: u } = r;
  return {
    schemas: [SCIM_SCHEMAS.user],
    id: r.id,
    ...(u.externalId ? { externalId: u.externalId } : {}),
    userName: u.userName,
    name: { ...(u.givenName ? { givenName: u.givenName } : {}), ...(u.familyName ? { familyName: u.familyName } : {}), formatted: scimDisplayName(u) },
    displayName: scimDisplayName(u),
    emails: u.email ? [{ value: u.email, type: "work", primary: true }] : [],
    active: u.active,
    groups: [],
    meta: { resourceType: "User", created: r.created.toISOString(), lastModified: r.lastModified.toISOString(), location: `${base}/scim/v2/Users/${r.id}` },
  };
}

// ── Groups ───────────────────────────────────────────────────────────────────

export interface ScimGroup {
  displayName: string;
  externalId: string | null;
  /** User ids. */
  members: string[];
}

function memberIds(v: unknown): string[] {
  const list = Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
  return list.map((m) => {
    const id = isObject(m) ? prop(m, "value") : m;
    if (typeof id !== "string" || !id.trim()) throw new ScimError(400, "Each member needs a value (the user's id).", "invalidValue");
    return id.trim();
  });
}

export function scimGroupFromResource(body: unknown): ScimGroup {
  if (!isObject(body)) throw new ScimError(400, "The request body must be a SCIM Group.", "invalidSyntax");
  const displayName = text(prop(body, "displayName"));
  if (!displayName) throw new ScimError(400, "displayName is required.", "invalidValue");
  return { displayName, externalId: text(prop(body, "externalId")), members: [...new Set(memberIds(prop(body, "members")))] };
}

const MEMBER_FILTER = /^members\[value eq "([^"]+)"\]$/i;

/** Applies a Group PatchOp: the new name and external id, and the members to add and remove. */
export function applyScimGroupPatch(current: ScimGroup, ops: readonly PatchOperation[]): ScimGroup {
  let g: ScimGroup = { ...current, members: [...current.members] };
  const set = (members: Iterable<string>) => (g = { ...g, members: [...new Set(members)] });
  for (const o of ops) {
    const path = o.path?.toLowerCase() ?? null;
    const filtered = o.path ? MEMBER_FILTER.exec(o.path) : null;
    if (filtered) {
      if (o.op === "remove") set(g.members.filter((m) => m !== filtered[1]));
      else set([...g.members, filtered[1]!]);
      continue;
    }
    if (path === "members") {
      const ids = memberIds(o.value);
      if (o.op === "add") set([...g.members, ...ids]);
      else if (o.op === "replace") set(ids);
      // A remove with no value removes everyone; with values, those (Entra ID sends them this way).
      else set(o.value === undefined || o.value === null ? [] : g.members.filter((m) => !ids.includes(m)));
      continue;
    }
    if (path === "displayname") {
      const displayName = text(o.value);
      if (!displayName || o.op === "remove") throw new ScimError(400, "displayName can't be empty.", "invalidValue");
      g = { ...g, displayName };
      continue;
    }
    if (path === "externalid") {
      g = { ...g, externalId: o.op === "remove" ? null : text(o.value) };
      continue;
    }
    if (path) continue; // an attribute Gustwork doesn't keep
    if (o.op === "remove") throw new ScimError(400, "A remove operation needs a path.", "noTarget");
    if (!isObject(o.value)) throw new ScimError(400, "An operation without a path needs an object value.", "invalidValue");
    const name = prop(o.value, "displayName");
    if (name !== undefined) {
      const displayName = text(name);
      if (!displayName) throw new ScimError(400, "displayName can't be empty.", "invalidValue");
      g = { ...g, displayName };
    }
    const ext = prop(o.value, "externalId");
    if (ext !== undefined) g = { ...g, externalId: text(ext) };
    const members = prop(o.value, "members");
    if (members !== undefined) set(o.op === "add" ? [...g.members, ...memberIds(members)] : memberIds(members));
  }
  return g;
}

export interface ScimGroupRow {
  id: string;
  group: ScimGroup;
  /** user id → name, for `display`. */
  names: ReadonlyMap<string, string>;
  created: Date;
  lastModified: Date;
}

export function scimGroupResource(r: ScimGroupRow, base: string, opts: { members?: boolean } = {}) {
  return {
    schemas: [SCIM_SCHEMAS.group],
    id: r.id,
    displayName: r.group.displayName,
    ...(r.group.externalId ? { externalId: r.group.externalId } : {}),
    ...(opts.members === false ? {} : { members: r.group.members.map((id) => ({ value: id, display: r.names.get(id) ?? undefined, $ref: `${base}/scim/v2/Users/${id}` })) }),
    meta: { resourceType: "Group", created: r.created.toISOString(), lastModified: r.lastModified.toISOString(), location: `${base}/scim/v2/Groups/${r.id}` },
  };
}

/** The group names a person's group mappings match: each group's display name and, when set, its external id. */
export function scimGroupNames(groups: readonly Pick<ScimGroup, "displayName" | "externalId">[]): string[] {
  return [...new Set(groups.flatMap((g) => [g.displayName, ...(g.externalId ? [g.externalId] : [])]))];
}

// ── Discovery ────────────────────────────────────────────────────────────────

export function scimServiceProviderConfig(base: string) {
  return {
    schemas: [SCIM_SCHEMAS.serviceProviderConfig],
    documentationUri: "https://github.com/maxbenschop/gustwork/blob/main/docs/sign-in.md#scim-provisioning",
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: SCIM_MAX_RESULTS },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [{ type: "oauthbearertoken", name: "Bearer token", description: "A SCIM token from Admin, Security in Gustwork.", primary: true }],
    meta: { resourceType: "ServiceProviderConfig", location: `${base}/scim/v2/ServiceProviderConfig` },
  };
}

export function scimResourceTypes(base: string) {
  return [
    { schemas: [SCIM_SCHEMAS.resourceType], id: "User", name: "User", endpoint: "/Users", schema: SCIM_SCHEMAS.user, meta: { resourceType: "ResourceType", location: `${base}/scim/v2/ResourceTypes/User` } },
    { schemas: [SCIM_SCHEMAS.resourceType], id: "Group", name: "Group", endpoint: "/Groups", schema: SCIM_SCHEMAS.group, meta: { resourceType: "ResourceType", location: `${base}/scim/v2/ResourceTypes/Group` } },
  ];
}

const attr = (name: string, type: string, extra: Record<string, unknown> = {}) => ({ name, type, multiValued: false, required: false, caseExact: false, mutability: "readWrite", returned: "default", uniqueness: "none", ...extra });

export function scimSchemas() {
  return [
    {
      schemas: [SCIM_SCHEMAS.schema],
      id: SCIM_SCHEMAS.user,
      name: "User",
      attributes: [
        attr("userName", "string", { required: true, uniqueness: "server" }),
        attr("externalId", "string"),
        attr("active", "boolean"),
        attr("displayName", "string"),
        attr("name", "complex", { subAttributes: [attr("givenName", "string"), attr("familyName", "string"), attr("formatted", "string")] }),
        attr("emails", "complex", { multiValued: true, subAttributes: [attr("value", "string"), attr("type", "string"), attr("primary", "boolean")] }),
      ],
    },
    {
      schemas: [SCIM_SCHEMAS.schema],
      id: SCIM_SCHEMAS.group,
      name: "Group",
      attributes: [attr("displayName", "string", { required: true }), attr("externalId", "string"), attr("members", "complex", { multiValued: true, subAttributes: [attr("value", "string"), attr("display", "string")] })],
    },
  ];
}
