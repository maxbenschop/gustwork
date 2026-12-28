# Product decisions

Decisions that shape several issues. Each one is weighed from two points of
view: a company owner rolling Gustwork out to their team, and how Stripe runs its
internal agent platform.

## 1. One organization per install

**Decision:** one organization per install. Teams inside it provide the
separation. Every table still carries an `organization_id` from day one, so a
hosted, multi-tenant Gustwork later needs no data migration.

*Corrected by decision 6:* the last sentence did not hold. 14 of the 60
tables carry the column, and a hosted Gustwork does need a migration. The
decision itself stands.

- **Company owner:** they self-host Gustwork for their own company. Several
  organizations would add an org switcher, cross-org permission rules and
  billing questions they never asked for. Separation between departments is
  what teams are for (#1, #2).
- **Stripe:** one internal platform serves the whole company (about 10,000
  people). Ownership is organised by teams of six to ten engineers, not by
  separate tenants.
- **Consequence:** a company that truly needs hard separation (for example a
  subsidiary) runs a second install. The hosted product, if we build one, is
  multi-tenant at the infrastructure level, not inside one install's UI.

Affects #1, #3.

## 2. No passwords. SSO first, passkeys and email links as the fallback

**Decision:** Gustwork never stores passwords.

- **SSO (OIDC first, SAML later)** is the recommended setup and can be
  enforced for everyone.
- **Passkeys** are the sign-in for installs without an identity provider. The
  owner registers one during first-run setup, and invited members register
  theirs when they accept.
- **Email sign-in links** are offered when SMTP is configured, as a
  convenience and for recovering a lost passkey.
- **Break-glass:** the owner keeps a recovery path that works when the
  identity provider is down (`gustwork auth link` on the server).

- **Company owner:** SSO means offboarding is automatic: remove someone from
  Google Workspace or Okta and they lose Gustwork too. Small teams without an
  identity provider get passkeys, which are faster than passwords and cannot
  be phished or reused. No password database means no password resets, no
  breach liability and nothing to rotate. Email is not required, so a
  self-hosted install works without setting up SMTP.
- **Stripe:** internal tools sit behind company single sign-on, and
  everything handles financial data, which is why Stripe builds these tools
  in-house. A tool that can push code must not have weaker sign-in than the
  rest of the company.

Affects #3.

## 3. Open comment threads warn; approvals and "blocking" threads gate the hand-off

**Decision:** the gate is approvals (#4). Open threads do not block a
hand-off by themselves. Instead:

- The hand-off dialog shows open threads ("3 open threads on version 4") with
  a link to review them, and they are passed to the implementing agent as
  context.
- A reviewer can mark a thread **Blocking** (and "Request changes" on a
  version creates one). Blocking threads disable "Hand off" until they are
  resolved.
- Admins can override with a reason, which goes to the audit log (#9).

- **Company owner:** they want speed and they want agent money spent on plans
  people agree with. Hard-blocking on every open thread would stall work over
  nits and teach people to resolve threads without reading them. A warning
  plus explicit blocking keeps both.
- **Stripe:** in Orbit, teammates comment on the plan and then "once that plan
  is approved" someone hands it off. Approval is the gate; comments are the
  conversation. GitHub works the same way: comments do not block a merge,
  "Request changes" does.

Affects #4, #10.

## 4. A blocking budget stops new work, not runs already in progress

**Decision:** when a team hits a blocking budget:

- No new runs or hand-offs start. People see "Request more budget", which a
  lead can approve for this month or every month (#16).
- Runs in progress keep going until the end of their current step. A PR stack
  finishes the PR it is working on, then pauses as "Paused: budget reached"
  instead of starting the next PR. It resumes from there once budget is
  available.
- Separately, every run has its own spending cap enforced by the model
  gateway (#8): a single runaway run is stopped when it exceeds that cap,
  whatever the team budget says.
- Admins get an emergency "Stop all runs" action, audited.

- **Company owner:** they fear two things, surprise bills and paying for work
  that is thrown away. Killing runs mid-step does both at once: the money is
  already spent and there is nothing to show for it, often a half-written
  branch someone has to clean up. Stopping new work, letting current steps
  finish and capping each run limits the bill without wasting what was
  already paid for.
- **Stripe:** its LLM proxy shares capacity so one team cannot starve others,
  but platform work is never killed arbitrarily; reliability is the product.
  Stripe's habit of bounded autonomy (at most two CI rounds, then hand back to
  a human) is the same idea: stop at a clean boundary and hand back.

Affects #8, #16, #22.

## 5. One org-wide role per person; teams add a Lead flag, not roles

**Decision:** each person has exactly one role, built-in or custom, and it
applies across the whole organization. Teams don't carry roles; membership has
a per-team **Lead** flag that widens a few scoped rules (cancel the team's runs
now; invite to and budget for the team later). Per-workspace limits come from
the workspace's teams (#16), not from per-team roles.

- **Company owner:** "what can Ana do?" must have one answer. Stacking roles,
  or one role per team, makes access reviews slow and surprising; Stripe warns
  about stacked roles in its own dashboard, and Vercel silently ignores some
  combinations. One role plus a Lead flag covers the common cases ("Ana runs
  Payments") without a matrix per team.
- **Stripe:** powerful actions are gated by role and by review, and teams own
  work. Gustwork mirrors that: roles say what you may do, teams say whose work is
  yours.
- **Consequences:** the issue's "roles are assigned per team" became "one role
  per person".
  "Cancel runs" is split into "Cancel runs" (own, plus the team's for leads)
  and "Cancel anyone's runs", so custom roles can express both levels.

Affects #1, #2, #16.

## 6. Offer a hosted Gustwork: one shared service, your own model keys, EU first

**Decision:** yes, we will offer a hosted Gustwork next to the self-hosted one,
as an invite-only beta first. It is not open for sign-up until the launch gates
in [hosted.md](hosted.md#launch-gates) are met. The design is in
[hosted.md](hosted.md); the choices that shape it:

- **Shape.** One shared service (web app, workers, one Postgres) that serves
  many organizations, each at its own address (`acme.<hosted domain>`). An
  organization is still the unit of everything, as in decision 1: no org
  switcher, no data shared between organizations. One install per customer was
  rejected: it cannot be offered at a price a ten-person company pays, and it
  is the self-hosted product with us as the operator, which a support contract
  already covers.
- **License.** The hosted service runs the code in this repository, under the
  AGPL, including tenant scoping, sign-up and metering. Nothing is held back
  for the hosted version. We publish the exact commit that is running. Anyone
  else may host Gustwork too; the AGPL makes them publish their changes. To keep
  the right to sell commercial licenses (README), outside contributions need a
  contributor license agreement before the first one is merged. A lawyer
  reviews the license position, the terms of service and the data processing
  agreement before paying customers are taken on.
- **Models.** Bring your own key at launch: each organization registers its
  own provider, exactly as on a self-hosted install, and pays its provider
  directly. We charge for the platform (seats and sandbox hours), never a
  margin on tokens. Metered models ("no key needed") may come later on top of
  `model_calls`, prepaid only.
- **Data residency.** One region at launch, in the EU. An organization's
  region is fixed when it signs up. A second region is a second, separate copy
  of the whole service, not a database that spans regions. Model calls go to
  the provider the organization chose, so where prompts and code go from there
  is the organization's choice. Anyone who needs another country, their own
  cloud account or no outside service at all self-hosts.
- **Support.** Self-hosted stays community support on GitHub. Hosted gets
  email support on working days and a public status page, with no uptime
  promise during the beta. Staff have no standing access to an organization's
  data: access is requested per case, limited in time, and written to that
  organization's audit log.

- **Company owner:** a ten-person company has nobody to patch a server, renew
  certificates or size a sandbox host, and will not start. "Sign up, connect
  GitHub, go" is the only version they try. They do worry about their code
  sitting next to other companies' code, and about a surprise bill: hence
  microVMs only, nothing shared between organizations, and their own model key
  with their own provider's spending limits. An owner who does not accept any
  of that still has the self-hosted product, with the same features.
- **Stripe:** its platform is internal, so it has one tenant and never faced
  this question. What carries over is how it treats untrusted work: every
  agent runs in its own isolated machine with no route to production, and
  shared services (the model proxy) enforce per-team limits so one team cannot
  starve another. Hosted Gustwork applies the same two rules between companies
  instead of between teams.
- **Consequences:**
  - Decision 1 stands inside the product, but "every table carries an
    `organization_id`" is not true today: 45 of the 59 other tables do not.
    Most reach the organization through a parent row, and ten (`workspaces`,
    `providers` and others, listed in hosted.md) have no path to one at all.
    Hosted needs the column on every table that holds customer data, and a
    migration that fills it in.
  - Slack and the issue trackers are connected once per install, through
    environment variables. Hosted organizations do not get them in the beta
    (hosted.md, "Out of scope").
  - On the hosted service the Docker sandbox provider, `GUSTWORK_SANDBOX_EGRESS=open`
    and `GUSTWORK_ALLOW_ACT_AS` are refused at start-up.
  - Self-hosted keeps working exactly as today and stays the default in the
    README. Hosted behaviour is switched on by one setting, and every hosted
    feature is tested on a single-organization install as well.
  - The cost we take on: an on-call rota, a security review before launch,
    and abuse handling (sandboxes are free compute to a fraudster; the trial
    is limited by sandbox hours and needs a verified GitHub account).

Affects #90. #92 (monitoring), #93 (backups) and #105 (security assurance)
are launch gates; #99 (key rotation) is what per-organization keys build on;
#106 (the "choose your setup" guide) gains hosted as the option for a company
that runs no servers.
