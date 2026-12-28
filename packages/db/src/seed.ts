/**
 * Demo data for local development and screenshots: one workspace, a session
 * with a reviewed plan, and runs in every state. Run with `pnpm db:seed`.
 * Refuses to run against a database that already has workspaces.
 */
import { count, eq } from "drizzle-orm";
import { encryptSecret } from "./crypto";
import { createDb } from "./index";
import { readFileSync } from "node:fs";
import { comments, environments, messages, notifications, organizations, planReviews, planVersions, plans, providers, pullRequests, roles, runEvents, runs, sessions, stackItems, teamMembers, teams, users, workspaceBlueprints, workspaces } from "./schema";

const db = createDb();
const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(workspaces);
if (n > 0) {
  console.log("Database already has workspaces; not seeding.");
  process.exit(0);
}

/** Not a real key; the seeded provider fails with 401 until you replace it. */
const DEMO_API_KEY = "sk-ant-demo-not-a-real-key";

const min = (m: number) => new Date(Date.now() - m * 60_000);

// People: one per built-in role, plus a custom role and a team with a lead (docs/permissions.md).
// Seeded installs skip first-run setup; sign in as Sam with `pnpm gustwork auth link sam@acme.com`.
let [org] = await db.select().from(organizations).limit(1);
org ??= (await db.insert(organizations).values({ name: "Acme" }).returning())[0]!;
if (!org.setupCompletedAt) [org] = await db.update(organizations).set({ setupCompletedAt: new Date() }).where(eq(organizations.id, org.id)).returning();
if (!org) throw new Error("no organization");
const [releaseManager] = await db
  .insert(roles)
  .values({ organizationId: org.id, name: "Release manager", description: "Hands off approved plans and cancels any run. Can't change settings.", basedOn: "viewer", permissions: ["view_workspaces", "comment", "start_sessions", "hand_off", "cancel_runs", "cancel_any_run"] })
  .onConflictDoNothing()
  .returning();
const person = (name: string, email: string, role: string) => ({ organizationId: org.id, name, email, role });
const people = await db
  .insert(users)
  .values([
    person("Sam Lee", "sam@acme.com", "owner"),
    person("Priya Nair", "priya@acme.com", "admin"),
    person("Ana Ruiz", "ana@acme.com", "member"),
    person("Ben Okafor", "ben@acme.com", "member"),
    person("Chris Contractor", "chris@contractor.dev", "viewer"),
    ...(releaseManager ? [person("Dana Kim", "dana@acme.com", releaseManager.id)] : []),
  ])
  .onConflictDoNothing()
  .returning();
const byName = (n: string) => people.find((p) => p.name === n)?.id ?? null;
const [payments] = await db.insert(teams).values({ organizationId: org.id, name: "Payments" }).onConflictDoNothing().returning();
if (payments && byName("Ana Ruiz") && byName("Ben Okafor")) {
  await db.insert(teamMembers).values([
    { teamId: payments.id, userId: byName("Ana Ruiz")!, lead: true },
    { teamId: payments.id, userId: byName("Ben Okafor")! },
  ]);
}
const ana = byName("Ana Ruiz");
const ben = byName("Ben Okafor");

const [provider] = await db
  .insert(providers)
  .values({
    name: "Anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    models: ["claude-sonnet-5-5", "claude-opus-5-5"],
    // A fake key, so backup and restore tests have an encrypted secret to check (docs/backup-and-restore.md).
    apiKeyEnc: process.env.GUSTWORK_SECRET_KEY ? encryptSecret(DEMO_API_KEY) : null,
  })
  .returning();
const [env] = await db
  .insert(environments)
  .values([
    { name: "default", image: "gustwork-sandbox:local", description: "Node 24, Python 3, Claude Code and Codex CLI", isDefault: true },
    { name: "ruby-3-4", image: "registry.internal/gustwork/ruby:3.4", description: "Ruby 3.4, Bundler cache, Postgres client" },
  ])
  .returning();
// Payments API belongs to the Payments team; Dashboard has no team yet, so only admins see it.
const [ws] = await db.insert(workspaces).values({ name: "Payments API", repo: "acme/payments-api", baseBranch: "main", teamId: payments?.id ?? null, createdBy: byName("Sam Lee") }).returning();
await db.insert(workspaces).values({ name: "Dashboard", repo: "acme/dashboard", baseBranch: "main", createdBy: byName("Sam Lee") });

