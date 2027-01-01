import { AUDIT_STREAM_KINDS, CODE_HOST_KINDS, DEPLOY_STATUSES, DOC_SOURCE_KINDS, DOCS_ERROR_KINDS, GUEST_LEVELS, HOLD_KINDS, PROVIDER_KINDS, SMTP_SECURITY, type AddressTarget, type AuditStreamConfig, type CodeSearchConfig, type DeployStatus, type DocSourceConfig, type DocSourceConfigs, type DocSourceKind, type IssueRef, type IssueStarters, type OrgPolicy, type Price, type ProviderSettings, type RedactionSettings, type RestackMode, type RetentionSettings, type ScopeRetention, type SandboxCapabilities, type TeamAccessConfig, type TeamDefaults, type TestMap } from "@gustwork/core";
import { sql } from "drizzle-orm";
import { type AnyPgColumn, bigint, bigserial, boolean, date, doublePrecision, index, integer, numeric, pgPolicy, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { jsonb } from "./json";

const id = () => uuid("id").primaryKey().default(sql`gen_random_uuid()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

/*
 * Tenancy (docs/hosted.md section 1, HALL-48). Every table but organizations and the few in
 * INSTALL_TABLES (./tenancy.ts) belongs to one organization and says so in organization_id.
 * Row-level security limits every query to the organization the connection is scoped to
 * (`gustwork.organization_id`, set by orgDb), so one missed `where` returns nothing rather
 * than another organization's rows. The SQL functions named here are created by migration
 * 0007_tenant_scoping.
 */

/** The organization the connection is scoped to, or null. */
export const CURRENT_ORGANIZATION = sql`gustwork_current_organization()`;

/**
 * The tenant column. An insert that leaves it out gets the scoped organization (or, on an
 * install with exactly one organization, that one); with neither the insert fails.
 */
const tenantId = () =>
  uuid("organization_id")
    .notNull()
    .default(sql`gustwork_insert_organization()`)
    .references((): AnyPgColumn => organizations.id, { onDelete: "cascade" });

/** Rows are visible to, and may only be written for, the organization the connection is scoped to. */
const tenantRls = () => pgPolicy("tenant_isolation", { for: "all", using: sql`organization_id = gustwork_current_organization()`, withCheck: sql`organization_id = gustwork_current_organization()` });

/**
 * One row per organization (the tenant). A scoped connection sees only its own row, whatever
 * the query's `where` says. Organizations are created through `gustwork_create_organization()`.
 */
export const organizations = pgTable("organizations", {
  id: id(),
  name: text("name").notNull(),
  /** Hosted: the organization's subdomain (`acme` in acme.<hosted domain>). Null on a self-hosted install. */
  slug: text("slug").unique(),
  /**
   * Hosted: the slug with look-alike characters folded (`slugSkeleton` in @gustwork/auth), so `acrne`
   * can't be signed up next to `acme`. Unique, like the slug.
   */
  slugSkeleton: text("slug_skeleton").unique(),
  /** Hosted: where the organization's data lives, fixed at sign-up (GUSTWORK_REGION). Null on a self-hosted install. */
  region: text("region"),
  /**
   * Hosted: the version of the terms of service and privacy policy the owner accepted at sign-up
   * (GUSTWORK_TERMS_VERSION, HALL-55), and when. Null on a self-hosted install, or when no terms
   * were configured at the time.
   */
  termsVersion: text("terms_version"),
  termsAcceptedAt: timestamp("terms_accepted_at", { withTimezone: true }),
  /**
   * The shared invite link (Settings > People > Invite people). Off by default. Anyone whose email is in
   * one of `inviteDomains` joins as a Member; anyone else becomes a join request. Resetting the link
   * replaces the token, so old copies stop working.
   */
  inviteLinkEnabled: boolean("invite_link_enabled").notNull().default(false),
  inviteLinkToken: text("invite_link_token"),
  inviteDomains: text("invite_domains").array().notNull().default(sql`'{}'::text[]`),
  /** Where people reach Gustwork, e.g. https://gustwork.acme.internal. Sign-in links and the OIDC redirect URI use it. */
  baseUrl: text("base_url"),
  /** Sign out after this many days without activity (at most MAX_SESSION_DAYS in @gustwork/auth). */
  sessionDays: integer("session_days").notNull().default(14),
  /**
   * Sign in again this many days after signing in, however active (at most MAX_SESSION_DAYS in
   * @gustwork/auth). Re-authentication: a shorter value makes people prove who they are more often.
   */
  sessionMaxDays: integer("session_max_days").notNull().default(30),
  /**
   * When someone is deprovisioned (SCIM deactivate or delete, docs/sign-in.md): "keep" lets their
   * queued and running runs finish, "cancel" cancels them. Removal by hand asks each time.
   */
  deprovisionRuns: text("deprovision_runs", { enum: ["keep", "cancel"] }).notNull().default("keep"),
  /**
   * The setup question "Should plans need a teammate's approval before an agent starts?" (gustwork#193):
   * 1 for yes, 0 for no, null before anyone answered. Workspaces whose `required_approvals` is null
   * (Automatic) follow it; null keeps the older automatic rule (none alone, 1 once a second person joins).
   */
  planApprovals: integer("plan_approvals"),
  /**
   * The most one run may spend on models, in whole US dollars (Admin → Usage, gustwork#197). Null: no
   * dollar cap of the organization's own. The install's GUSTWORK_RUN_BUDGET_USD is the ceiling, and its
   * token cap applies as well (`runCaps` in @gustwork/core).
   */
  runBudgetUsd: integer("run_budget_usd"),
  /** Which backend serves agents' `code_search` tools (Admin → Code search). Null: Gustwork's own index. */
  codeSearch: jsonb("code_search").$type<CodeSearchConfig>(),
  /**
   * The install's default code host, recorded once one is configured (gustwork#212, `defaultHostToRecord`
   * in @gustwork/core): it stays the default while it is configured, so adding another host in .env or
   * in setup never moves the workspaces that name no host. Null: not recorded yet.
   */
  defaultCodeHost: text("default_code_host", { enum: CODE_HOST_KINDS }),
  /** Null until first-run setup finishes; until then every page goes to /setup. */
  setupCompletedAt: timestamp("setup_completed_at", { withTimezone: true }),
  /** Set when the owner hides the setup checklist from Home; it stays reachable from Admin → Setup. */
  setupHiddenAt: timestamp("setup_hidden_at", { withTimezone: true }),
  /** When someone confirmed GUSTWORK_SECRET_KEY is stored outside this install (the setup checklist). */
  secretKeySavedAt: timestamp("secret_key_saved_at", { withTimezone: true }),
  /**
   * Hosted: set by an operator (the operator console, HALL-54). A suspended organization's people
   * can't open it and it starts no runs, until an operator resumes it. Null: not suspended.
   */
  suspendedAt: timestamp("suspended_at", { withTimezone: true }),
  suspendedReason: text("suspended_reason"),
  /**
   * CLI tokens made before tokens expired (`api_tokens.expires_at` null) stop working at this
   * time (Admin → Security, Sessions). Null: they keep working.
   */
  legacyTokensUntil: timestamp("legacy_tokens_until", { withTimezone: true }),
  /**
   * Hosted: when an owner asked to delete the organization (Admin → Organization). From then on
   * nobody can open it and it starts no runs; the worker deletes it, and everything that belongs
   * to it, at `purge_after` (DELETION_GRACE_DAYS later, so support can still undo a mistake).
   */
  deletionRequestedAt: timestamp("deletion_requested_at", { withTimezone: true }),
  deletionRequestedBy: text("deletion_requested_by"),
  purgeAfter: timestamp("purge_after", { withTimezone: true }),
  /** How long each kind of data is kept (Admin → Data, docs/data.md). Kinds left out use their default. */
  retention: jsonb("retention").$type<RetentionSettings>().notNull().default({}),
  /**
   * Whether business units and workspaces may keep data longer than `retention` (gustwork#223,
   * `scopedRetentionDays` in @gustwork/core). Off: they may only set shorter periods.
   */
  retentionScopesLonger: boolean("retention_scopes_longer").notNull().default(false),
  /** Keep model call request and response bodies (redacted). Off: metadata only, the default. */
  storeModelCallBodies: boolean("store_model_call_bodies").notNull().default(false),
  /** Card numbers and the organization's own patterns to redact from stored transcripts and gateway logs; credentials always are. */
  redaction: jsonb("redaction").$type<RedactionSettings>().notNull().default({}),
  /** Rules business units can't override: allowed models, the egress ceiling, required reviewers (Admin → Policies, docs/business-units.md). */
  policy: jsonb("policy").$type<OrgPolicy>().notNull().default({}),
  /**
   * How agent branches are named (branch-pattern.ts in @gustwork/core), e.g. "bot/{issue}-{slug}".
   * Null: "gustwork/{slug}-{random}". A workspace may set its own.
   */
  branchPattern: text("branch_pattern"),
  /**
   * Days after a failed or cancelled run ends before the worker closes its untouched draft pull
   * requests and deletes its branches (branch-cleanup.ts in @gustwork/core, gustwork#199). 0: never.
   * Null: the install's GUSTWORK_BRANCH_CLEANUP_DAYS, 14 by default.
   */
  branchCleanupDays: integer("branch_cleanup_days"),
  /**
   * The default for who may start work from a GitHub issue (gustwork#225, issue-starters.ts in
   * @gustwork/core): "host", anyone GitHub trusts, or "linked", only people with a linked Gustwork
   * account. A workspace may set its own. Null: "host".
   */
  issueStarters: text("issue_starters").$type<IssueStarters>(),
  createdAt: createdAt(),
}, () => [pgPolicy("own_organization", { for: "all", using: sql`id = gustwork_current_organization()`, withCheck: sql`id = gustwork_current_organization()` })]);

/**
 * People in the organization. `role` is one of "owner" | "admin" | "member" | "viewer",
 * or the id of a custom role. One role per person; roles never stack (docs/permissions.md).
 */
export const users = pgTable(
  "users",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    email: text("email").notNull(),
    role: text("role").notNull().default("member"),
    /** Removed people keep their row, so their name stays on what they did and they can be restored. */
    status: text("status", { enum: ["active", "removed"] }).notNull().default("active"),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    removedBy: uuid("removed_by"),
    lastActiveAt: timestamp("last_active_at", { withTimezone: true }),
    /** Matches "@login" owners in CODEOWNERS when routing agent PRs for review. */
    githubLogin: text("github_login"),
    /**
     * The GitHub account the person linked from Your account, proved with the GitHub App's user
     * authorization (docs/sign-in.md, "Sign in with GitHub"). GitHub's numeric id, never the login:
     * a login can be renamed and then taken by someone else. Null: not linked.
     */
    githubUserId: bigint("github_user_id", { mode: "number" }),
    /** While in the future, the person gets no new agent PRs to review and their open ones are re-routed. */
    awayUntil: timestamp("away_until", { withTimezone: true }),
    /** The identity provider that set `role` through a group mapping; null when it was set by hand. */
    roleManagedBy: uuid("role_managed_by").references(() => identityProviders.id, { onDelete: "set null" }),
    /** The provider this person last signed in with, and the groups it reported then (docs/sign-in.md). */
    identityProviderId: uuid("identity_provider_id").references(() => identityProviders.id, { onDelete: "set null" }),
    idpGroups: text("idp_groups").array(),
    lastSignInAt: timestamp("last_sign_in_at", { withTimezone: true }),
    /**
     * SCIM provisioning (docs/sign-in.md): the identity provider whose SCIM token created or claimed
     * this account, and the provider's own id for the person (`externalId`). Null for people managed by hand.
     */
    scimProviderId: uuid("scim_provider_id").references((): AnyPgColumn => identityProviders.id, { onDelete: "set null" }),
    scimExternalId: text("scim_external_id"),
    /** What the provider sent that Gustwork has no column for, returned as it was sent (SCIM clients compare). */
    scimProfile: jsonb("scim_profile").$type<{ userName: string; givenName: string | null; familyName: string | null }>(),
    /**
     * Set when the person's personal data was erased on request (docs/data.md): name and email are
     * a pseudonym from then on, here and in the audit log, and the row only keeps their history together.
     */
    erasedAt: timestamp("erased_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("users_org_email").on(t.organizationId, t.email), uniqueIndex("users_org_github_user").on(t.organizationId, t.githubUserId), tenantRls()],
);

/** Custom roles: a fixed list of permissions, built from a base role. Built-in roles live in code. */
export const roles = pgTable(
  "roles",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    basedOn: text("based_on", { enum: ["owner", "admin", "member", "viewer"] }).notNull().default("member"),
    permissions: jsonb("permissions").$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("roles_org_name").on(t.organizationId, t.name), tenantRls()],
);

/**
 * A business unit: a set of teams with its own admins (docs/business-units.md). Its admins manage
 * the unit's teams, workspaces, budgets and its own models, environments and tools, and nothing
 * outside it.
 */
export const businessUnits = pgTable(
  "business_units",
  {
    id: id(),
    organizationId: tenantId(),
    name: text("name").notNull(),
    /** What finance charges the unit's spend to. A team's own cost centre wins over this one. */
    costCentre: text("cost_centre"),
    /**
     * Which of the organization's model providers, environments and tool servers the unit's teams
     * may use, by id: the most a team's own access list can allow. A missing or null kind means all of them.
     */
    access: jsonb("access").$type<TeamAccessConfig>().notNull().default({}),
    /** The unit's own retention periods (gustwork#223, `ScopeRetention`). Null or a kind left out: the organization's. */
    retention: jsonb("retention").$type<ScopeRetention>(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("business_units_org_name").on(t.organizationId, t.name), tenantRls()],
);

/** Who administers a business unit. A flag on a person for one unit, like team lead: their role stays what it was. */
export const businessUnitAdmins = pgTable(
  "business_unit_admins",
  {
    organizationId: tenantId(),
    unitId: uuid("unit_id").notNull().references(() => businessUnits.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    /** The identity provider whose group mapping set this flag, or null when it was set by hand (gustwork#219). */
    managedBy: uuid("managed_by").references(() => identityProviders.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.unitId, t.userId] }), tenantRls()],
);

export const teams = pgTable(
  "teams",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The business unit the team is part of; null for a team of the organization itself. */
    unitId: uuid("unit_id").references(() => businessUnits.id, { onDelete: "set null" }),
    /** What finance charges the team's spend to. Null: the unit's cost centre, if it has one. */
    costCentre: text("cost_centre"),
    /**
     * Which model providers, environments and tool servers the team's workspaces may use, by id.
     * A missing or null kind means everything in the org (@gustwork/core access.ts, docs/access-and-budgets.md).
     */
    access: jsonb("access").$type<TeamAccessConfig>().notNull().default({}),
    /**
     * At most this many of the team's runs execute at once; the rest wait in the queue while other
     * teams' runs start (fair queueing, docs/scaling.md). Null: no limit of its own.
     */
    concurrentRuns: integer("concurrent_runs"),
    /**
     * At most this many agent pull requests (a stack counts once) wait for review across the team's
     * workspaces; new hand-offs over it wait (gustwork#214, review-cap.ts). Null: no cap of its own.
     */
    reviewCap: integer("review_cap"),
    /**
     * What the team's workspaces start from (gustwork#220, team-defaults.ts in @gustwork/core): model,
     * environment, hand-off blueprint and reviewers, each within `access` when saved. Missing: the organization's.
     */
    defaults: jsonb("defaults").$type<TeamDefaults>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("teams_org_name").on(t.organizationId, t.name), tenantRls()],
);

/** Team membership. Leads can cancel their team's runs (and, later, invite to and budget for their team). */
export const teamMembers = pgTable(
  "team_members",
  {
    organizationId: tenantId(),
    teamId: uuid("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    lead: boolean("lead").notNull().default(false),
    /** Set when a group mapping put the person here: "Managed by Okta". Null when added by hand. */
    managedBy: uuid("managed_by").references(() => identityProviders.id, { onDelete: "set null" }),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] }), tenantRls()],
);

/**
 * Email invitations. Only a hash of the token is stored; "Resend" issues a new link and a new
 * expiry, which is also how an admin gets a link to copy when email isn't set up.
 */
export const invitations = pgTable("invitations", {
  id: id(),
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role").notNull().default("member"),
  teamIds: uuid("team_ids").array().notNull().default(sql`'{}'::uuid[]`),
  tokenHash: text("token_hash").notNull().unique(),
  invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  acceptedBy: uuid("accepted_by").references(() => users.id, { onDelete: "set null" }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: createdAt(),
}, () => [tenantRls()]);

/** Someone outside the invite link's domains asking to join. Admins, or leads of the requested team, decide. */
export const joinRequests = pgTable("join_requests", {
  id: id(),
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  email: text("email").notNull(),
  teamId: uuid("team_id").references(() => teams.id, { onDelete: "set null" }),
  status: text("status", { enum: ["pending", "approved", "declined"] }).notNull().default("pending"),
  decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  createdAt: createdAt(),
}, () => [tenantRls()]);

/**
 * Ownership rules (gustwork#218, docs/config-as-code.md): repositories matching `pattern` belong to
 * the team. Each App sync gives a new matching repository a workspace on that team, marked
 * `workspaces.managed_by_rule`. Managed only through configuration as code and the admin API.
 */
export const ownershipRules = pgTable(
  "ownership_rules",
  {
    id: id(),
    organizationId: tenantId(),
    name: text("name").notNull(),
    /** Lower case, as `parseRepoPattern` (@gustwork/core repos.ts) returns it. */
    pattern: text("pattern").notNull(),
    /** Deleting a team a rule uses is refused (config.ts); the cascade only removes rules nobody needs. */
    teamId: uuid("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("ownership_rules_org_name").on(t.organizationId, t.name), tenantRls()],
);

/**
 * A workspace groups sessions, plans and runs around one repository. It belongs to a team: only that
 * team's members (and people who can manage workspaces) see it. No team means admins only.
 */
export const workspaces = pgTable("workspaces", {
  id: id(),
  organizationId: tenantId(),
  name: text("name").notNull(),
  repo: text("repo").notNull(), // "owner/name"
  /**
   * The code host the repository is on, when the install connects more than one (gustwork#212).
   * Null: the install's default host (`chooseCodeHost`), which is every workspace made before.
   * Each kind has one connection per organization, so the kind names the connection.
   */
  codeHost: text("code_host", { enum: CODE_HOST_KINDS }),
  baseBranch: text("base_branch").notNull().default("main"),
  /**
   * The directories of the repository this workspace covers (gustwork#206), from its root:
   * `services/payments`. Runs check out only these, the root's files and `.gustwork/`.
   * Empty: the whole repository.
   */
  paths: text("paths").array().notNull().default(sql`'{}'::text[]`),
  /**
   * Clone without file contents (`git clone --filter=blob:none`), fetching each file when it is
   * first read. Off for a code host whose git server refuses partial clones.
   */
  partialClone: boolean("partial_clone").notNull().default(true),
  /**
   * Repositories this workspace's runs may also fetch, read-only, for submodules (gustwork#208),
   * named as the code host names them: `acme/shared-lib`. A submodule anywhere else stays empty.
   */
  submoduleRepos: text("submodule_repos").array().notNull().default(sql`'{}'::text[]`),
  /**
   * Workspaces whose repositories a plan written here may also change (gustwork#213, change.ts in
   * @gustwork/core): a step of its PR stack names one, and is implemented by a run in that
   * workspace. Ids of workspaces that are gone are ignored.
   */
  linkedWorkspaces: uuid("linked_workspaces").array().notNull().default(sql`'{}'::uuid[]`),
  /**
   * A fork of `repo` this workspace's runs push their branches to (gustwork#213): `gustwork-bot/api`.
   * Pull requests are opened in `repo` from it, so Gustwork needs no write access to `repo`.
   * Null: branches are pushed to `repo` itself.
   */
  pushFork: text("push_fork"),
  teamId: uuid("team_id").references(() => teams.id, { onDelete: "set null" }),
  /**
   * The ownership rule that created this workspace and decides its team (gustwork#218): "Managed by
   * rule". It can't be moved or deleted by hand. Null: made by hand or by configuration, or its rule is gone.
   */
  managedByRule: uuid("managed_by_rule").references(() => ownershipRules.id, { onDelete: "set null" }),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  /**
   * Plan approvals before hand-off (docs/decisions.md #3). 0 to 3, or null for automatic: the
   * organization's setup answer (`organizations.plan_approvals`), or before that none while the
   * organization has one member and 1 once a second person joins.
   */
  requiredApprovals: integer("required_approvals"),
  /** Whether the person who triggered a plan version may approve it. */
  authorCanApprove: boolean("author_can_approve").notNull().default(false),
  /** Whether people with "Hand off without approval" may skip the rule, with a reason. */
  allowApprovalOverride: boolean("allow_approval_override").notNull().default(true),
  /** When the approval rule last changed, so reviews already under way can say "Rule changed to 2 approvals". */
  approvalsUpdatedAt: timestamp("approvals_updated_at", { withTimezone: true }),
  /** When the worker last read the repo's .gustwork/blueprints/, and why that failed if it did. */
  blueprintsSyncedAt: timestamp("blueprints_synced_at", { withTimezone: true }),
  blueprintsSyncError: text("blueprints_sync_error"),
  /**
   * AI review settings for this repository (ReviewConfig in @gustwork/core): which reviewer
   * presets run, and whether a blocking finding may request changes.
   */
  review: jsonb("review").$type<{ reviewers?: string[]; requestChanges?: boolean; minSeverity?: "blocking" | "should_fix" | "nit"; maxComments?: number }>().notNull().default({}),
  /**
   * Automatic reviews of new pull requests, started by GitHub webhooks:
   * every pull request, only the ones agents opened, or none.
   */
  autoReview: text("auto_review", { enum: ["all", "agent", "none"] }).notNull().default("agent"),
  /** Also review drafts (otherwise a draft is reviewed once it is marked ready). */
  autoReviewDrafts: boolean("auto_review_drafts").notNull().default(false),
  /** Also review pull requests opened by bots such as Dependabot. */
  autoReviewBots: boolean("auto_review_bots").notNull().default(false),
  /** "<providerId>::<model>" for automatic reviews. Null: the first enabled model. */
  autoReviewModel: text("auto_review_model"),
  /**
   * Whether runs wait for CI after pushing (gustwork#196, CiSettings in @gustwork/core). Off: local
   * checks still run before each push, and pull requests are marked not checked by CI.
   */
  ciWait: boolean("ci_wait").notNull().default(true),
  /** At most this many CI fix pushes per run, across a stack. Null: no cap beyond each blueprint step's rounds. */
  ciMaxFixes: integer("ci_max_fixes"),
  /**
   * Check name patterns the CI loop never waits for or fixes (gustwork#210, `parseIgnoredChecks` in
   * @gustwork/core): the fallback for hosts that can't say which checks a branch requires.
   */
  ciIgnoreChecks: text("ci_ignore_checks").array().notNull().default(sql`'{}'::text[]`),
  /**
   * Runs mark a draft pull request ready for review themselves once CI passed and Gustwork's own
   * review has no blocking findings (gustwork#204). Off: a person marks each one ready.
   */
  readyWhenGreen: boolean("ready_when_green").notNull().default(false),
  /**
   * The agent gets one attempt at the blocking findings of Gustwork's review of a pull request its run
   * opened (gustwork#16). Off: they are left for a person.
   */
  fixFindings: boolean("fix_findings").notNull().default(false),
  /**
   * "Open agent pull requests awaiting review" (gustwork#214, review-cap.ts): at most this many agent
   * pull requests (a stack counts once) open and not approved, with hand-offs still opening theirs.
   * A hand-off over it waits until one merges, closes or is approved. Null: off.
   */
  reviewCap: integer("review_cap"),
  /**
   * How a restack moves the open pull requests above a merged one (gustwork#205, RestackMode in
   * @gustwork/core): `rebase` and force-push, or `merge` the new base in where force-pushes are forbidden.
   */
  restackMode: text("restack_mode").$type<RestackMode>().notNull().default("rebase"),
  /** Who may start work from this workspace's GitHub issues (gustwork#225, IssueStarters in @gustwork/core). Null: the organization's default. */
  issueStarters: text("issue_starters").$type<IssueStarters>(),
  /** This workspace's agent branch pattern; `{prefix}` is the organization's prefix. Null: the organization's pattern. */
  branchPattern: text("branch_pattern"),
  /**
   * Hosted: set when the GitHub App installation on the repository's owner was uninstalled or
   * released; no new runs until that account's installation is claimed again.
   */
  githubPausedAt: timestamp("github_paused_at", { withTimezone: true }),
  /**
   * Who agent commits come from (HALL-99, docs/commit-identity.md). Null name and email: the code
   * host's bot identity (`<app-slug>[bot]` on GitHub), else `gustwork[bot]`.
   */
  commitAuthorName: text("commit_author_name"),
  commitAuthorEmail: text("commit_author_email"),
  /** Add `Co-authored-by` for the person who handed the work off. */
  commitCoAuthor: boolean("commit_co_author").notNull().default(true),
  /** Add `Signed-off-by` for the commit author (Developer Certificate of Origin). */
  commitSignOff: boolean("commit_sign_off").notNull().default(false),
  /** Ed25519 private key (PKCS#8 PEM) the worker signs commits with, sealed (SECRET_COLUMNS). Never sent to a sandbox. */
  commitSigningKeyEnc: text("commit_signing_key_enc"),
  /** Its OpenSSH public key, to add to the bot account on the code host. */
  commitSigningPublicKey: text("commit_signing_public_key"),
  /**
   * The repository's CODEOWNERS as the last blueprint sync read it (gustwork#221), to suggest guest
   * teams and their paths. Null: none found, or not read yet.
   */
  codeowners: text("codeowners"),
  /** The workspace's own retention periods (gustwork#223, `ScopeRetention`). Null or a kind left out: its unit's or the organization's. */
  retention: jsonb("retention").$type<ScopeRetention>(),
  createdAt: createdAt(),
}, () => [tenantRls()]);

/**
 * Guest teams of a workspace (gustwork#221, guests.ts in @gustwork/core). Their members see the
 * workspace; at the `hand_off` level they may also start work in it, which is billed to and checked
 * against the guest team (`runs.team_id`). `paths` limits what their runs may push.
 */
export const workspaceGuests = pgTable(
  "workspace_guests",
  {
    organizationId: tenantId(),
    workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
    level: text("level", { enum: GUEST_LEVELS }).notNull().default("view"),
    /** Path scopes (`services/payments/**`, `parsePathScope`). Empty: the whole repository. */
    paths: text("paths").array().notNull().default(sql`'{}'::text[]`),
    addedBy: uuid("added_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.teamId] }), index("workspace_guests_team").on(t.teamId), tenantRls()],
);

/**
 * Blueprints a team keeps in the workspace's repository (`.gustwork/blueprints/*.yaml`),
 * as of the last sync from the base branch. Only the worker reads GitHub, so the
 * web app shows and runs these rows. Invalid files are kept, with their problems.
 */
export const workspaceBlueprints = pgTable(
  "workspace_blueprints",
  {
    id: id(),
    organizationId: tenantId(),
    workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    /** Path from the repository root. */
    path: text("path").notNull(),
    /** The blueprint's `name`, when the file got that far. */
    name: text("name"),
    source: text("source").notNull(),
    /** Empty when valid. Line and column are 1-based. */
    problems: jsonb("problems").$type<{ line: number; column: number; message: string }[]>().notNull().default([]),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("workspace_blueprints_ws_path").on(t.workspaceId, t.path), tenantRls()],
);

/**
 * Each organization's data keys (HALL-53, docs/hosted.md section 5). Secrets the organization
 * stores are encrypted with its newest key, and each ciphertext names the version it used
 * (keys.ts). The key itself is stored wrapped by the master key: a key management service, or
 * GUSTWORK_SECRET_KEY on a self-hosted install. Deleting the organization destroys its keys.
 */
export const organizationKeys = pgTable(
  "organization_keys",
  {
    id: id(),
    organizationId: tenantId(),
    version: integer("version").notNull(),
    /** The data key, encrypted by the master key. Never the key itself. */
    wrappedKey: text("wrapped_key").notNull(),
    /** Which master key wrapped it ("local:<fingerprint>", "vault-transit"), so a master key can be rotated. */
    masterKey: text("master_key").notNull(),
    createdAt: createdAt(),
    /** Set once a newer version has re-encrypted everything; kept so stragglers still decrypt. */
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("organization_keys_org_version").on(t.organizationId, t.version), tenantRls()],
);

/**
 * Model providers the org owner registers: hosted APIs (Anthropic, OpenAI), cloud platforms
 * (Bedrock, Vertex AI, Azure OpenAI) or self-hosted servers (vLLM, Ollama). Teams can be limited to some of them.
 * Monthly provider budgets live in `budgets` (scope "provider") since #16.
 */
export const providers = pgTable("providers", {
  id: id(),
  organizationId: tenantId(),
  /** The business unit that owns it: only that unit's teams may use it, and its admins manage it. Null: the organization's. */
  unitId: uuid("unit_id").references(() => businessUnits.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  /** The API agents speak to the gateway for this provider's models. */
  protocol: text("protocol", { enum: ["anthropic", "openai"] }).notNull(),
  /**
   * What the provider is (gustwork#98): "api", an endpoint with a base URL and a key, or a cloud
   * platform the gateway reaches with the cloud's own request format and credentials.
   */
  kind: text("kind", { enum: PROVIDER_KINDS }).notNull().default("api"),
  /** A cloud provider's region, project, API version and where its credentials come from. No secrets. */
  settings: jsonb("settings").$type<ProviderSettings>().notNull().default({}),
  baseUrl: text("base_url").notNull(),
  /**
   * AES-256-GCM, see crypto.ts. The API key; for a cloud provider with stored credentials its
   * secret access key, service account key or API key. Null for keyless local servers and for
   * cloud providers that use the worker's own identity.
   */
  apiKeyEnc: text("api_key_enc"),
  models: jsonb("models").$type<string[]>().notNull().default([]),
  enabled: boolean("enabled").notNull().default(true),
  /**
   * Models the gateway tries, in order, when this provider fails (unreachable, 5xx, 429, overloaded).
   * Only ones speaking the same API are used: the agent's client can't switch protocols mid-run.
   */
  fallbacks: jsonb("fallbacks").$type<{ providerId: string; model: string }[]>().notNull().default([]),
  /** USD per million tokens, by model, for cost estimates. Models without one use @gustwork/gateway's built-in list. */
  prices: jsonb("prices").$type<Record<string, Price>>().notNull().default({}),
  createdAt: createdAt(),
}, () => [tenantRls()]);

/**
 * MCP tool servers. Blueprint steps get a curated subset, never all of them: the
 * worker's tool gateway serves a step only the servers and tools it lists.
 */
export const mcpServers = pgTable("mcp_servers", {
  id: id(),
  organizationId: tenantId(),
  /** The business unit that owns it: only that unit's teams may use it, and its admins manage it. Null: the organization's. */
  unitId: uuid("unit_id").references(() => businessUnits.id, { onDelete: "set null" }),
  /** Referenced by blueprints' `tools:`. a-z, 0-9, - and _. */
  name: text("name").notNull(),
  url: text("url").notNull(),
  /** `Authorization` header the gateway adds upstream (AES-256-GCM). Never reaches a sandbox. */
  authorizationEnc: text("authorization_enc"),
  description: text("description").notNull().default(""),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("mcp_servers_org_name").on(t.organizationId, t.name), tenantRls()]);

export { DOC_SOURCE_KINDS };
export type { DocSourceConfig, DocSourceConfigs, DocSourceKind };

/**
 * Knowledge sources a workspace's research and plan agents read (#31): design docs,
 * runbooks and decisions that live outside the repository. Deleting a source deletes its index.
 */
export const docSources = pgTable("doc_sources", {
  id: id(),
  organizationId: tenantId(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: DOC_SOURCE_KINDS }).notNull(),
  name: text("name").notNull(),
  /** Narrow by `kind` with `docSourceConfig` (@gustwork/core). */
  config: jsonb("config").$type<DocSourceConfig>().notNull(),
  /** Notion, Confluence and Drive: the OAuth tokens as encrypted `DocsCredentials` JSON (AES-256-GCM). Null for GitHub, which uses the App. */
  credentialsEnc: text("credentials_enc"),
  /** What was indexed and with whose access, as the connector describes it. Shown next to the source. */
  scope: text("scope").notNull().default(""),
  connectedBy: uuid("connected_by").references(() => users.id, { onDelete: "set null" }),
  status: text("status", { enum: ["syncing", "ready", "failed"] }).notNull().default("syncing"),
  error: text("error"),
  /** Why the last sync failed, so the Docs tab can say how to fix it. */
  errorKind: text("error_kind", { enum: DOCS_ERROR_KINDS }),
  pageCount: integer("page_count").notNull().default(0),
  lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
  createdAt: createdAt(),
}, () => [tenantRls()]);

/** The text both the search index and search queries use; they must match for the index to be used. */
export const docSearchText = sql`to_tsvector('english', coalesce(title, '') || ' ' || coalesce(content, ''))`;

/**
 * The search index: one row per page of a source. Syncs are incremental: a page is
 * re-read only when its `version` changed, and removed once its source stops listing it.
 */
export const docPages = pgTable(
  "doc_pages",
  {
    id: id(),
    organizationId: tenantId(),
    sourceId: uuid("source_id").notNull().references(() => docSources.id, { onDelete: "cascade" }),
    uri: text("uri").notNull(),
    title: text("title").notNull(),
    url: text("url").notNull(),
    content: text("content").notNull(),
    /** The connector's version of the page when it was read (DocStub.version). */
    version: text("version").notNull().default(""),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("doc_pages_source_uri").on(t.sourceId, t.uri), index("doc_pages_search").using("gin", docSearchText), tenantRls()],
);

/** Sandbox environments agents can run in: a container image with the toolchains a repo needs. */
export const CODE_REPO_STATUSES = ["queued", "indexing", "ready", "failed"] as const;

/**
 * Repositories in the code search index (#71): every repository the GitHub App
 * can read, found by the indexer. A repository the App loses access to is
 * deleted with its files. An excluded one keeps its row (so it stays
 * excluded) but has no files, so it is never searched.
 */
export const codeRepos = pgTable("code_repos", {
  id: id(),
  organizationId: tenantId(),
  /** "owner/name", as GitHub spells it. */
  repo: text("repo").notNull(),
  /**
   * The code host the repository was found on (gustwork#212). Null is the install's default host,
   * which is every repository on a single-host install. A path is indexed once: the same path on
   * two hosts keeps the host that found it first.
   */
  codeHost: text("code_host", { enum: CODE_HOST_KINDS }),
  defaultBranch: text("default_branch").notNull().default("main"),
  status: text("status", { enum: CODE_REPO_STATUSES }).notNull().default("queued"),
  excluded: boolean("excluded").notNull().default(false),
  /** The commit the index holds. */
  commitSha: text("commit_sha"),
  indexedAt: timestamp("indexed_at", { withTimezone: true }),
  fileCount: integer("file_count").notNull().default(0),
  bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
  symbolCount: integer("symbol_count").notNull().default(0),
  /** What indexing left out (too big, binary, limits hit), in a sentence. */
  notes: text("notes").notNull().default(""),
  error: text("error"),
  /** When the indexer last saw the GitHub App reach it. */
  seenAt: timestamp("seen_at", { withTimezone: true }).notNull().defaultNow(),
  /**
   * When discovery first saw the repository archived on GitHub. It is no longer re-indexed, and its
   * files are deleted once the "archived_code_index" retention has passed (docs/data.md).
   */
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("code_repos_org_repo").on(t.organizationId, t.repo), tenantRls()]);

/**
 * Which business unit owns a repository (gustwork#186, docs/business-units.md): a full name
 * ("acme/payments-api") or a pattern ("acme/payments-*"). Only the unit's teams may create
 * workspaces and docs sources on it, and only their runs find it in code search. A repository no
 * row matches is the organization's. Kept apart from code_repos, which only lists what code
 * search indexes, so ownership holds with code search off and survives re-discovery.
 */
export const repositoryOwners = pgTable(
  "repository_owners",
  {
    id: id(),
    organizationId: tenantId(),
    /** Lower case. "*" matches any run of characters, "/" included (@gustwork/core repos.ts). */
    pattern: text("pattern").notNull(),
    /** Deleting a unit that still owns repositories is refused (units/actions.ts), so the cascade only ever removes rows nobody needs. */
    unitId: uuid("unit_id").notNull().references(() => businessUnits.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("repository_owners_org_pattern").on(t.organizationId, t.pattern), index("repository_owners_unit").on(t.unitId), tenantRls()],
);

/** One row per indexed file. Replaced in full when its repository is re-indexed. */
export const codeFiles = pgTable(
  "code_files",
  {
    organizationId: tenantId(),
    repoId: uuid("repo_id").notNull().references(() => codeRepos.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    lang: text("lang"),
    size: integer("size").notNull(),
    content: text("content").notNull(),
  },
  (t) => [primaryKey({ columns: [t.repoId, t.path] }), index("code_files_content_trgm").using("gin", t.content.op("gin_trgm_ops")), tenantRls()],
);

/** Definitions found in indexed files, for `find_symbol`. */
export const codeSymbols = pgTable(
  "code_symbols",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    organizationId: tenantId(),
    repoId: uuid("repo_id").notNull().references(() => codeRepos.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    line: integer("line").notNull(),
  },
  (t) => [index("code_symbols_name").on(sql`lower(${t.name})`), index("code_symbols_repo").on(t.repoId), tenantRls()],
);

export const environments = pgTable("environments", {
  id: id(),
  organizationId: tenantId(),
  /** The business unit that owns it: only that unit's teams may use it, and its admins manage it. Null: the organization's. */
  unitId: uuid("unit_id").references(() => businessUnits.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  image: text("image").notNull(),
  description: text("description").notNull().default(""),
  /**
   * Package registries and other hosts this environment's sandboxes may reach, besides the
   * model gateway and the git host. Null means the built-in list (DEFAULT_ALLOWED_HOSTS in @gustwork/egress).
   */
  allowedHosts: text("allowed_hosts").array(),
  /** Idle sandboxes each worker keeps ready per repository, so runs skip the cold start. 0 turns the warm pool off. */
  poolSize: integer("pool_size").notNull().default(2),
  /** How often workers rebuild the repo snapshot (repo cloned, `.gustwork/setup.sh` run) sandboxes start from. 0 turns snapshots off. */
  snapshotIntervalMinutes: integer("snapshot_interval_minutes").notNull().default(30),
  /** What an hour of sandbox time costs, in USD; null falls back to GUSTWORK_SANDBOX_HOURLY_RATE_USD, else no price. */
  hourlyRateUsd: doublePrecision("hourly_rate_usd"),
  isDefault: boolean("is_default").notNull().default(false),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("environments_org_name").on(t.organizationId, t.name), tenantRls()]);

/**
 * Config files an environment writes into every sandbox before the agent starts (`~/.npmrc`,
 * `~/.config/pip/pip.conf`, `~/.m2/settings.xml`...), so package managers use internal mirrors
 * on installs without internet access (docs/air-gapped.md). One row per file: the path stays
 * readable, the content may hold a registry token and is a stored secret (SECRET_COLUMNS).
 */
export const environmentFiles = pgTable(
  "environment_files",
  {
    id: id(),
    organizationId: tenantId(),
    environmentId: uuid("environment_id").notNull().references(() => environments.id, { onDelete: "cascade" }),
    /** `~/…` (the sandbox user's home) or an absolute path; see sandboxFilePathError in @gustwork/core. */
    path: text("path").notNull(),
    contentEnc: text("content_enc").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("environment_files_env_path").on(t.environmentId, t.path), tenantRls()],
);

/**
 * What runs sandboxes on each worker (GUSTWORK_SANDBOX_PROVIDER), reported by the
 * workers themselves so Admin → Environments can show it: the web app has no
 * other way to know. A row whose `seenAt` is old belongs to a worker that stopped.
 */
export const sandboxWorkers = pgTable("sandbox_workers", {
  workerId: text("worker_id").primaryKey(),
  capabilities: jsonb("capabilities").$type<SandboxCapabilities>().notNull(),
  /** Runs this worker takes at once (GUSTWORK_WORKER_CONCURRENCY). */
  concurrency: integer("concurrency").notNull(),
  seenAt: timestamp("seen_at", { withTimezone: true }).notNull().defaultNow(),
});

/** An issue a session was started from (docs/issue-trackers.md). */
export type SessionIssue = IssueRef;

export const sessions = pgTable("sessions", {
  id: id(),
  organizationId: tenantId(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  /** Who started the session; their "My work" lists it. Null for sessions from before sign-in existed. */
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  /** Set when the session was started from an issue tracker; results are posted back to it. */
  issue: jsonb("issue").$type<SessionIssue>(),
  /** "github:owner/name#12", "linear:<issue id>", "jira:<issue id>": at most one session per issue (issueKey in @gustwork/core). */
  issueKey: text("issue_key"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("sessions_org_issue_key").on(t.organizationId, t.issueKey), tenantRls()]);

/** What a queued message asks for once it is its turn (see dispatchQueued in turns.ts). */
export interface QueuedRequest {
  /** "address": review feedback on a pull request is addressed instead of a question answered (`address`). */
  mode: "research" | "plan" | "address";
  providerId: string | null;
  model: string;
  /** With mode "address": the pull request, its head branch and the environment the run uses. Such a message is a turn of its own. */
  address?: AddressTarget;
  /** Sent to the agent instead of the visible text, for "Revise plan" and for an answer to the agent's question. Such a message is a turn of its own. */
  prompt?: string;
  /** The plan a revision writes a new version of. */
  planId?: string;
  /** The review threads a revision addresses; they move to the new version. */
  threadIds?: string[];
  /** The agent's question this message answers: the run that starts is recorded on it as `answeredBy`. */
  answers?: string;
  /** Tool calls approved for this turn, each allowed once (`toolCallKey`). Only on an answer to the agent's question. */
  approvedToolCalls?: string[];
  /** "Make this change" (gustwork#195): the plan is handed off as one pull request on this branch when its run ends. */
  short?: { branch: string; branchPrefix: string; environmentId: string | null; issueSender?: string };
  /** `/gustwork fix` on an issue whose plan needs approval: why it stays a plan, said on the issue when the plan is written. */
  notShort?: string;
}

export interface MessageMeta {
  added?: number;
  removed?: number;
  /** On a question: the run that continued after the answer, and who answered. */
  answeredBy?: string;
  answeredById?: string;
  /** On a queued message: what to run when the agent is free. */
  queued?: QueuedRequest;
  /** A question about the PRs above one closed by hand: which step, and what was chosen. */
  closedStep?: number;
  choice?: "drop" | "keep" | "close";
  /** On a question: the tool calls waiting for approval (see @gustwork/core tools.ts). */
  toolCalls?: { server: string; tool: string; args: string }[];
  /** On a plan card: the base branch its hand-off was asked for from outside (`gustwork handoff --base`), when not the workspace's. The hand-off dialog proposes it. */
  base?: string;
}

export const messages = pgTable("messages", {
  id: id(),
  organizationId: tenantId(),
  sessionId: uuid("session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  /**
   * text: a chat message; plan: a "Created plan" card; question: the agent asking you something;
   * event: a one-line note in the timeline ("Review requested from Ben"), never sent to the agent.
   */
  kind: text("kind", { enum: ["text", "plan", "question", "event"] }).notNull().default("text"),
  content: text("content").notNull(),
  /** Who wrote a user message. Null for the agent and for messages from before sign-in existed. */
  authorId: uuid("author_id").references(() => users.id, { onDelete: "set null" }),
  /**
   * queued: waiting for the agent to finish its current turn; not yet part of the conversation.
   * The agent answers one turn at a time (docs/architecture.md, "One turn at a time").
   */
  status: text("status", { enum: ["sent", "queued"] }).notNull().default("sent"),
  runId: uuid("run_id"),
  planVersionId: uuid("plan_version_id"),
  meta: jsonb("meta").$type<MessageMeta>().notNull().default({}),
  createdAt: createdAt(),
}, (t) => [index("messages_org_created").on(t.organizationId, t.createdAt), tenantRls()]);

/** Plans are first-class documents: versioned, commentable, and handed off to agents. */
export const plans = pgTable("plans", {
  id: id(),
  organizationId: tenantId(),
  sessionId: uuid("session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  status: text("status", { enum: ["draft", "approved", "handed_off"] }).notNull().default("draft"),
  createdAt: createdAt(),
}, () => [tenantRls()]);

export const planVersions = pgTable(
  "plan_versions",
  {
    id: id(),
    organizationId: tenantId(),
    planId: uuid("plan_id").notNull().references(() => plans.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    content: text("content").notNull(),
    /** Who triggered this version (started the run that wrote it). They can't approve it unless the workspace allows it. */
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("plan_versions_plan_version").on(t.planId, t.version), tenantRls()],
);

export const REVIEW_STATES = ["requested", "approved", "changes_requested"] as const;

/**
 * One reviewer's current verdict on one plan version. A new version starts with no
 * reviews; older ones stay as history ("Approved Version 3").
 */
export const planReviews = pgTable(
  "plan_reviews",
  {
    id: id(),
    organizationId: tenantId(),
    planVersionId: uuid("plan_version_id").notNull().references(() => planVersions.id, { onDelete: "cascade" }),
    /** Null once the reviewer leaves; the review stays in history but stops counting. */
    reviewerId: uuid("reviewer_id").references(() => users.id, { onDelete: "set null" }),
    reviewerName: text("reviewer_name").notNull(),
    state: text("state", { enum: REVIEW_STATES }).notNull().default("requested"),
    /** The reviewer's own comment, set when they request changes. A re-request never touches it. */
    body: text("body").notNull().default(""),
    /** The requester's note from the latest "Request review" (HALL-22: kept apart from `body`). */
    requestNote: text("request_note").notNull().default(""),
    requestedBy: uuid("requested_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("plan_reviews_version_reviewer").on(t.planVersionId, t.reviewerId), tenantRls()],
);

/**
 * Comment threads on plans. A thread is a root comment anchored to a quoted passage of one
 * plan version; replies point at it with `parentId`. When a new version is written, open
 * threads move to it (re-anchored to the same passage) or stay behind marked outdated.
 */
export const comments = pgTable(
  "comments",
  {
    id: id(),
    organizationId: tenantId(),
    planVersionId: uuid("plan_version_id").notNull().references(() => planVersions.id, { onDelete: "cascade" }),
    /** Null for a thread's first comment; the thread's root for a reply. */
    parentId: uuid("parent_id").references((): AnyPgColumn => comments.id, { onDelete: "cascade" }),
    /** comment: a note on the passage; strike: the passage should be removed or rewritten. */
    kind: text("kind", { enum: ["comment", "strike"] }).notNull().default("comment"),
    quote: text("quote").notNull(),
    body: text("body").notNull(),
    /** Display name at the time of writing; "Agent" for the planning agent's replies. */
    author: text("author").notNull().default("anonymous"),
    authorId: uuid("author_id").references(() => users.id, { onDelete: "set null" }),
    /** People mentioned with "@Name" in the body. */
    mentions: jsonb("mentions").$type<string[]>().notNull().default([]),
    resolved: boolean("resolved").notNull().default(false),
    resolvedBy: uuid("resolved_by").references(() => users.id, { onDelete: "set null" }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    /**
     * Where the thread stands after the last new version: anchored (same passage),
     * moved (found elsewhere or rewritten) or outdated (gone; the thread stays on its version).
     */
    anchor: text("anchor", { enum: ["anchored", "moved", "outdated"] }).notNull().default("anchored"),
    /** The version the thread was started on, for "View in Version 3". */
    originVersion: integer("origin_version"),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    /** Set when a comment with replies is deleted: it stays as "Comment deleted". */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("comments_version").on(t.planVersionId), index("comments_parent").on(t.parentId), tenantRls()],
);

/**
 * Legal holds (gustwork#223, holds.ts in @gustwork/core): what an owner placed on a workspace, a
 * session or a person, and why. The nightly purge skips what a hold covers, and deletes of it are
 * refused, until the hold is released (the row is deleted; the audit log keeps the history).
 * `target_id` has no foreign key: a hold outlives a rename, and what it holds can't be deleted.
 */
export const legalHolds = pgTable(
  "legal_holds",
  {
    id: id(),
    organizationId: tenantId(),
    kind: text("kind", { enum: HOLD_KINDS }).notNull(),
    targetId: uuid("target_id").notNull(),
    targetName: text("target_name").notNull(),
    reason: text("reason").notNull(),
    placedBy: uuid("placed_by").references(() => users.id, { onDelete: "set null" }),
    placedByName: text("placed_by_name").notNull().default(""),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("legal_holds_org_target").on(t.organizationId, t.kind, t.targetId), tenantRls()],
);

/** taken_over: the agent has stopped and a person has control of the sandbox until they hand back. */
export const RUN_STATUSES = ["queued", "running", "taken_over", "succeeded", "failed", "needs_human", "cancelled"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** One execution of a blueprint. */
/** Same shape as `Checkpoint` in @gustwork/core, which this package does not depend on. */
type RunCheckpoint = {
  completed: string[];
  vars: Record<string, string>;
  pr?: { number: number; url: string };
  prs: { number: number; url: string }[];
  /** A stack step in progress: each PR's state (`StackItem` in @gustwork/core). */
  stack?: Record<string, unknown>[];
  /** The fix round the run started last (`FixRound` in @gustwork/core). */
  fixRound?: { pr: number; before: string; commit?: string | null; findings: object[] };
};

export const runs = pgTable("runs", {
  id: id(),
  organizationId: tenantId(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  sessionId: uuid("session_id").references(() => sessions.id, { onDelete: "set null" }),
  planVersionId: uuid("plan_version_id").references(() => planVersions.id, { onDelete: "set null" }),
  blueprint: text("blueprint").notNull(),
  status: text("status", { enum: RUN_STATUSES }).notNull().default("queued"),
  inputs: jsonb("inputs").$type<Record<string, unknown>>().notNull().default({}),
  providerId: uuid("provider_id").references(() => providers.id, { onDelete: "set null" }),
  environmentId: uuid("environment_id").references(() => environments.id, { onDelete: "set null" }),
  model: text("model").notNull(),
  harness: text("harness").notNull(),
  branch: text("branch"),
  /**
   * The fixed prefix of `branch`, from the branch pattern when the run (or the run it continues)
   * was created. The git gateway lets the run push only under it. Null: "gustwork/", for runs
   * from before branch patterns and for runs without a branch of their own.
   */
  branchPrefix: text("branch_prefix"),
  prUrl: text("pr_url"),
  error: text("error"),
  /** Token budget for this run's model calls; null uses the worker's default (GUSTWORK_RUN_TOKEN_BUDGET). */
  tokenBudget: integer("token_budget"),
  /** Set while the run's sandbox exists, so people can attach to it. Cleared when it is removed. */
  sandboxId: text("sandbox_id"),
  /** How to reach that sandbox: the attach gateways of the worker that holds it. */
  sandboxEndpoints: jsonb("sandbox_endpoints").$type<SandboxEndpoints>(),
  /** After the run has ended: when its sandbox will be removed. */
  sandboxExpiresAt: timestamp("sandbox_expires_at", { withTimezone: true }),
  /**
   * What the deploys of this run's pull requests add up to after merge (docs/deploys.md):
   * rolled_back or failure anywhere wins. Null until a deploy is reported. Written by the
   * web app when deploys come in, never by the worker, so it can't clash with `status`.
   */
  deployStatus: text("deploy_status", { enum: DEPLOY_STATUSES }),
  /** Who started the run; decides who may cancel it or take it over. Null for runs from before sign-in existed. */
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  /**
   * The guest team the run is billed to and whose Access it follows (gustwork#221): set on insert by
   * the `gustwork_run_team` trigger when `created_by` works here only through a guest team that may
   * plan and hand off (`actingTeam` in @gustwork/core). Null: the workspace's own team, as before.
   */
  teamId: uuid("team_id").references(() => teams.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  /** First start. Kept when the run is resumed, so the time limit covers every attempt. */
  startedAt: timestamp("started_at", { withTimezone: true }),
  /** Milliseconds from the run starting to its first agent step: how long the sandbox took to get ready. */
  readyMs: integer("ready_ms"),
  /** Milliseconds the run's sandboxes were up, over every attempt. */
  sandboxMs: integer("sandbox_ms").notNull().default(0),
  /**
   * USD per sandbox hour, copied from the environment (or the worker's default) when the run
   * first starts, so a later price change never rewrites this run's cost. Null: no price.
   */
  sandboxRateUsd: doublePrecision("sandbox_rate_usd"),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  /** The worker executing the run, and when it last said it still is. A stale heartbeat means the worker died. */
  workerId: text("worker_id"),
  heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
  /** Steps finished so far, so a run re-queued after its worker died can skip them. */
  checkpoint: jsonb("checkpoint").$type<RunCheckpoint>(),
  /** How often the run was re-queued after its worker died. */
  resumes: integer("resumes").notNull().default(0),
  /**
   * When the worker's sweep was done with the branches and draft pull requests this run left on the
   * code host after it failed or was cancelled (gustwork#199): removed, or left to the person who
   * took them over. Null: not looked at yet, or the run has nothing to clean up.
   */
  branchesCleanedAt: timestamp("branches_cleaned_at", { withTimezone: true }),
  /**
   * A hand-off waiting for review capacity (gustwork#214): queued, but no worker claims it until the
   * workspace (or its team) is below its cap on open agent pull requests, or someone starts it anyway.
   * Null: not waiting.
   */
  heldForReviewAt: timestamp("held_for_review_at", { withTimezone: true }),
}, (t) => [
  index("runs_held_for_review").on(t.workspaceId, t.heldForReviewAt).where(sql`${t.heldForReviewAt} is not null`),
  // The clean-up sweep's candidates: ended without a merge, with a branch, not looked at yet.
  index("runs_branch_cleanup").on(t.finishedAt).where(sql`${t.status} in ('failed', 'cancelled') and ${t.branch} is not null and ${t.branchesCleanedAt} is null`),
  // The queue, the reaper and every worker's heartbeat look only at runs that haven't ended:
  // a small partial index however many finished runs the table holds (docs/scaling.md).
  index("runs_active").on(t.status, t.createdAt).where(sql`${t.status} in ('queued', 'running', 'taken_over')`),
  index("runs_session").on(t.sessionId),
  index("runs_workspace_created").on(t.workspaceId, t.createdAt),
  tenantRls(),
]);

export interface SandboxEndpoints {
  /** WebSocket URL of the worker's terminal gateway, as the browser reaches it. */
  terminal: string;
  ssh?: { host: string; port: number; fingerprint: string };
}

/**
 * A person taking the sandbox over from the agent. The web app inserts a row
 * (take over) and sets `handedBackAt` and `note` (hand back); the worker that
 * runs the agent watches these rows and fills in the rest.
 */
export const takeovers = pgTable(
  "takeovers",
  {
    id: id(),
    organizationId: tenantId(),
    runId: uuid("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    /** Kept as text so the record survives the person being removed. */
    userName: text("user_name").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    /** When the agent had actually stopped. */
    startedAt: timestamp("started_at", { withTimezone: true }),
    handedBackAt: timestamp("handed_back_at", { withTimezone: true }),
    /** "What should the agent know?" */
    note: text("note").notNull().default(""),
    /** When the run continued (or ended) after the hand-back. */
    endedAt: timestamp("ended_at", { withTimezone: true }),
    filesChanged: integer("files_changed"),
  },
  // One driver at a time: a second request while one is open is refused by the database.
  (t) => [uniqueIndex("takeovers_one_open").on(t.runId).where(sql`${t.endedAt} is null and ${t.handedBackAt} is null`), tenantRls()],
);

/**
 * Every credential issued for a sandbox and how it was used: the audit record
 * of who had a shell where, and when. Only the token's hash is stored.
 */
export const sandboxSessions = pgTable(
  "sandbox_sessions",
  {
    id: id(),
    organizationId: tenantId(),
    runId: uuid("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    userName: text("user_name").notNull(),
    userEmail: text("user_email").notNull().default(""),
    via: text("via", { enum: ["terminal", "ssh"] }).notNull(),
    tokenHash: text("token_hash").notNull(),
    /** Last moment the credential can open a connection. */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** First connection. Null means the credential was never used. */
    connectedAt: timestamp("connected_at", { withTimezone: true }),
    connections: integer("connections").notNull().default(0),
    /** When the last connection closed. */
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /**
     * Set when the person was deprovisioned (docs/sign-in.md): the credential stops working and the
     * worker closes connections that are still open with it.
     */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    clientIp: text("client_ip"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("sandbox_sessions_token").on(t.tokenHash), tenantRls()],
);

export const runEvents = pgTable("run_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  organizationId: tenantId(),
  runId: uuid("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
  event: jsonb("event").$type<Record<string, unknown>>().notNull(),
  createdAt: createdAt(),
}, (t) => [index("run_events_org_created").on(t.organizationId, t.createdAt), index("run_events_run").on(t.runId, t.id), tenantRls()]);

/**
 * Append-only audit log (docs/audit-log.md). Rows are inserted, never updated; the
 * worker deletes rows older than the retention period and records that it did.
 * Triggers in migration 0002_audit_guards enforce this in the database.
 * `summary`, `actor_name` and `target_name` are written at the time, so removed
 * people and renamed objects keep the name they had. No foreign keys on actor or
 * target for the same reason. Secrets are never stored: keys keep their last 4 characters.
 */
export const auditEvents = pgTable(
  "audit_events",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    action: text("action").notNull(),
    category: text("category").notNull(),
    summary: text("summary").notNull(),
    actorId: uuid("actor_id"),
    actorName: text("actor_name").notNull(),
    actorKind: text("actor_kind", { enum: ["person", "agent", "system"] }).notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    targetName: text("target_name"),
    changes: jsonb("changes").$type<{ field: string; before: string | null; after: string | null }[]>().notNull().default([]),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    source: text("source", { enum: ["web", "cli", "slack", "sso", "scim", "agent", "system"] }).notNull().default("web"),
    ip: text("ip"),
    createdAt: createdAt(),
  },
  (t) => [
    index("audit_events_org_time").on(t.organizationId, t.createdAt.desc(), t.id.desc()),
    index("audit_events_actor").on(t.actorId, t.createdAt.desc()),
    index("audit_events_target").on(t.targetId, t.createdAt.desc()),
  tenantRls()],
);

/**
 * Where the audit log is streamed to (HALL-68, docs/audit-log.md "Streaming"). The worker sends
 * events after `(cursor_at, cursor_id)` in order; a batch that keeps failing goes to
 * `audit_stream_failures` and the stream moves on, so one bad batch never stalls it.
 * Buckets (S3, GCS) move one closed UTC hour at a time.
 */
export const auditStreams = pgTable(
  "audit_streams",
  {
    id: id(),
    organizationId: tenantId(),
    name: text("name").notNull(),
    kind: text("kind", { enum: AUDIT_STREAM_KINDS }).notNull(),
    /** Narrow by `kind`. Never holds a secret. */
    config: jsonb("config").$type<AuditStreamConfig>().notNull(),
    /** The kind's secret (STREAM_SECRET_LABEL in @gustwork/core), sealed like provider keys. Null for syslog. */
    secretEnc: text("secret_enc"),
    enabled: boolean("enabled").notNull().default(true),
    /** The last event sent: its time and id. New streams start at the moment they are created. */
    cursorAt: timestamp("cursor_at", { withTimezone: true }).notNull().defaultNow(),
    cursorId: uuid("cursor_id"),
    /** Failed attempts at the current batch; the next one waits until `retry_at`. */
    failures: integer("failures").notNull().default(0),
    retryAt: timestamp("retry_at", { withTimezone: true }),
    lastError: text("last_error"),
    lastDeliveredAt: timestamp("last_delivered_at", { withTimezone: true }),
    delivered: bigint("delivered", { mode: "number" }).notNull().default(0),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  () => [tenantRls()],
);

/**
 * Batches a stream gave up on after STREAM_MAX_ATTEMPTS tries: the dead letters. Admin → Audit log
 * → Streaming lists them; "Retry" sets `retry_requested_at` and the worker sends them again.
 */
export const auditStreamFailures = pgTable(
  "audit_stream_failures",
  {
    id: id(),
    organizationId: tenantId(),
    streamId: uuid("stream_id").notNull().references(() => auditStreams.id, { onDelete: "cascade" }),
    eventIds: uuid("event_ids").array().notNull(),
    /** The time range the batch covered (a bucket's hour). */
    fromAt: timestamp("from_at", { withTimezone: true }).notNull(),
    toAt: timestamp("to_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").notNull(),
    error: text("error").notNull(),
    retryRequestedAt: timestamp("retry_requested_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("audit_stream_failures_stream").on(t.streamId, t.createdAt), tenantRls()],
);

/**
 * Hosted: support access (HALL-54, docs/hosted.md section 6). An operator can read an
 * organization's data only while one of these is open: asked for one support case, limited in
 * time, read-only unless `access` is "write". Opening, using and ending one is written to the
 * organization's audit log, and its owners see the grants under Admin → Organization, where they
 * can end one early. Created by the operator console on the system handle; a tenant table, so the
 * organization sees its own.
 */
export const supportGrants = pgTable(
  "support_grants",
  {
    id: id(),
    organizationId: tenantId(),
    /** The operator, as our own SSO named them. */
    operatorEmail: text("operator_email").notNull(),
    /** The support case this is for (a ticket number or link). */
    caseRef: text("case_ref").notNull(),
    reason: text("reason").notNull(),
    access: text("access", { enum: ["read", "write"] }).notNull().default("read"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** Ended before it expired: by the operator, or by one of the organization's owners. */
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endedBy: text("ended_by"),
    createdAt: createdAt(),
  },
  (t) => [index("support_grants_org_expires").on(t.organizationId, t.expiresAt.desc()), tenantRls()],
);

/**
 * Hosted: signed-in operators of the operator console (apps/console), after our own SSO. Belongs
 * to the install; gustwork_app has no rights on it (migration 0013), only the console's system handle.
 */
export const operatorSessions = pgTable("operator_sessions", {
  id: id(),
  email: text("email").notNull(),
  name: text("name"),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

// ── Sign-in (#3, docs/decisions.md #2: no passwords) ──────────────────────

/** One-time codes for claiming a fresh install. Printed to the server log, stored hashed, valid 24 hours. */
export const setupCodes = pgTable("setup_codes", {
  id: id(),
  codeHash: text("code_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

/**
 * Hosted sign-up (HALL-49): one row per "email me a code", before any organization exists. The
 * email gets a link and a 6-digit code; either creates the organization. Kept a day, so the rate
 * limits per address, per email domain and per client address can count them.
 */
export const signupRequests = pgTable(
  "signup_requests",
  {
    id: id(),
    email: text("email").notNull(),
    /** The part after "@", lower case: sign-ups are limited per domain. */
    emailDomain: text("email_domain").notNull(),
    ownerName: text("owner_name").notNull(),
    orgName: text("org_name").notNull(),
    slug: text("slug").notNull(),
    /** The client address from a trusted proxy, or null; sign-ups are limited per address. */
    ip: text("ip"),
    /** The terms version (GUSTWORK_TERMS_VERSION) accepted on the form; copied to the organization. */
    termsVersion: text("terms_version"),
    tokenHash: text("token_hash").notNull().unique(),
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("signup_requests_email").on(t.email, t.createdAt), index("signup_requests_domain").on(t.emailDomain, t.createdAt), index("signup_requests_ip").on(t.ip, t.createdAt)],
);

/** Hosted: slugs of deleted organizations, held so nobody else can take the address for a while (SLUG_HOLD_DAYS). Filled by a trigger. */
export const retiredSlugs = pgTable(
  "retired_slugs",
  {
    slug: text("slug").primaryKey(),
    skeleton: text("skeleton").notNull(),
    retiredAt: timestamp("retired_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("retired_slugs_skeleton").on(t.skeleton)],
);

/**
 * Hosted: which GitHub account started which organization's trial (HALL-56, docs/hosted.md
 * section 2). One trial per GitHub account and one per organization. The row outlives its
 * organization (organization_id becomes null), so deleting an organization and signing up again
 * doesn't give the same GitHub account a second trial. Install-level: gustwork_app has no rights on
 * it; it is read and written only through `gustwork_trial()` and `gustwork_start_trial()`.
 */
export const githubTrials = pgTable("github_trials", {
  /** GitHub's numeric user id, which never changes (a login can be renamed). */
  githubUserId: bigint("github_user_id", { mode: "number" }).primaryKey(),
  githubLogin: text("github_login").notNull(),
  organizationId: uuid("organization_id")
    .unique()
    .references(() => organizations.id, { onDelete: "set null" }),
  startedBy: uuid("started_by").references(() => users.id, { onDelete: "set null" }),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Hosted: installations of the one public GitHub App, and which organization holds each
 * (docs/hosted.md section 2, HALL-50). A row appears when GitHub's signed `installation.created`
 * webhook arrives, unclaimed (`organization_id` null): it mints no tokens and its events are
 * dropped until an admin of the GitHub account claims it. Install-level: gustwork_app has no rights
 * on it; it is reached only through the `gustwork_github_*` functions (migration 0018).
 */
export const githubInstallations = pgTable("github_installations", {
  /** GitHub's installation id. */
  installationId: bigint("installation_id", { mode: "number" }).primaryKey(),
  organizationId: uuid("organization_id").references(() => organizations.id, { onDelete: "set null" }),
  /** The user or organization account the App is installed on. */
  accountId: bigint("account_id", { mode: "number" }).notNull(),
  account: text("account").notNull(),
  accountType: text("account_type", { enum: ["User", "Organization"] }).notNull(),
  /** Who installed it, from the webhook. Recorded only: it gives no right to claim. */
  senderId: bigint("sender_id", { mode: "number" }),
  senderLogin: text("sender_login"),
  suspendedAt: timestamp("suspended_at", { withTimezone: true }),
  /** The GitHub account that proved it administers `account`, and the Gustwork user, when claimed. */
  claimedByGithubId: bigint("claimed_by_github_id", { mode: "number" }),
  claimedByGithubLogin: text("claimed_by_github_login"),
  claimedBy: uuid("claimed_by").references(() => users.id, { onDelete: "set null" }),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  createdAt: createdAt(),
});

/**
 * Hosted: the single-use `state` of a GitHub round trip that may claim an installation
 * (HALL-50). `connect`: an admin's "Connect GitHub", bound to them; `approve`: the link a
 * non-owner sends to an owner of the GitHub account, bound to one installation. Only the
 * SHA-256 of the secret is stored; `used_at` is set the first time it comes back.
 */
export const githubClaimStates = pgTable(
  "github_claim_states",
  {
    id: id(),
    organizationId: tenantId(),
    secretHash: text("secret_hash").notNull().unique(),
    kind: text("kind", { enum: ["connect", "approve"] }).notNull(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    installationId: bigint("installation_id", { mode: "number" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  () => [tenantRls()],
);

/** A signed-in browser. The cookie holds a random token; only its SHA-256 is stored. */
export const authSessions = pgTable("auth_sessions", {
  id: id(),
  organizationId: tenantId(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  userAgent: text("user_agent"),
  ip: text("ip"),
  /**
   * How this browser signed in ("oidc", "saml", "email_link", "break_glass"...). Turning on "Require SSO"
   * for a domain ends the sessions of that domain that didn't come from single sign-on.
   */
  method: text("method"),
  createdAt: createdAt(),
  lastActiveAt: timestamp("last_active_at", { withTimezone: true }).notNull().defaultNow(),
  /** Absolute limit, whatever the activity. */
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, () => [tenantRls()]);

/** Email sign-in links, each with a 6-digit code for signing in on another device. Single use, 15 minutes. */
export const signInLinks = pgTable("sign_in_links", {
  id: id(),
  organizationId: tenantId(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  codeHash: text("code_hash").notNull(),
  /** Wrong codes entered; the link stops working after a few. */
  attempts: integer("attempts").notNull().default(0),
  returnTo: text("return_to"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: createdAt(),
}, () => [tenantRls()]);

/**
 * Passkeys (WebAuthn credentials) people sign in with when there is no identity provider or SMTP
 * (decision 2, docs/sign-in.md). Only the public key is stored. `credentialId` and `publicKey` are
 * base64url, as the browser and @simplewebauthn send them.
 */
export const passkeys = pgTable("passkeys", {
  id: id(),
  organizationId: tenantId(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  credentialId: text("credential_id").notNull().unique(),
  publicKey: text("public_key").notNull(),
  /** The authenticator's signature counter; a lower one than stored means a cloned key. 0 for synced passkeys. */
  counter: bigint("counter", { mode: "number" }).notNull().default(0),
  transports: text("transports").array().notNull().default(sql`'{}'::text[]`),
  /** What the person calls it ("Work laptop"), shown on Your account. */
  name: text("name").notNull(),
  /** Synced by a password manager or the platform (iCloud Keychain, Google Password Manager). */
  backedUp: boolean("backed_up").notNull().default(false),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [index("passkeys_user").on(t.userId), tenantRls()]);

/** What a SAML identity provider needs beyond its entity ID (kept in `issuer`). */
export interface SamlProviderConfig {
  /** The IdP's single sign-on URL (HTTP-Redirect binding). */
  entryPoint: string;
  /** The IdP's signing certificates, PEM or bare base64. Several while it rotates keys. */
  certs: string[];
  /** Where the metadata came from, to refresh it; null when entered by hand or uploaded. */
  metadataUrl: string | null;
  /** Attribute names. Null: Gustwork looks for the usual names (docs/sign-in.md). */
  emailAttribute: string | null;
  nameAttribute: string | null;
  /** Accept responses the IdP sends without a request from Gustwork (IdP-initiated, "click the tile"). */
  allowIdpInitiated: boolean;
}

/** Single sign-on connections: OIDC or SAML 2.0. */
export const identityProviders = pgTable("identity_providers", {
  id: id(),
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["oidc", "saml"] }).notNull().default("oidc"),
  /** Shown on the sign-in button: "Continue with Okta". */
  name: text("name").notNull(),
  /** OIDC: the issuer URL. SAML: the IdP's entity ID, which its assertions must name as their issuer. */
  issuer: text("issuer").notNull(),
  /** OIDC only; empty for SAML. */
  clientId: text("client_id").notNull(),
  clientSecretEnc: text("client_secret_enc"), // AES-256-GCM, like provider API keys
  /** Only enabled providers appear on the sign-in page; enabling needs a passed test sign-in. */
  enabled: boolean("enabled").notNull().default(false),
  testedAt: timestamp("tested_at", { withTimezone: true }),
  /**
   * How the provider reports groups for group mappings (docs/sign-in.md): "okta" reads a groups claim,
   * "entra" also treats a group overage as unreadable, "google" asks the Directory API.
   */
  groupsFrom: text("groups_from", { enum: ["okta", "entra", "google", "scim"] }).notNull().default("okta"),
  /** The ID token claim (OIDC) or assertion attribute (SAML) that carries groups. Ignored for Google Workspace and SCIM. */
  groupsClaim: text("groups_claim").notNull().default("groups"),
  /** Google Workspace: the admin the Directory API service account acts as. */
  directoryAdminEmail: text("directory_admin_email"),
  /** The role someone falls back to, per email domain, when a role rule no longer matches. Never Owner. */
  domainRoles: jsonb("domain_roles").$type<{ domain: string; role: string }[]>().notNull().default([]),
  /** SAML only. */
  saml: jsonb("saml").$type<SamlProviderConfig>(),
  createdAt: createdAt(),
}, () => [tenantRls()]);

/**
 * SAML assertions already used, so one captured response can't sign in twice (IdP-initiated
 * responses carry no request to tie them to). Kept until the assertion would have expired anyway.
 */
export const samlAssertions = pgTable(
  "saml_assertions",
  {
    id: id(),
    organizationId: tenantId(),
    providerId: uuid("provider_id").notNull().references(() => identityProviders.id, { onDelete: "cascade" }),
    assertionId: text("assertion_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("saml_assertions_provider_assertion").on(t.providerId, t.assertionId), tenantRls()],
);

/**
 * Email domains the organization proved it owns with a DNS TXT record (docs/sign-in.md). A verified
 * domain can require single sign-on: email links are refused for it, except the owners' audited break-glass.
 * A domain is verified by one organization at a time (the partial unique index), which matters on hosted.
 */
export const verifiedDomains = pgTable(
  "verified_domains",
  {
    id: id(),
    organizationId: tenantId(),
    domain: text("domain").notNull(),
    /** The value of the `_gustwork-challenge.<domain>` TXT record. Not a secret: it only says who asked. */
    token: text("token").notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    requireSso: boolean("require_sso").notNull().default(false),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("verified_domains_org_domain").on(t.organizationId, t.domain),
    uniqueIndex("verified_domains_verified").on(t.domain).where(sql`${t.verifiedAt} is not null`),
    tenantRls(),
  ],
);

/** Bearer tokens an identity provider uses for SCIM provisioning (/scim/v2). Only a SHA-256 hash is stored. */
export const scimTokens = pgTable("scim_tokens", {
  id: id(),
  organizationId: tenantId(),
  /** The identity provider this token provisions for: its groups feed that provider's group mappings. */
  providerId: uuid("provider_id").notNull().references(() => identityProviders.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, () => [tenantRls()]);

/** Groups pushed by an identity provider over SCIM. Their names feed the provider's group mappings. */
export const scimGroups = pgTable(
  "scim_groups",
  {
    id: id(),
    organizationId: tenantId(),
    providerId: uuid("provider_id").notNull().references(() => identityProviders.id, { onDelete: "cascade" }),
    displayName: text("display_name").notNull(),
    externalId: text("external_id"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("scim_groups_provider_name").on(t.providerId, t.displayName), tenantRls()],
);

export const scimGroupMembers = pgTable(
  "scim_group_members",
  {
    organizationId: tenantId(),
    groupId: uuid("group_id").notNull().references(() => scimGroups.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.userId] }), tenantRls()],
);

/** Group → team (optionally as lead), group → role, or group → business unit admin. A team or unit with any rule is managed by the provider. */
export const groupMappings = pgTable("group_mappings", {
  id: id(),
  organizationId: tenantId(),
  providerId: uuid("provider_id").notNull().references(() => identityProviders.id, { onDelete: "cascade" }),
  group: text("group").notNull(),
  teamId: uuid("team_id").references(() => teams.id, { onDelete: "cascade" }),
  role: text("role"),
  /** A business unit whose admins this group's members become (gustwork#219). */
  unitId: uuid("unit_id").references(() => businessUnits.id, { onDelete: "cascade" }),
  lead: boolean("lead").notNull().default(false),
  /** Order among role rules: the first matching one wins. */
  position: integer("position").notNull().default(0),
  createdAt: createdAt(),
}, () => [tenantRls()]);

/** A person's account at an identity provider, matched on the provider's subject ID, never on email. */
export const identities = pgTable(
  "identities",
  {
    id: id(),
    organizationId: tenantId(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    providerId: uuid("provider_id").notNull().references(() => identityProviders.id, { onDelete: "cascade" }),
    subject: text("subject").notNull(),
    email: text("email"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("identities_provider_subject").on(t.providerId, t.subject), tenantRls()],
);

/**
 * Every request the model gateway sent to a provider, and every request it
 * refused: the audit log and the source for usage and cost. Retries and
 * fallbacks get their own rows.
 */
export const modelCalls = pgTable(
  "model_calls",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    organizationId: tenantId(),
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    /** Set instead of `run_id` for calls a reviewer eval made (docs/evals.md). They count towards org and provider budgets, and no team's. */
    evalRunId: uuid("eval_run_id").references((): AnyPgColumn => evalRuns.id, { onDelete: "set null" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    providerId: uuid("provider_id").references(() => providers.id, { onDelete: "set null" }),
    model: text("model").notNull(),
    /** The model the agent asked for; differs from `model` when a fallback served the call. */
    requestedModel: text("requested_model").notNull(),
    fallback: boolean("fallback").notNull().default(false),
    /** 1 for the first try on a route, 2+ for retries; 0 when the gateway refused the request and sent nothing. */
    attempt: integer("attempt").notNull().default(1),
    path: text("path").notNull(),
    /** Provider HTTP status, 0 when it could not be reached; for refusals the gateway's own 400/402/403/404/413/429. */
    status: integer("status").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    /** Estimate from the provider's or the built-in prices; null when the model has no price. */
    costUsd: doublePrecision("cost_usd"),
    latencyMs: integer("latency_ms").notNull(),
    /** The part of the run that made the call: a step id, or "review: security", "ci: round 2". Null outside a run. */
    phase: text("phase"),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [index("model_calls_run").on(t.runId), index("model_calls_eval_run").on(t.evalRunId), index("model_calls_provider_created").on(t.providerId, t.createdAt), tenantRls()],
);

/**
 * Model call request and response bodies, redacted and cut to MODEL_BODY_LIMIT, kept only while
 * the organization's "Store model call bodies" is on and for the "model_call_bodies" retention.
 */
export const modelCallBodies = pgTable(
  "model_call_bodies",
  {
    callId: bigint("call_id", { mode: "number" })
      .primaryKey()
      .references(() => modelCalls.id, { onDelete: "cascade" }),
    organizationId: tenantId(),
    request: text("request").notNull(),
    response: text("response").notNull(),
    truncated: boolean("truncated").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("model_call_bodies_created").on(t.organizationId, t.createdAt), tenantRls()],
);

export const STACK_STATES = [
  "waiting",
  "implementing",
  "ci_running",
  "ci_failed",
  "in_review",
  "changes_requested",
  "approved",
  "merged",
  "needs_you",
  "skipped",
  "restacking",
  "failed",
] as const;

/** What happens to the PRs above one closed by hand (`AfterClose` in @gustwork/core). */
export const AFTER_CLOSE = ["ask", "drop", "keep", "close", "done"] as const;

/**
 * One pull request of a stacked run, kept current by the worker: from the
 * run's `stack.item` events while it runs, then from GitHub (reviews, merges).
 */
export const stackItems = pgTable(
  "stack_items",
  {
    organizationId: tenantId(),
    runId: uuid("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    /** 1-based, bottom of the stack first. */
    position: integer("position").notNull(),
    /** The step's number in the plan. */
    number: integer("number").notNull(),
    title: text("title").notNull(),
    branch: text("branch").notNull(),
    state: text("state", { enum: STACK_STATES }).notNull().default("waiting"),
    detail: text("detail"),
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    checksPassed: integer("checks_passed"),
    checksTotal: integer("checks_total"),
    added: integer("added"),
    removed: integer("removed"),
    review: text("review"),
    /** Set when CI didn't judge this PR the usual way: it didn't check it ("unchecked"; `detail` says why), or it was left failing at the run's CI fix cap. */
    ci: text("ci", { enum: ["unchecked", "not_fixed"] }),
    /** The code host says this open PR conflicts with the branch it merges into (the stack sync keeps it current). */
    conflicting: boolean("conflicting").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Last successful refresh from GitHub, and why the last one failed (cleared on success). */
    syncedAt: timestamp("synced_at", { withTimezone: true }),
    syncError: text("sync_error"),
    /** Last time GitHub refused to show the repository (the App lost access); cleared once it answers again. */
    noAccessAt: timestamp("no_access_at", { withTimezone: true }),
    /** For a PR closed on GitHub without merging, with PRs above it: what happens to those. */
    afterClose: text("after_close", { enum: AFTER_CLOSE }),
  },
  (t) => [primaryKey({ columns: [t.runId, t.position] }), tenantRls()],
);
/**
 * An agent's unpushed work on a running run (`Wip` in @gustwork/core): saved every few minutes while
 * the agent works, so a run resumed after a worker restart puts it back instead of starting over.
 * Cleared by every push, and removed once the run ends, unless it ended with work it couldn't push:
 * the next run on its branch takes that over, within a week (`apps/worker/src/saved-work.ts`).
 * One row per run, replaced on each save.
 */
export const runWip = pgTable(
  "run_wip",
  {
    organizationId: tenantId(),
    runId: uuid("run_id")
      .primaryKey()
      .references(() => runs.id, { onDelete: "cascade" }),
    /** The `agent`, `address` or `stack` step the agent was working in, and in a stack the plan's PR number. */
    step: text("step").notNull(),
    item: integer("item"),
    /** Saved after the agent finished the step. */
    final: boolean("final").notNull().default(false),
    /** The commit the remote has that the changes are on. */
    anchor: text("anchor").notNull(),
    /** `git diff --binary` from `anchor` to the working tree, base64. */
    patch: text("patch").notNull(),
    savedAt: timestamp("saved_at", { withTimezone: true }).notNull().defaultNow(),
  },
  () => [tenantRls()],
);
const at = (name: string) => timestamp(name, { withTimezone: true });

/**
 * The inbox: agent questions, blocked runs, review requests, plan reviews, comment
 * threads (mentions, replies) and finished runs. One row per person per session
 * (or per run without a session).
 * New events on the same session update the open row instead of adding one
 * (mergeIntoOpen in @gustwork/core). `email_at` / `slack_at` say when each channel
 * is due; the worker's delivery loop sends due rows that are still unread and
 * sets `emailed_at` / `slacked_at`. Marking a row read or done cancels sends.
 */
export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    organizationId: tenantId(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    /** A NotificationEvent from @gustwork/core: the most urgent event merged into this row. */
    event: text("event").notNull(),
    tier: text("tier", { enum: ["needs_you", "updates", "fyi"] }).notNull(),
    /** "session:<id>" or "run:<id>": events with the same key share a row while it is open. */
    groupKey: text("group_key").notNull(),
    /** Every item belongs to a workspace: items from workspaces you can no longer open are hidden (they quote plans). */
    workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").references(() => sessions.id, { onDelete: "cascade" }),
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    /** The comment behind a thread event (mention, reply, new thread). */
    commentId: uuid("comment_id").references(() => comments.id, { onDelete: "cascade" }),
    /** Who caused the latest event; null for the agent or the system. */
    actorId: uuid("actor_id").references(() => users.id, { onDelete: "set null" }),
    /** One entry per event merged into the row since it was opened or read, so resolving one kind (an answered question) finds it and counts stay right. */
    events: jsonb("events").$type<string[]>().notNull().default([]),
    /** The latest words for each kind of event on the row, so it can show the next one when one is resolved. */
    texts: jsonb("texts").$type<Partial<Record<string, { latest: string; body: string; href: string }>>>().notNull().default({}),
    /** What it is about: the session title, or the run's name. */
    title: text("title").notNull(),
    /** The latest event in words ("Sam commented on Version 2"). */
    latest: text("latest").notNull(),
    /** Detail, such as the agent's question. May contain model output: render as text only. */
    body: text("body").notNull().default(""),
    /** Path inside Gustwork, e.g. /w/<id>/s/<id>. */
    href: text("href").notNull(),
    /** Events since the row was last read. */
    count: integer("count").notNull().default(1),
    readAt: at("read_at"),
    doneAt: at("done_at"),
    snoozedUntil: at("snoozed_until"),
    emailAt: at("email_at"),
    emailedAt: at("emailed_at"),
    slackAt: at("slack_at"),
    slackedAt: at("slacked_at"),
    createdAt: createdAt(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [index("notifications_user_open").on(t.userId, t.doneAt, t.updatedAt), index("notifications_group").on(t.userId, t.groupKey), tenantRls()],
);

/** Per-person notification settings. Missing row = all defaults (DEFAULT_SETTINGS in @gustwork/core). */
export const notificationSettings = pgTable("notification_settings", {
  organizationId: tenantId(),
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Only the channels the person changed: { [event]: { email?: boolean, slack?: boolean } }. */
  channels: jsonb("channels").$type<Partial<Record<string, Partial<Record<"email" | "slack", boolean>>>>>().notNull().default({}),
  timezone: text("timezone"),
  workStart: integer("work_start").notNull().default(540),
  workEnd: integer("work_end").notNull().default(1080),
  quietOutsideWorkHours: boolean("quiet_outside_work_hours").notNull().default(true),
  updatedAt: at("updated_at").notNull().defaultNow(),
}, () => [tenantRls()]);

/** "Mute this session": no more notifications from it for this person. */
export const notificationMutes = pgTable(
  "notification_mutes",
  {
    organizationId: tenantId(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.sessionId] }), tenantRls()],
);

/** Health of each delivery channel, so admins see a banner while email or Slack is failing. */
export const deliveryStatus = pgTable("delivery_status", {
  channel: text("channel", { enum: ["email", "slack"] }).primaryKey(),
  failingSince: at("failing_since"),
  lastError: text("last_error"),
  updatedAt: at("updated_at").notNull().defaultNow(),
});

/**
 * The organization's mail server (Admin → Security, gustwork#235), for sign-in links, invites and
 * notifications. One row per organization. GUSTWORK_SMTP_URL, when set, wins over it
 * (`effectiveSmtp` in @gustwork/core). Web and worker read it on every send, so a change needs no restart.
 */
export const smtpSettings = pgTable(
  "smtp_settings",
  {
    id: id(),
    organizationId: tenantId(),
    host: text("host").notNull(),
    port: integer("port").notNull(),
    security: text("security", { enum: SMTP_SECURITY }).notNull(),
    username: text("username"),
    /** AES-256-GCM, like provider API keys; may hold a vault:// (aws-sm://, gcp-sm://) reference. */
    passwordEnc: text("password_enc"),
    fromAddress: text("from_address").notNull(),
    /** When a test email last went out with these settings. Cleared when they change. */
    testedAt: at("tested_at"),
    /** While sending notifications with these settings fails: since when, and the server's last answer (scrubbed). */
    failingSince: at("failing_since"),
    lastError: text("last_error"),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("smtp_settings_organization").on(t.organizationId), tenantRls()],
);

/**
 * Monthly spend budgets for the org, one team, one model provider, one person or one business unit
 * (#16, gustwork#224, docs/access-and-budgets.md). Spend is the gateway's estimate in `model_calls`; a
 * team's spend is that of the runs billed to it, a person's that of the runs they started, a unit's
 * that of its teams. With `includes_sandbox` the sandbox time of the runs that started this month
 * counts too. `blocks`: at 100% an org, team, person or unit budget stops new sessions and hand-offs,
 * and a provider budget makes the gateway fall back to another model. Otherwise it only alerts.
 */
export const budgets = pgTable("budgets", {
  id: id(),
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  scope: text("scope", { enum: ["org", "team", "provider", "person", "unit"] }).notNull(),
  teamId: uuid("team_id").references(() => teams.id, { onDelete: "cascade" }),
  providerId: uuid("provider_id").references(() => providers.id, { onDelete: "cascade" }),
  /** The person a "person" budget covers. */
  userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
  /** The business unit a "unit" budget covers. */
  unitId: uuid("unit_id").references(() => businessUnits.id, { onDelete: "cascade" }),
  amountUsd: integer("amount_usd").notNull(),
  /** True: sandbox time (at each run's hourly rate) counts toward the budget, not only model spend. */
  includesSandbox: boolean("includes_sandbox").notNull().default(false),
  /** Percentages that alert, e.g. [80, 100]. */
  alertAt: jsonb("alert_at").$type<number[]>().notNull().default([80, 100]),
  blocks: boolean("blocks").notNull().default(false),
  /** Who gets alerts in their inbox (and by email and Slack, per their settings). */
  notifyLeads: boolean("notify_leads").notNull().default(true),
  notifyAdmins: boolean("notify_admins").notNull().default(false),
  /** A Slack incoming webhook that also gets each alert, encrypted like provider keys. */
  slackWebhookEnc: text("slack_webhook_enc"),
  /**
   * Budget floors (docs/business-units.md): true when someone who manages budgets for the whole
   * organization set it, so a business unit's admin can't delete it or move spend out from under it.
   * Null for budgets from before the marker (gustwork#190) and those a unit's admin set.
   */
  setByOrganization: boolean("set_by_organization"),
  createdAt: createdAt(),
}, () => [tenantRls()]);

/** Alerts already sent, so each level fires once per budget per month. */
export const budgetAlerts = pgTable(
  "budget_alerts",
  {
    organizationId: tenantId(),
    budgetId: uuid("budget_id").notNull().references(() => budgets.id, { onDelete: "cascade" }),
    month: text("month").notNull(), // "2026-12"
    percent: integer("percent").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.budgetId, t.month, t.percent] }), tenantRls()],
);

/**
 * Closed months (gustwork#224, docs/business-units.md "Chargeback"). Closing a month freezes who its
 * runs are charged to: `chargeback_runs` keeps each run's team, business unit and cost centre as they
 * were then, and Usage and the chargeback read closed months from there. The worker closes the month
 * that ended on the 1st; someone who manages budgets can close one by hand, or reopen it (audited).
 * `closed_at` null: reopened, so the month reads as things are set up now until it is closed again.
 */
export const chargebackMonths = pgTable(
  "chargeback_months",
  {
    organizationId: tenantId(),
    month: text("month").notNull(), // "2026-11"
    closedAt: at("closed_at"),
    /** Who closed it; null when the worker closed it on the 1st. */
    closedBy: uuid("closed_by").references(() => users.id, { onDelete: "set null" }),
    reopenedAt: at("reopened_at"),
    reopenedBy: uuid("reopened_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.month] }), tenantRls()],
);

/**
 * What each run of a closed month is charged to, as it was when the month closed. Names are copied
 * so a rename or a deleted team doesn't change the report. `run_id` and `team_id` have no foreign
 * key: deleting a run or a team must not change what was charged.
 */
export const chargebackRuns = pgTable(
  "chargeback_runs",
  {
    organizationId: tenantId(),
    month: text("month").notNull(),
    runId: uuid("run_id").notNull(),
    teamId: uuid("team_id"),
    teamName: text("team_name"),
    unitId: uuid("unit_id"),
    unitName: text("unit_name"),
    costCentre: text("cost_centre"),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.month, t.runId] }), tenantRls()],
);
export const PR_REVIEW_STATES = ["open", "approved", "changes_requested", "merged", "closed"] as const;

/** A fix round: how many blocking findings the agent got and, once it is over, how many were fixed and how many are left. */
export type AiFixRound = { findings: number; fixed?: number; left?: number };

/**
 * Pull requests agents opened, for the review inbox. The worker writes a row when a run
 * opens a PR (with its size, files and code owners), routes it to a reviewer, and keeps
 * its state in step with GitHub.
 */
export const pullRequests = pgTable(
  "pull_requests",
  {
    id: id(),
    organizationId: tenantId(),
    runId: uuid("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    repo: text("repo").notNull(),
    number: integer("number").notNull(),
    url: text("url").notNull(),
    title: text("title").notNull(),
    base: text("base").notNull(),
    head: text("head").notNull(),
    headSha: text("head_sha"),
    additions: integer("additions").notNull().default(0),
    deletions: integer("deletions").notNull().default(0),
    files: jsonb("files").$type<string[]>().notNull().default([]),
    /** Position in its run's PR stack, 1-based; single PRs are 1 of 1. */
    stackPosition: integer("stack_position").notNull().default(1),
    stackTotal: integer("stack_total").notNull().default(1),
    /** Who handed the work off: the author of record, never their own reviewer. */
    authorId: uuid("author_id").references(() => users.id, { onDelete: "set null" }),
    reviewerId: uuid("reviewer_id").references(() => users.id, { onDelete: "set null" }),
    /** Why it went to the reviewer (RouteReason in @gustwork/core). */
    routing: jsonb("routing").$type<{ kind: string; [k: string]: unknown }>().notNull().default({ kind: "none" }),
    /** Owners from CODEOWNERS (OwnerShare[] in @gustwork/core), kept so the PR can be re-routed. */
    owners: jsonb("owners").$type<{ owner: string; files: number; pattern: string }[]>().notNull().default([]),
    /** Who to ask for a review on the code host: the repository's configured reviewers, or else the code owners. */
    reviewers: jsonb("reviewers").$type<string[]>().notNull().default([]),
    /** When they were asked: as the PR opened ready, or once the worker saw it leave draft. Null: not asked yet. */
    reviewersRequestedAt: timestamp("reviewers_requested_at", { withTimezone: true }),
    /** Whether the code host holds it as a draft, as the worker last saw it. Null: not known yet, or the host can't say. */
    draft: boolean("draft"),
    /** "Mark ready for review" was pressed and the worker hasn't carried it out yet (gustwork#204). Null: nothing asked. */
    readyRequestedAt: timestamp("ready_requested_at", { withTimezone: true }),
    /** Who pressed it: the actor of the audit event once the host has done it. */
    readyRequestedBy: uuid("ready_requested_by").references(() => users.id, { onDelete: "set null" }),
    /** Why the host refused the last request, shown next to the button. Null once one works. */
    readyError: text("ready_error"),
    state: text("state", { enum: PR_REVIEW_STATES }).notNull().default("open"),
    /** Head commit of the latest approval: a later push means "Re-review". */
    approvedSha: text("approved_sha"),
    /** The code host says this open PR conflicts with `base`: it can't merge until someone resolves it on the branch. */
    conflicting: boolean("conflicting").notNull().default(false),
    /** How many findings the AI review has, nits left out. Null: not posted yet, or posted incomplete, when `aiReview` is set (`aiReviewIncomplete` in @gustwork/core). */
    aiFindings: integer("ai_findings"),
    aiBlocking: integer("ai_blocking"),
    aiReview: text("ai_review"),
    /** The run's one attempt at that review's blocking findings (gustwork#16). Null: none, or a later review came after it. */
    aiFixRound: jsonb("ai_fix_round").$type<AiFixRound>(),
    snoozedUntil: timestamp("snoozed_until", { withTimezone: true }),
    firstReviewedAt: timestamp("first_reviewed_at", { withTimezone: true }),
    /** Last GitHub sync failure, shown on the inbox; null when the last sync worked. */
    syncError: text("sync_error"),
    syncedAt: timestamp("synced_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    /** From GitHub's pull_request webhook when it is merged; deploys are matched to runs by it (docs/deploys.md). */
    mergeSha: text("merge_sha"),
    mergedAt: timestamp("merged_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("pull_requests_org_repo_number").on(t.organizationId, t.repo, t.number), index("pull_requests_merge_sha").on(t.mergeSha), tenantRls()],
);

/**
 * Deploys reported by the team's deploy system: GitHub deployment statuses or POST
 * /api/v1/deployments. Every deploy of a repo that has a workspace is kept, matched or not:
 * unmatched ones are the "human PRs" side of the deploy rates. One row per deploy; later
 * statuses update it and are appended to `history`, unless they repeat the last one. Gustwork never deploys anything itself.
 */
export const deployments = pgTable(
  "deployments",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    source: text("source", { enum: ["github", "gitlab", "api"] }).notNull(),
    /** The deploy system's id (GitHub deployment id, or the API's `id`); "" when it sent none. */
    externalId: text("external_id").notNull().default(""),
    repo: text("repo").notNull(),
    sha: text("sha").notNull(),
    environment: text("environment").notNull(),
    status: text("status", { enum: DEPLOY_STATUSES }).notNull(),
    url: text("url"),
    logUrl: text("log_url"),
    description: text("description"),
    history: jsonb("history").$type<{ status: DeployStatus; at: string; description: string | null }[]>().notNull().default([]),
    pullRequestId: uuid("pull_request_id").references(() => pullRequests.id, { onDelete: "set null" }),
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    /** "Investigate with an agent" was started for this deploy: it stops waiting on anyone in My work. */
    investigatedAt: timestamp("investigated_at", { withTimezone: true }),
    investigatedBy: uuid("investigated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("deployments_identity").on(t.organizationId, t.source, t.repo, t.environment, t.sha, t.externalId),
    index("deployments_run").on(t.runId),
    index("deployments_repo_time").on(t.repo, t.updatedAt.desc()),
  tenantRls()],
);

// ── Reviewers and evals (docs/evals.md) ─────────────────────────────────────

/**
 * Saved versions of a reviewer prompt. `reviewer` is the preset's name, the file
 * name in prompts/reviewers/. That file is the built-in version and has no row.
 */
export const reviewerVersions = pgTable(
  "reviewer_versions",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    reviewer: text("reviewer").notNull(),
    version: integer("version").notNull(),
    prompt: text("prompt").notNull(),
    note: text("note").notNull().default(""),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("reviewer_versions_org_reviewer_version").on(t.organizationId, t.reviewer, t.version), tenantRls()],
);

/**
 * A reviewer saved in Gustwork rather than a file in prompts/reviewers/ (gustwork#220). Its prompts are
 * `reviewer_versions` rows under its name, and the live one is in `reviewer_live`, as for presets.
 * Owned by a business unit, it is managed by that unit's admins and offered only in its workspaces.
 */
export const customReviewers = pgTable(
  "custom_reviewers",
  {
    id: id(),
    organizationId: tenantId(),
    /** Like a preset's file name, and never the same as one. */
    name: text("name").notNull(),
    /** The business unit that owns it; null for the organization's. */
    unitId: uuid("unit_id").references(() => businessUnits.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("custom_reviewers_org_name").on(t.organizationId, t.name), tenantRls()],
);

/** The promoted version of a reviewer: the prompt real reviews use. No row, or a null version, means the built-in file. */
export const reviewerLive = pgTable(
  "reviewer_live",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    reviewer: text("reviewer").notNull(),
    versionId: uuid("version_id").references(() => reviewerVersions.id, { onDelete: "set null" }),
    promotedBy: uuid("promoted_by").references(() => users.id, { onDelete: "set null" }),
    promotedAt: timestamp("promoted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.reviewer] }), tenantRls()],
);

/** A set of past pull requests reviewers are scored against. */
export const evalSets = pgTable("eval_sets", {
  id: id(),
  organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  createdAt: createdAt(),
}, () => [tenantRls()]);

export interface EvalCulprit {
  path: string;
  startLine: number;
  endLine: number;
  note: string;
}

/**
 * One past pull request in an eval set. The worker imports its diff once, at the
 * PR's own head commit, so every eval replays exactly what a reviewer would have seen.
 */
export const evalCases = pgTable(
  "eval_cases",
  {
    id: id(),
    organizationId: tenantId(),
    evalSetId: uuid("eval_set_id").notNull().references(() => evalSets.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    prNumber: integer("pr_number").notNull(),
    /** incident: caused a problem, has a culprit. clean: measures noise. */
    type: text("type", { enum: ["incident", "clean"] }).notNull(),
    incidentUrl: text("incident_url"),
    /** importing: waiting for the worker to fetch the PR. */
    status: text("status", { enum: ["importing", "ready", "failed"] }).notNull().default("importing"),
    error: text("error"),
    title: text("title"),
    prUrl: text("pr_url"),
    headSha: text("head_sha"),
    diff: text("diff"),
    culprit: jsonb("culprit").$type<EvalCulprit>(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("eval_cases_set_workspace_pr").on(t.evalSetId, t.workspaceId, t.prNumber), tenantRls()],
);

/** A prompt as it was when the eval started, so later edits and promotions don't change old results. */
export interface EvalRunVersion {
  /** "builtin" or a reviewer_versions id. */
  key: string;
  label: string;
  prompt: string;
}

/** One eval: up to three versions of one reviewer replayed over an eval set. The first version is the baseline. */
export const evalRuns = pgTable("eval_runs", {
  id: id(),
  organizationId: tenantId(),
  evalSetId: uuid("eval_set_id").notNull().references(() => evalSets.id, { onDelete: "cascade" }),
  reviewer: text("reviewer").notNull(),
  versions: jsonb("versions").$type<EvalRunVersion[]>().notNull(),
  providerId: uuid("provider_id").references(() => providers.id, { onDelete: "set null" }),
  model: text("model").notNull(),
  status: text("status", { enum: ["queued", "running", "finished", "failed"] }).notNull().default("queued"),
  error: text("error"),
  /** Reviews to do (PRs times versions) and reviews done, for "Replaying 31 of 48". */
  total: integer("total").notNull().default(0),
  done: integer("done").notNull().default(0),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
}, () => [tenantRls()]);

export interface EvalComment {
  path: string;
  line: number | null;
  quote: string;
  severity: string;
  body: string;
  near: boolean;
  judged: boolean | null;
  label?: "catch" | "valid" | "noise" | null;
}

/** What one version said about one PR. Outcomes are computed from the comments (outcomeOf in @gustwork/core). */
export const evalResults = pgTable(
  "eval_results",
  {
    id: id(),
    organizationId: tenantId(),
    evalRunId: uuid("eval_run_id").notNull().references(() => evalRuns.id, { onDelete: "cascade" }),
    evalCaseId: uuid("eval_case_id").notNull().references(() => evalCases.id, { onDelete: "cascade" }),
    versionKey: text("version_key").notNull(),
    status: text("status", { enum: ["ok", "error"] }).notNull(),
    error: text("error"),
    comments: jsonb("comments").$type<EvalComment[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("eval_results_run_case_version").on(t.evalRunId, t.evalCaseId, t.versionKey), tenantRls()],
);

// ── Slack and the CLI (docs/integrations.md) ───────────────────────────────

/** A Slack channel mapped to the workspace that sessions started there run in. */
export const slackChannels = pgTable("slack_channels", {
  organizationId: tenantId(),
  channelId: text("channel_id").notNull(),
  name: text("name").notNull(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  /** What a plain mention or `:gustwork:` starts. `implement` and `:gustwork-ship:` always implement. */
  defaultMode: text("default_mode", { enum: ["plan", "implement"] }).notNull().default("plan"),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.organizationId, t.channelId] }), tenantRls()]);

/**
 * A Slack thread that started a session. Gustwork keeps one status message in it, edited
 * in place, and posts a new reply only when a person must act.
 */
export const slackThreads = pgTable(
  "slack_threads",
  {
    id: id(),
    organizationId: tenantId(),
    channelId: text("channel_id").notNull(),
    threadTs: text("thread_ts").notNull(),
    /**
     * Null for a moment: a start claims the thread (this row) before it makes the session, so two
     * starts in the same second make one session. The start that lost becomes a follow-up.
     */
    sessionId: uuid("session_id").references(() => sessions.id, { onDelete: "cascade" }),
    /** The status message Gustwork edits in place. */
    statusTs: text("status_ts"),
    startedBy: uuid("started_by").references(() => users.id, { onDelete: "set null" }),
    startedBySlackId: text("started_by_slack_id").notNull(),
    /** The last question already posted to the thread, so each is posted once. */
    lastQuestionId: uuid("last_question_id"),
    /** Secrets or customer data were removed from the thread before the agent read it. */
    redacted: boolean("redacted").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("slack_threads_org_channel_ts").on(t.organizationId, t.channelId, t.threadTs), tenantRls()],
);

// ── Linear and Jira (docs/issue-trackers.md) ────────────────────────────────

/** Workflow states Gustwork moves an issue to, by name. A missing name leaves the issue where it is. */
export interface TrackerStatuses {
  /** When a run for the issue starts. */
  in_progress?: string;
  /** When a run opens pull requests. */
  in_review?: string;
  /** When the last of those pull requests merges. */
  done?: string;
}

/**
 * A Linear team or Jira project mapped to the workspace (and so the repository) its issues
 * start work in. Issues in unmapped teams and projects get a comment saying how to map them.
 */
export const trackerProjects = pgTable(
  "tracker_projects",
  {
    organizationId: tenantId(),
    tracker: text("tracker", { enum: ["linear", "jira"] }).notNull(),
    /** The Linear team key ("ENG") or Jira project key ("PAY"), upper case. */
    project: text("project").notNull(),
    workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    statuses: jsonb("statuses").$type<TrackerStatuses>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.tracker, t.project] }), tenantRls()],
);

/** API tokens for the `gustwork` CLI. Only a SHA-256 hash is stored; the token is shown once. */
export const apiTokens = pgTable("api_tokens", {
  id: id(),
  organizationId: tenantId(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: createdAt(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  /**
   * Refused from then on. Null: a token made before tokens expired, which works until the
   * organization's `legacy_tokens_until` (when set).
   */
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  /** What the token may do ("read", "write", "admin": apps/web/lib/token-scopes.ts). Null: an older token, which may do everything its person's role allows. */
  scopes: text("scopes").array(),
}, () => [tenantRls()]);

/**
 * A non-human identity for CI and deploy systems (docs/integrations.md, "Service accounts"). It never
 * signs in, takes no seat and is no person: it can only call the /api/v1 routes its `scopes` name.
 * It belongs to a team; when that team is deleted (`owner_team_id` set null) it stops working.
 */
export const serviceAccounts = pgTable("service_accounts", {
  id: id(),
  organizationId: tenantId(),
  name: text("name").notNull(),
  ownerTeamId: uuid("owner_team_id").references(() => teams.id, { onDelete: "set null" }),
  /** lib/service-accounts.ts SERVICE_SCOPES, e.g. "deployments:write". */
  scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  /** Set by Disable, and when its owner team is deleted. */
  disabledAt: timestamp("disabled_at", { withTimezone: true }),
}, () => [tenantRls()]);

/** A service account's tokens ("gustwork_svc_..."). Every one expires; rotation shortens the old one's expiry. */
export const serviceAccountTokens = pgTable("service_account_tokens", {
  id: id(),
  organizationId: tenantId(),
  serviceAccountId: uuid("service_account_id").notNull().references(() => serviceAccounts.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  /** Workspace ids the token is limited to; null means every workspace. */
  workspaceIds: uuid("workspace_ids").array(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  /** The token a rotation issued to replace this one. */
  replacedBy: uuid("replaced_by"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (t) => [index("service_account_tokens_account").on(t.serviceAccountId), tenantRls()]);

/** `gustwork login`: a device code the CLI polls while its user approves it in the browser. */
export const deviceCodes = pgTable("device_codes", {
  id: id(),
  organizationId: tenantId(),
  deviceCodeHash: text("device_code_hash").notNull().unique(),
  userCode: text("user_code").notNull().unique(),
  clientName: text("client_name").notNull().default("gustwork CLI"),
  status: text("status", { enum: ["pending", "approved", "denied", "consumed"] }).notNull().default("pending"),
  /** Chosen when the login is approved: what the token may do, and for how many days. */
  scopes: text("scopes").array(),
  tokenDays: integer("token_days"),
  userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
}, () => [tenantRls()]);

/**
 * Coverage maps for test selection (docs/test-selection.md): which files each test touched, for
 * one repository at one commit. Built by the nightly `map-tests` run or uploaded from the team's CI.
 * Keyed by repository, not workspace, so workspaces on the same repository share them.
 */
export const testMaps = pgTable(
  "test_maps",
  {
    id: id(),
    organizationId: tenantId(),
    repo: text("repo").notNull(), // "owner/name"
    commit: text("commit").notNull(),
    source: text("source", { enum: ["job", "upload"] }).notNull(),
    map: jsonb("map").$type<TestMap>().notNull(),
    tests: integer("tests").notNull(),
    files: integer("files").notNull(),
    /** The `map-tests` run that built it. */
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    /** Who uploaded it. */
    uploadedBy: uuid("uploaded_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("test_maps_org_repo_commit").on(t.organizationId, t.repo, t.commit), index("test_maps_repo_created").on(t.repo, t.createdAt), tenantRls()],
);

/**
 * Readiness reports (docs/readiness.md), one row per computation so trends can
 * be shown later. The worker writes them daily and on demand; the web app shows the latest.
 */
export const readinessReports = pgTable("readiness_reports", {
  id: id(),
  organizationId: tenantId(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  /** A `ReadinessReport` from @gustwork/core (this package doesn't depend on core). */
  report: jsonb("report").$type<Record<string, unknown>>().notNull(),
  createdAt: createdAt(),
}, () => [tenantRls()]);

/**
 * Gustwork's GitHub App, created from the setup checklist with GitHub's manifest flow.
 * One per organization. Secrets are AES-256-GCM (crypto.ts); the worker reads this row
 * for every run, so connecting GitHub needs no restart. GITHUB_APP_ID in the environment
 * still wins when set.
 */
export const githubApps = pgTable("github_apps", {
  id: id(),
  organizationId: uuid("organization_id").notNull().unique().references(() => organizations.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  /** The App's page on GitHub, e.g. https://github.com/apps/gustwork-1a2b. */
  htmlUrl: text("html_url").notNull(),
  /** The user or organization that owns the App. */
  owner: text("owner").notNull(),
  /** https://github.com, or a GitHub Enterprise Server URL. */
  webUrl: text("web_url").notNull(),
  apiUrl: text("api_url").notNull(),
  clientId: text("client_id"),
  clientSecretEnc: text("client_secret_enc"),
  privateKeyEnc: text("private_key_enc").notNull(),
  webhookSecretEnc: text("webhook_secret_enc"),
  /** How far polling GitHub got (HALL-148), for an App created without a webhook. Null: never polled. */
  polledUntil: timestamp("polled_until", { withTimezone: true }),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, () => [tenantRls()]);

/**
 * How an organization reaches GitLab (docs/code-hosts.md): one access token, stored encrypted.
 * An organization uses one code host: this, or a GitHub App (`github_apps`).
 */
export const gitlabConnections = pgTable("gitlab_connections", {
  id: id(),
  organizationId: uuid("organization_id").notNull().unique().references(() => organizations.id, { onDelete: "cascade" }),
  /**
   * The part of the code host this connection serves (HALL-128): a GitLab group path, a Bitbucket
   * workspace or workspace/project, or an Azure DevOps project. Empty: every repository, the fallback.
   * Not read yet: this release still uses one connection per host (docs/code-hosts.md).
   */
  scopePath: text("scope_path").notNull().default(""),
  /** https://gitlab.com, or a self-managed address. */
  webUrl: text("web_url").notNull(),
  /** The account the token posts as: a bot user, for a group or project access token. */
  username: text("username").notNull(),
  tokenEnc: text("token_enc").notNull(),
  /** When GitLab says the token expires, so setup can warn before runs start failing. */
  tokenExpiresAt: date("token_expires_at"),
  /** What GitLab sends in X-Gitlab-Token. Gustwork makes it up and sets it on each project's webhook. */
  webhookSecretEnc: text("webhook_secret_enc").notNull(),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("gitlab_connections_org_scope").on(t.organizationId, t.scopePath), tenantRls()]);

/**
 * How an organization reaches Bitbucket (docs/code-hosts.md): Bitbucket Cloud with a workspace,
 * project or repository access token, or Bitbucket Data Center with an HTTP access token, stored
 * encrypted. Which of the two it is follows from `webUrl`. An organization uses one code host.
 */
export const bitbucketConnections = pgTable("bitbucket_connections", {
  id: id(),
  organizationId: uuid("organization_id").notNull().unique().references(() => organizations.id, { onDelete: "cascade" }),
  /**
   * The part of the code host this connection serves (HALL-128): a GitLab group path, a Bitbucket
   * workspace or workspace/project, or an Azure DevOps project. Empty: every repository, the fallback.
   * Not read yet: this release still uses one connection per host (docs/code-hosts.md).
   */
  scopePath: text("scope_path").notNull().default(""),
  /** https://bitbucket.org for Cloud, or a Data Center address. */
  webUrl: text("web_url").notNull(),
  /** The account the token acts as, as Bitbucket named it when it was connected. */
  username: text("username").notNull(),
  tokenEnc: text("token_enc").notNull(),
  /** When the token expires, as the owner entered it when connecting (Bitbucket doesn't say). Null: unknown, or it never expires. */
  tokenExpiresAt: date("token_expires_at"),
  /** The secret webhook deliveries are signed with (X-Hub-Signature). Gustwork makes it up and sets it on each repository's webhook. */
  webhookSecretEnc: text("webhook_secret_enc").notNull(),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("bitbucket_connections_org_scope").on(t.organizationId, t.scopePath), tenantRls()]);

/**
 * How an organization reaches Azure DevOps (docs/code-hosts.md): a service principal, a managed
 * identity or a personal access token, with its secret stored encrypted. An organization uses one
 * code host: this, GitLab (`gitlab_connections`), Bitbucket (`bitbucket_connections`) or a GitHub App (`github_apps`).
 */
export const azureDevOpsConnections = pgTable("azure_devops_connections", {
  id: id(),
  organizationId: uuid("organization_id").notNull().unique().references(() => organizations.id, { onDelete: "cascade" }),
  /**
   * The part of the code host this connection serves (HALL-128): a GitLab group path, a Bitbucket
   * workspace or workspace/project, or an Azure DevOps project. Empty: every repository, the fallback.
   * Not read yet: this release still uses one connection per host (docs/code-hosts.md).
   */
  scopePath: text("scope_path").notNull().default(""),
  /** https://dev.azure.com, or Azure DevOps Server's address. */
  webUrl: text("web_url").notNull(),
  /** The Azure DevOps organization (on a server, the collection) whose repositories Gustwork works on. */
  organization: text("organization").notNull(),
  authKind: text("auth_kind", { enum: ["service-principal", "managed-identity", "pat"] }).notNull(),
  /** Microsoft Entra tenant, for a service principal. */
  tenantId: text("tenant_id"),
  /** The app registration's client id, or a user-assigned managed identity's. */
  clientId: text("client_id"),
  /** The client secret or the personal access token; null for a managed identity. */
  secretEnc: text("secret_enc"),
  /** When the client secret or personal access token expires, as the owner entered it when connecting. Null: unknown, or a managed identity. */
  secretExpiresAt: date("secret_expires_at"),
  /** Who Gustwork signs in as, from Azure DevOps when it was connected. */
  username: text("username").notNull(),
  /** The password of the basic authentication Gustwork's service hook subscriptions send. */
  webhookSecretEnc: text("webhook_secret_enc").notNull(),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("azure_devops_connections_org_scope").on(t.organizationId, t.scopePath), tenantRls()]);

/**
 * Code host credential expiry alerts already sent (gustwork#209): one row per credential (host
 * and expiry date) and level (30, 14 or 3 days ahead), so each level reaches owners once, even
 * with several workers. A replaced credential has a new expiry date and alerts afresh.
 */
export const credentialExpiryAlerts = pgTable(
  "credential_expiry_alerts",
  {
    organizationId: tenantId(),
    /** "gitlab", "bitbucket" or "azure-devops". */
    host: text("host").notNull(),
    expiresOn: date("expires_on").notNull(),
    days: integer("days").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.host, t.expiresOn, t.days] }), tenantRls()],
);

/**
 * Per-organization setup progress. Whether a step is done is always verified from live
 * data; `completedAt` records when Gustwork first saw it done (for the audit log and the
 * time from first boot to first PR). `skippedAt` is set when someone skips the step.
 */
export const setupSteps = pgTable(
  "setup_steps",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    step: text("step").notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    skippedAt: timestamp("skipped_at", { withTimezone: true }),
    skippedBy: uuid("skipped_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.step] }), tenantRls()],
);

export type SystemCheckStatus = "ok" | "warn" | "fail" | "skip";

/** One line of a `gustwork doctor` report. `fix` says what to do when the status is not "ok". */
export interface SystemCheck {
  id: string;
  title: string;
  status: SystemCheckStatus;
  detail: string;
  fix?: string;
  /** The "models" check: the providers that failed, for the setup checklist. Absent in reports written before it existed. */
  failedProviders?: { id: string; problem: string }[];
}

/**
 * Results of `gustwork doctor` (docs/install.md). A worker writes one row each time it runs the
 * checks (it can reach Docker and the egress proxy; the web app can't) and Admin → System
 * shows the latest. Install-wide, like `sandbox_workers`.
 */
export const systemReports = pgTable("system_reports", {
  id: id(),
  checks: jsonb("checks").$type<SystemCheck[]>().notNull(),
  createdAt: createdAt(),
});

/*
 * Hosted limits and metering (docs/hosted.md section 4, HALL-52). Off on a self-hosted install:
 * nothing reads these tables there and nothing writes usage_events.
 */

/**
 * What a hosted plan allows. Install-wide: the operator's catalogue, read by every organization
 * and written only by the operator (gustwork_app may only read it, migration 0014). Null: no limit.
 * `sandboxHoursPeriod` says what `sandboxHours` counts: per calendar month (UTC), or the whole
 * trial (a fixed allowance that does not renew).
 */
export const billingPlans = pgTable("billing_plans", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  concurrentRuns: integer("concurrent_runs"),
  sandboxHours: integer("sandbox_hours"),
  sandboxHoursPeriod: text("sandbox_hours_period", { enum: ["month", "trial"] }).notNull().default("month"),
  /** Snapshots plus code and docs indexes, in GB (10^9 bytes). */
  storageGb: integer("storage_gb"),
  codeSearchRepos: integer("code_search_repos"),
  seats: integer("seats"),
  createdAt: createdAt(),
});

/**
 * An organization's plan, and the operator's overrides of its limits (null: the plan's value).
 * No row: the trial plan. Read-only for gustwork_app, so no bug in a customer-facing action can
 * raise an organization's own limits; the operator writes it with the system role.
 */
export const organizationPlans = pgTable(
  "organization_plans",
  {
    organizationId: tenantId().primaryKey(),
    planId: text("plan_id").notNull().references(() => billingPlans.id),
    concurrentRuns: integer("concurrent_runs"),
    sandboxHours: integer("sandbox_hours"),
    storageGb: integer("storage_gb"),
    codeSearchRepos: integer("code_search_repos"),
    seats: integer("seats"),
    note: text("note").notNull().default(""),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  () => [tenantRls()],
);

export const USAGE_KINDS = ["sandbox_seconds", "storage_bytes", "seats"] as const;
export type UsageKind = (typeof USAGE_KINDS)[number];

/**
 * What is billed, append-only (a trigger refuses updates, and deletes unless the organization is
 * gone). `sandbox_seconds` is one row per run attempt, written when the attempt ends; the other
 * kinds are daily samples (`sampled_on`), at most one per organization, kind and day.
 * `run_id` has no foreign key: deleting a run must not change what was billed.
 */
export const usageEvents = pgTable(
  "usage_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    organizationId: tenantId(),
    kind: text("kind", { enum: USAGE_KINDS }).notNull(),
    quantity: numeric("quantity", { precision: 20, scale: 3 }).notNull(),
    runId: uuid("run_id"),
    sampledOn: date("sampled_on"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("usage_events_sample").on(t.organizationId, t.kind, t.sampledOn),
    index("usage_events_org_time").on(t.organizationId, t.createdAt),
    tenantRls(),
  ],
);

/** Which days' totals went to the billing provider, so each is sent once. Written by the worker's system handle. */
export const billingReports = pgTable(
  "billing_reports",
  {
    organizationId: tenantId(),
    day: date("day").notNull(),
    totals: jsonb("totals").$type<Record<string, number>>().notNull(),
    provider: text("provider").notNull(),
    sentAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.day] }), tenantRls()],
);

/**
 * Webhook deliveries already handled (HALL-95), so a delivery a host sends again (a retry after a
 * timeout, an admin's "Redeliver") starts nothing twice. `delivery_id` is the host's own id for the
 * delivery where it sends one that stays the same on a retry, else a hash of the event name and
 * body. Install-level: a delivery is recorded before its organization is known. A row is written
 * when handling starts (`received_at`) and gets `handled_at` once it finished and did something;
 * one without it is a delivery in flight, or one whose handling died, and can be claimed again
 * after two minutes. Rows are kept a week (`pruneDeliveries`).
 */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    host: text("host").notNull(),
    deliveryId: text("delivery_id").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    handledAt: timestamp("handled_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.host, t.deliveryId] }), index("webhook_deliveries_received").on(t.receivedAt)],
);