// Team blueprints as a worker would have synced them from .gustwork/blueprints/: one valid, one with a mistake.
const example = readFileSync(new URL("../../../docs/blueprint-examples/upgrade-dependency.yaml", import.meta.url), "utf8");
await db.update(workspaces).set({ blueprintsSyncedAt: new Date() });
await db.insert(workspaceBlueprints).values([
  { workspaceId: ws!.id, path: ".gustwork/blueprints/upgrade-dependency.yaml", name: "upgrade-dependency", source: example },
  {
    workspaceId: ws!.id,
    path: ".gustwork/blueprints/rotate-keys.yaml",
    source: "name: rotate-keys\nuse: implement\nsteps:\n  - { id: sandbox, kind: provision }\n  - { id: rotate, kind: shell, cmd: bin/rotate }\n",
    problems: [{ line: 5, column: 25, message: "steps[1].kind: must be one of provision, clone, agent, docs, run, checks, push, open_pr, ci_loop, stack, restack, review" }],
  },
]);

const [s1] = await db.insert(sessions).values({ workspaceId: ws!.id, title: "Add SEPA payouts to bill payments", createdBy: ana, createdAt: min(42) }).returning();
const [, s3] = await db
  .insert(sessions)
  .values([
    { workspaceId: ws!.id, title: "How are webhook retries scheduled?", createdBy: ben, createdAt: min(60 * 5) },
    { workspaceId: ws!.id, title: "Remove the legacy refunds endpoint", createdBy: ana, createdAt: min(60 * 26) },
  ])
  .returning();

const plan1 = `# Bill payment payout methods

## Context
Bill payments will pay vendors, not collect pay-ins. Reuse Treasury's existing \`PayoutIntent\` to \`OutboundPayment\` path and add a capability-and-routing model instead of implementing SEPA as a one-off. First launch target: SEPA Credit for EUR recipients.

Existing building blocks: \`lib/payouts/payout_intent.rb\`, \`lib/payouts/network_resolver.rb\`.

## Approach
Add a payout-method resolver with a registration interface for method adapters. Each adapter provides validation, network resolution, quote inputs and verification requirements. The riskiest decision is where Verification of Payee lives; we keep it in the resolver so every future method can require it.

## PR stack
### PR 1 — Define the bill payout domain contract
- Product-neutral destination and method model: recipient, method id, country, currency, requested and resolved network
- Capability states: supported, unavailable, requires action, with stable error codes
- Tests for every unsupported country, currency and method combination

### PR 2 — Thread the selected method through creation and quoting
- Bill payment creation and quotes require a resolved method
- Quotes reuse existing fee utilities

### PR 3 — Add SEPA Verification of Payee
- Generic "recipient verification required" step before release
- Covers match, close match, no match and unavailable

## Open questions
- Do we block or warn on a close-match payee name?`;

const plan2 = plan1.replace("### PR 3 — Add SEPA Verification of Payee", "### PR 3 — Add SEPA Instant behind the same resolver\n- Instant as a second adapter, gated per country\n\n### PR 4 — Add SEPA Verification of Payee");

const [p] = await db.insert(plans).values({ sessionId: s1!.id, title: "Bill payment payout methods", status: "handed_off", createdAt: min(35) }).returning();
const [v1] = await db.insert(planVersions).values({ planId: p!.id, version: 1, content: plan1, createdBy: ana, createdAt: min(35) }).returning();
const [v2] = await db.insert(planVersions).values({ planId: p!.id, version: 2, content: plan2, createdBy: ana, createdAt: min(12) }).returning();
// Ben approved Version 1; Version 2 needs his review again.
if (ben) {
  await db.insert(planReviews).values([
    { planVersionId: v1!.id, reviewerId: ben, reviewerName: "Ben Okafor", state: "approved", requestedBy: ana, createdAt: min(30) },
    { planVersionId: v2!.id, reviewerId: ben, reviewerName: "Ben Okafor", state: "requested", requestedBy: ana, createdAt: min(10) },
  ]);
}
const sam = byName("Sam Lee");
await db.insert(comments).values([
  { planVersionId: v1!.id, quote: "First launch target: SEPA Credit for EUR recipients.", body: "Can we support SEPA Instant from day one?", resolved: true, resolvedBy: ana, resolvedAt: min(12), author: "Priya Nair", authorId: byName("Priya Nair"), createdAt: min(30) },
  { planVersionId: v2!.id, kind: "strike", quote: "Quotes reuse existing fee utilities", body: "", author: "Ben Okafor", authorId: ben, originVersion: 1, createdAt: min(25) },
]);
const [thread] = await db
  .insert(comments)
  .values({ planVersionId: v2!.id, quote: "Capability states: supported, unavailable, requires action", body: "Add an explicit state for countries we have not reviewed yet. @Sam Lee should that block launch in those countries?", mentions: sam ? [sam] : [], author: "Ben Okafor", authorId: ben, createdAt: min(10) })
  .returning();
await db.insert(comments).values([
  { planVersionId: v2!.id, parentId: thread!.id, quote: thread!.quote, body: "Agreed. I'd call it \"not reviewed\" and treat it like unavailable.", author: "Ana Ruiz", authorId: ana, createdAt: min(8) },
  { planVersionId: v2!.id, parentId: thread!.id, quote: thread!.quote, body: "Yes, block until compliance signs off.", author: "Sam Lee", authorId: sam, createdAt: min(6) },
]);
const threadHref = `/w/${ws!.id}/s/${s1!.id}?plan=${p!.id}&thread=${thread!.id}`;
// Inbox items, as @gustwork/notify records them (one row per person per session).
const inboxItem = (userId: string, event: string, tier: "needs_you" | "updates" | "fyi", latest: string, body: string, at: Date, readAt: Date | null = null) => ({
  userId,
  event,
  events: [event],
  tier,
  groupKey: `session:${s1!.id}`,
  workspaceId: ws!.id,
  sessionId: s1!.id,
  commentId: thread!.id,
  title: s1!.title,
  latest,
  body,
  href: threadHref,
  readAt,
  createdAt: at,
  updatedAt: at,
});
if (sam && ben) {
  await db.insert(notifications).values(inboxItem(sam, "mention", "updates", `Ben Okafor mentioned you on Version 2 of "${p!.title}"`, thread!.body, min(10), min(6)));
}
if (ben && ana) {
  await db.insert(notifications).values({ ...inboxItem(ben, "reply", "updates", `Ana Ruiz replied to your thread on Version 2 of "${p!.title}"`, "Agreed. I'd call it \"not reviewed\" and treat it like unavailable.", min(8)), actorId: ana });
}

const [research] = await db
  .insert(runs)
  .values({ workspaceId: ws!.id, sessionId: s1!.id, blueprint: "plan", status: "succeeded", inputs: {}, providerId: provider!.id, model: "claude-sonnet-5-5", harness: "auto", createdBy: ana, createdAt: min(41), startedAt: min(41), finishedAt: min(35) })
  .returning();
const [revise] = await db
  .insert(runs)
  .values({ workspaceId: ws!.id, sessionId: s1!.id, blueprint: "plan", status: "succeeded", inputs: {}, providerId: provider!.id, model: "claude-sonnet-5-5", harness: "auto", createdBy: ana, createdAt: min(20), startedAt: min(20), finishedAt: min(12) })
  .returning();
await db.insert(messages).values([
  { sessionId: s1!.id, role: "user", authorId: ana, content: "How does the Treasury payout flow handle multiple payment methods like SEPA? Then write a plan to add SEPA payouts to bill payments, as a stack of small PRs.", createdAt: min(42) },
  { sessionId: s1!.id, role: "assistant", kind: "plan", content: "Bill payment payout methods", runId: research!.id, planVersionId: v1!.id, meta: { added: plan1.split("\n").length }, createdAt: min(35) },
  { sessionId: s1!.id, role: "user", authorId: ana, content: "Revise the plan with 1 review note.", createdAt: min(20) },
  { sessionId: s1!.id, role: "assistant", kind: "plan", content: "Bill payment payout methods", runId: revise!.id, planVersionId: v2!.id, meta: { added: 5, removed: 1 }, createdAt: min(12) },
]);
const act = (runId: string, at: number, activity: Record<string, unknown>) => ({ runId, event: { type: "agent.activity", step: "write-plan", activity }, createdAt: min(at) });
await db.insert(runEvents).values([
  act(research!.id, 41, { kind: "text", text: "**Researching payout processes**\nI need to find the code and docs for sending Treasury payouts and how a payment method is chosen per recipient." }),
  act(research!.id, 41, { kind: "tool", tool: "mcp__sourcegraph__search", target: "PayoutIntent SEPA" }),
  act(research!.id, 40, { kind: "tool", tool: "Read", target: "lib/payouts/payout_intent.rb" }),
  act(research!.id, 40, { kind: "tool", tool: "Read", target: "lib/payouts/network_resolver.rb" }),
  act(research!.id, 39, { kind: "tool", tool: "Read", target: "docs/payouts/send-money.md" }),
  act(research!.id, 38, { kind: "text", text: "**Interpreting payout flow requirements**\nPayouts resolve a network from the recipient's chosen method. SEPA is already a network in `get_supported_networks`, so bill payments can reuse the resolver instead of adding a one-off path." }),
  act(research!.id, 37, { kind: "tool", tool: "Grep", target: "supported_networks" }),
  act(research!.id, 36, { kind: "text", text: "**Planning payout paths**\nI'll write a plan with a small PR stack and link the critical files." }),
  act(research!.id, 35, { kind: "tool", tool: "Write", target: ".gustwork/plan.md" }),
  act(revise!.id, 19, { kind: "text", text: "**Addressing review notes**\nThe reviewer asked for SEPA Instant from day one. I'll add it as a second adapter behind the same resolver, gated per country." }),
  act(revise!.id, 18, { kind: "tool", tool: "Read", target: "lib/payouts/network_resolver.rb" }),
  act(revise!.id, 13, { kind: "tool", tool: "Edit", target: ".gustwork/plan.md" }),
]);

const base = { workspaceId: ws!.id, providerId: provider!.id, environmentId: env!.id, inputs: {}, createdBy: ana };
const [impl] = await db
  .insert(runs)
  .values({ ...base, sessionId: s1!.id, planVersionId: v2!.id, blueprint: "implement-stack", status: "running", model: "claude-opus-5-5", harness: "claude-code", branch: "gustwork/bill-payment-payout-methods-a41c9e", createdAt: min(9), startedAt: min(9) })
  .returning();
const [stuck] = await db
  .insert(runs)
  .values({ ...base, blueprint: "implement-plan", status: "needs_human", model: "claude-sonnet-5-5", harness: "claude-code", branch: "gustwork/remove-legacy-refunds-77b210", prUrl: "https://github.com/acme/payments-api/pull/482", error: "CI still failing after 2 rounds:\n- unit (refunds): 2 failed\n  RefundsControllerTest#test_legacy_redirect", createdAt: min(60 * 3), startedAt: min(60 * 3), finishedAt: min(60 * 2) })
  .returning();
await db.insert(runs).values([
  { ...base, blueprint: "review-pr", status: "succeeded", model: "claude-sonnet-5-5", harness: "auto", branch: "refs/pull/479/head", createdAt: min(60 * 4), startedAt: min(60 * 4), finishedAt: min(60 * 4 - 2) },
  { ...base, createdBy: ben, blueprint: "review-pr", status: "queued", model: "claude-sonnet-5-5", harness: "auto", branch: "refs/pull/486/head", createdAt: min(1) },
  { ...base, blueprint: "research", status: "failed", model: "claude-sonnet-5-5", harness: "auto", error: "Couldn't reach the model provider: 401 invalid x-api-key", createdAt: min(60 * 5), startedAt: min(60 * 5), finishedAt: min(60 * 5) },
]);

await db.insert(messages).values({ sessionId: s1!.id, role: "assistant", content: "Handed off version 2 to an agent as a stack of pull requests on `gustwork/bill-payment-payout-methods-a41c9e`.", runId: impl!.id, createdAt: min(9.5) });
const [qRun] = await db
  .insert(runs)
  .values({ ...base, sessionId: s3!.id, blueprint: "implement-plan", status: "needs_human", model: "claude-sonnet-5-5", harness: "claude-code", branch: "gustwork/remove-legacy-refunds-1c2d3e", error: "The agent has a question", createdAt: min(60 * 25), startedAt: min(60 * 25), finishedAt: min(60 * 24) })
  .returning();
await db.insert(messages).values([
  { sessionId: s3!.id, role: "user", authorId: ben, content: "Remove the legacy /v1/refunds/legacy endpoint and its controller.", createdAt: min(60 * 26) },
  { sessionId: s3!.id, role: "assistant", kind: "question", content: "Three internal services still call `/v1/refunds/legacy` (billing-sync, reports, ops-console). Should I:\n\n1. remove the endpoint and update all three callers in this PR, or\n2. keep the endpoint returning `410 Gone` for 30 days and remove it later?", runId: qRun!.id, createdAt: min(60 * 24) },
]);
await db.insert(runEvents).values([
  { runId: qRun!.id, event: { type: "agent.activity", step: "implement", activity: { kind: "tool", tool: "Grep", target: "refunds/legacy" } }, createdAt: min(60 * 25) },
  { runId: qRun!.id, event: { type: "agent.activity", step: "implement", activity: { kind: "text", text: "Found three callers of the legacy endpoint in other services. Removing it would break them, so I need a decision before continuing." } }, createdAt: min(60 * 24) },
  { runId: impl!.id, event: { type: "agent.activity", step: "stack", activity: { kind: "text", text: "**Starting PR 1 of 4: the domain contract**\nAdding a product-neutral payout destination model and capability states." } }, createdAt: min(8) },
  { runId: impl!.id, event: { type: "agent.activity", step: "stack", activity: { kind: "tool", tool: "Read", target: "pay-server/lib/billing/bill_payment.rb" } }, createdAt: min(7) },
  { runId: impl!.id, event: { type: "agent.activity", step: "stack", activity: { kind: "tool", tool: "Edit", target: "pay-server/lib/billing/payout_destination.rb" } }, createdAt: min(5) },
  { runId: impl!.id, event: { type: "agent.activity", step: "stack", activity: { kind: "tool", tool: "Bash", target: "bin/test test/billing/payout_destination_test.rb" } }, createdAt: min(3) },
  { runId: impl!.id, event: { type: "step.started", step: "sandbox", kind: "provision" }, createdAt: min(9) },
  { runId: impl!.id, event: { type: "log", step: "sandbox", message: "sandbox 3f9a1c ready" }, createdAt: min(9) },
  { runId: impl!.id, event: { type: "step.finished", step: "sandbox", ok: true }, createdAt: min(9) },
  { runId: impl!.id, event: { type: "step.started", step: "checkout", kind: "clone" }, createdAt: min(9) },
  { runId: impl!.id, event: { type: "step.finished", step: "checkout", ok: true }, createdAt: min(8) },
  { runId: impl!.id, event: { type: "step.started", step: "stack", kind: "stack" }, createdAt: min(8) },
  { runId: impl!.id, event: { type: "log", step: "stack", message: "PR 1 of 4: The domain contract" }, createdAt: min(8) },
  { runId: stuck!.id, event: { type: "check.finished", step: "checks", phase: "autofix", name: "prettier", ok: true, durationMs: 840, attempt: 1 }, createdAt: min(60 * 3 - 18) },
  { runId: stuck!.id, event: { type: "check.finished", step: "checks", phase: "check", name: "lint", ok: true, durationMs: 1900, attempt: 1 }, createdAt: min(60 * 3 - 18) },
  { runId: stuck!.id, event: { type: "check.finished", step: "checks", phase: "check", name: "typecheck", ok: false, durationMs: 3400, attempt: 1, output: "src/refunds.ts(41,7): error TS2322: Type 'string' is not assignable to type 'Cents'." }, createdAt: min(60 * 3 - 18) },
  { runId: stuck!.id, event: { type: "check.finished", step: "checks", phase: "check", name: "typecheck", ok: true, durationMs: 3100, attempt: 2 }, createdAt: min(60 * 3 - 17) },
  {
    runId: stuck!.id,
    event: {
      type: "tests.finished",
      step: "checks",
      attempt: 2,
      ran: "selected",
      by: "coverage map",
      count: 3,
      total: 4120,
      note: "coverage map from 9f2c1ab, 4 commits behind the base",
      files: [
        { path: "src/refunds.test.ts", why: "covers src/refunds.ts" },
        { path: "src/ledger/balance.test.ts", why: "covers src/refunds.ts, src/money.ts" },
        { path: "test/api/refunds.e2e.test.ts", why: "changed in this run" },
      ],
      ok: true,
      durationMs: 12_400,
    },
    createdAt: min(60 * 3 - 17),
  },
  { runId: stuck!.id, event: { type: "pr.opened", number: 482, url: "https://github.com/acme/payments-api/pull/482" }, createdAt: min(60 * 3 - 20) },
  { runId: stuck!.id, event: { type: "log", step: "ci", message: "CI round 1: failure" }, createdAt: min(60 * 3 - 30) },
  { runId: stuck!.id, event: { type: "log", step: "ci", message: "CI round 2: failure" }, createdAt: min(60 * 2) },
  { runId: stuck!.id, event: { type: "needs_human", reason: "CI still failing after 2 rounds" }, createdAt: min(60 * 2) },
]);

const implBranch = "gustwork/bill-payment-payout-methods-a41c9e";
await db.insert(stackItems).values([
  { runId: impl!.id, position: 1, number: 1, title: "Define the bill payout domain contract", branch: `${implBranch}/pr-1`, state: "approved", prNumber: 488, prUrl: "https://github.com/acme/payments-api/pull/488", checksPassed: 14, checksTotal: 14, added: 212, removed: 40, review: "Approved by priya", updatedAt: min(4) },
  { runId: impl!.id, position: 2, number: 2, title: "Thread the selected method through creation and quoting", branch: `${implBranch}/pr-2`, state: "ci_failed", detail: "Fixing, round 1 of 1", prNumber: 489, prUrl: "https://github.com/acme/payments-api/pull/489", checksPassed: 12, checksTotal: 14, added: 96, removed: 18, updatedAt: min(2) },
  { runId: impl!.id, position: 3, number: 3, title: "Add SEPA Instant behind the same resolver", branch: `${implBranch}/pr-3`, state: "waiting", updatedAt: min(9) },
  { runId: impl!.id, position: 4, number: 4, title: "Add SEPA Verification of Payee", branch: `${implBranch}/pr-4`, state: "waiting", updatedAt: min(9) },
]);

// The review inbox: agent PRs routed to the owner (the default person in development) and to the team.
const [shipped] = await db
  .insert(runs)
  .values({ ...base, sessionId: s1!.id, planVersionId: v1!.id, blueprint: "implement-plan", status: "succeeded", model: "claude-sonnet-5-5", harness: "claude-code", branch: "gustwork/payout-capabilities-5e1f0a", prUrl: "https://github.com/acme/payments-api/pull/476", createdAt: min(60 * 30), startedAt: min(60 * 30), finishedAt: min(60 * 29) })
  .returning();
const aiReview = "**Blocking: 1 · Should fix: 1**\n\n- **Blocking** `ledger_entries.amount` is read as a float before rounding (`db/migrate/20261130_drop_legacy_refunds.rb:12`).\n- **Should fix** The retry path doesn't reuse the idempotency key.";
const pr = (o: Partial<typeof pullRequests.$inferInsert> & { runId: string; number: number; title: string }) => ({
  workspaceId: ws!.id,
  repo: "acme/payments-api",
  url: `https://github.com/acme/payments-api/pull/${o.number}`,
  base: "main",
  head: `gustwork/pr-${o.number}`,
  authorId: ana,
  ...o,
});
await db.insert(pullRequests).values([
  pr({ runId: impl!.id, number: 488, title: "[1/4] Define the bill payout domain contract", head: `${implBranch}/pr-1`, files: ["lib/billing/payout_destination.rb", "test/billing/payout_destination_test.rb"], additions: 212, deletions: 40, stackPosition: 1, stackTotal: 4, reviewerId: byName("Priya Nair"), routing: { kind: "team", team: "Payments", pattern: "/lib/billing/" }, state: "approved", headSha: "c1", approvedSha: "c1", aiFindings: 0, aiBlocking: 0, draft: false, createdAt: min(8) }),
  pr({ runId: impl!.id, number: 489, title: "[2/4] Thread the selected method through creation and quoting", base: `${implBranch}/pr-1`, head: `${implBranch}/pr-2`, files: ["lib/billing/quote.rb", "lib/billing/bill_payment.rb", "test/billing/quote_test.rb"], additions: 96, deletions: 18, stackPosition: 2, stackTotal: 4, reviewerId: sam, routing: { kind: "owner", pattern: "/lib/billing/" }, draft: true, createdAt: min(3) }),
  pr({ runId: stuck!.id, number: 482, title: "Remove the legacy refunds endpoint", files: ["db/migrate/20261130_drop_legacy_refunds.rb", "app/controllers/refunds_controller.rb", "config/routes.rb"], additions: 12, deletions: 240, reviewerId: sam, routing: { kind: "team", team: "Payments", pattern: "/app/controllers/" }, aiFindings: 2, aiBlocking: 1, aiReview, draft: true, createdAt: min(60 * 5) }),
  pr({ runId: shipped!.id, number: 476, title: "Add payout capability states", files: ["lib/payouts/capabilities.rb", "test/payouts/capabilities_test.rb"], additions: 31, deletions: 2, reviewerId: sam, routing: { kind: "rotation", team: "Payments" }, state: "approved", headSha: "b2", approvedSha: "a1", aiFindings: 1, aiBlocking: 0, createdAt: min(60 * 28) }),
]);
if (sam) await db.update(users).set({ githubLogin: "samlee" }).where(eq(users.id, sam));

console.log("Seeded demo data.");
process.exit(0);
