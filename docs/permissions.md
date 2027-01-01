# Roles and permissions

Who can do what in Gustwork. The source of truth is
`packages/core/src/permissions.ts`; `packages/core/test/permissions.test.ts`
checks the built-in roles against the matrix below, so the two can't drift.

## The model

- **One role per person.** Built-in or custom. Roles never add together, so
  "what can Ana do?" always has one answer.
- **Org-wide.** A role applies in every workspace you can see. Which models,
  environments and tools a run may use, and which budget pays for it, come
  from the team that owns its workspace (docs/access-and-budgets.md).
- **Workspaces belong to teams.** Each workspace is owned by one team. Only
  that team's members, and people who can manage workspaces (owners and
  admins), see it and anything in it: sessions, plans, comments and runs. A
  workspace without a team is visible to admins only. A new organization starts
  with one team, named after it and led by its owner; while it is the only team,
  setup's workspace and new invitations are preselected to it. Pages say why
  ("This workspace belongs to Payments. Ask one of its leads or an admin to
  add you."), and every action inside a workspace checks this on the server
  (`apps/web/lib/access.ts`). A session can hold runs of other workspaces, when
  its change spans several repositories
  ([blueprints.md](blueprints.md#a-change-across-repositories-and-forks)): each
  run follows its own workspace's rule.
- **Guest teams.** A workspace on a shared repository (a monorepo, a platform
  library) keeps its one owning team and can add guest teams (gustwork#221,
  "Guest teams" below). Their members see it too.
- **Teams from your identity provider.** Teams and roles can follow Okta,
  Entra ID or Google Workspace groups (docs/sign-in.md). A mapped team or role
  is marked "Managed by Okta" and can't be changed by hand.
- **Teams and leads.** People can be in any number of teams. A team **lead**
  can cancel runs started by members of the teams they lead, invite people into
  the teams they lead (as Member or Viewer; in a business unit's team, only
  with a role the unit may give), and approve join requests for their team. Leads get their team's budget alerts (docs/access-and-budgets.md).
- **Business units.** Teams can be grouped into a business unit with admins of
  its own. Inside their unit an admin manages workspaces, members, models,
  environments, tools and budgets, whatever their role; outside it only their
  role counts, and they see nothing of other units. They also manage
  reviewers their unit owns, and their teams' default model, environment and
  reviewers
  ([business-units.md](business-units.md)). The same test file runs every
  settings action as an admin of another unit.
- **Taking over.** "Take over runs" covers everything that gives a person a
  shell in a run's sandbox: the browser terminal, SSH and editor access, and
  pausing the agent. It follows the same Own / team's / Any rule as cancelling.
  Watching what the agent runs needs only "View workspaces".
- **Enforced on the server.** Every server action checks permissions before it
  reads input or writes anything. The UI disables controls and says why, but
  that is only a convenience. `apps/web/app/actions.test.ts` calls every
  exported action as a Viewer and a Member and fails if one isn't refused, and
  fails if a new action is added without a row in that test.
- **Tried with other people's ids.** `apps/web/test/cross-team/` calls every
  server action, API route and page as six people (a Viewer, a team lead, a
  unit admin, someone who manages reviewers, a guest and a service account)
  with the ids of another team. It fails when anything of that team comes
  back or changes. `apps/web/app/tenancy.test.ts` does the same as an Owner,
  with the ids of another organization.
- **Changes apply from the next action.** The current person and their role are
  read from the database on every request. Runs already started keep going.

## Guest teams

Workspace settings > **Guest teams** (people who can manage the workspace;
a business unit's admins add only their own unit's teams). The rules are in
`packages/core/src/guests.ts`, stored in `workspace_guests`.

- **Two levels.** **View**: members see the workspace, its sessions, plans and
  runs, and comment. **Plan and hand off**: they can also start sessions, write
  and approve plans, hand off and answer the agent, as far as their role
  allows. A View guest's buttons are disabled with the reason ("Fraud is a
  guest here with View access…"), and every action that starts a run, approving
  a plan, and marking a pull request ready for review refuse on the server
  (`checkWorkspaceWork`).
- **Who a person works as.** Someone in the owning team always works as the
  owning team. Someone who sees the workspace only through guest teams works
  as the first of them, by name, that may plan and hand off. Their runs are
  billed to that team and use its Access ([access-and-budgets.md](access-and-budgets.md),
  "Guest teams"). The workspace page shows "You work here as Payments".
- **Path scopes.** A guest team can be limited to paths of the repository
  (`services/payments/**`, one per line). Its runs may push only changes to
  files under them: the worker's git gateway holds each push and refuses the
  whole push before it reaches the code host, naming the file, if either of two
  checks finds a file outside them. Every new commit that is not already on the
  base branch, against its parents (for a merge, what the merge itself changed;
  commits of the base branch that a fork lacks are not the run's): `remote: this run may change only
  services/payments/**: commit 3fa9c1… changes services/billing/invoice.ts`.
  And each pushed branch as a whole, against its merge base with the run's base
  branch, which is what its pull request changes; this catches a merge that
  takes an old version of a file from an earlier commit, and a branch moved to a
  commit already on the code host: `remote: … gustwork/x changes
  services/billing/invoice.ts against main`. Merging the base branch into the
  run's branch is fine: other teams' changes there are not the branch's change.
  The run log says the limit when the run starts. A push the gateway can't
  check is refused, not let through. What was refused is kept for the next run
  on the branch under the same limit, never for another team's
  ([blueprints.md](blueprints.md#when-a-run-fails)). `packages/egress/src/git-paths.ts`; proven
  from inside a sandbox by the conformance suite (`packages/sandbox/src/conformance.ts`).
- **CODEOWNERS as a starting point.** The worker reads the repository's
  CODEOWNERS whenever it syncs the workspace's blueprints. Settings suggests
  each Gustwork team whose name matches a code host team there
  (`@acme/payments` ↔ Payments, as review routing matches them), with the
  paths it owns. Nothing is added until someone checks and saves it.
- **Shared context.** Plans, comments and sessions stay per workspace, so
  every guest team sees what any team wrote there.
- **Changes apply from the next action.** Removing a guest team, or moving it
  to View, refuses its queued runs when the worker picks them up ("Payments can
  no longer start work in this workspace"); runs already going finish with the
  paths they were given. Adding, changing and removing guest teams is audited
  (`workspace.guest_added`, `workspace.guest_changed`, `workspace.guest_removed`).
- A workspace with no guest teams behaves exactly as before.

## Built-in roles

| Permission | Owner | Admin | Member | Viewer |
| --- | --- | --- | --- | --- |
| **Planning** | | | | |
| View workspaces | Yes | Yes | Yes | Yes |
| Comment | Yes | Yes | Yes | Yes |
| Start sessions | Yes | Yes | Yes | No |
| Write and revise plans | Yes | Yes | Yes | No |
| Approve plans | Yes | Yes | Yes | No |
| **Agents and review** | | | | |
| Hand off to agents | Yes | Yes | Yes | No |
| Hand off without approval | Yes | Yes | No | No |
| Start hand-offs over the review cap | Yes | Yes | No | No |
| Cancel runs | Any | Any | Own (leads: team's) | No |
| Cancel anyone's runs | Yes | Yes | No | No |
| Take over runs | Any | Any | Own (leads: team's) | No |
| Take over anyone's runs | Yes | Yes | No | No |
| Review pull requests | Yes | Yes | Yes | No |
| **Configuration** | | | | |
| Manage workspaces | Yes | Yes | No | No |
| Manage models | Yes | Yes | No | No |
| Manage environments | Yes | Yes | No | No |
| Manage tools | Yes | Yes | No | No |
| Manage blueprints | Yes | Yes | No | No |
| Manage reviewers | Yes | Yes | No | No |
| **Administration** | | | | |
| Manage members and roles | Yes | Yes | No | No |
| Manage budgets | Yes | Yes | No | No |
| View audit log | Yes | Yes | No | No |
| View usage | Yes | Yes | Yes | No |
| View system health | Yes | Yes | No | No |
| **Owner only** | | | | |
| Manage sign-in | Yes | No | No | No |
| Connect GitHub | Yes | No | No | No |
| Transfer ownership | Yes | No | No | No |
| Export and delete the organization (hosted) | Yes | No | No | No |

"Manage blueprints" is needed to change a team's default hand-off blueprint
(a team's Defaults tab, gustwork#220); business unit admins don't get it. "Manage budgets" and "View usage" apply to
Settings > Usage (#16) and Settings > Insights: View usage opens them, and
only Manage budgets shows teams other than your own (docs/insights.md). Changing a team's access needs Manage models, Manage
environments and Manage tools together.
"Manage sign-in" also covers the group mappings of identity providers
(Admin > People > Sign-in).

## Plan approvals

Each workspace sets how many approvals a plan version needs before anyone can
hand it off (workspace > Settings > Plan approvals, needs "Manage
workspaces"). The rules live in `packages/core/src/approvals.ts`.

- **Required approvals**: None, 1, 2 or 3, or Automatic (the default).
  Automatic follows the organization's answer to the setup question "Should
  plans need a teammate's approval before an agent starts?" (Admin > Setup,
  "Choose how plans are approved", needs "Manage workspaces"): Yes is 1, No is
  none, whatever the organization's size. The answer goes to the audit log and
  can be changed in the same place. Until someone answers, Automatic needs none
  while the organization has one member and 1 once a second person joins.
  Workspace settings say which rule is in force and why.
- **The setup checklist's starter task** ("Hand off a first task") never waits
  for the workspace's rule, until Gustwork's first pull request opens. It is a
  fixed, small plan, never text someone typed. The organization's Minimum plan
  approvals still apply.
- **Approvals belong to one version.** A new version (for example from "Revise
  plan") starts with none; earlier reviews stay in gray with "Re-request
  review".
- **Who counts**: people who hold "Approve plans" right now and didn't start the
  version. "Authors can approve their own plan versions" turns the second part
  off. Someone who leaves or loses the permission stays in history but stops
  counting.
- **Request changes** needs a comment and blocks the hand-off until that
  reviewer approves or the plan is revised.
- **Hand off** stays clickable so the dialog can say what is missing ("Version
  4 needs 1 more approval"). People with "Hand off without approval" can skip
  the rule with a reason, unless the workspace turns that off. The reason goes
  to the audit log (docs/audit-log.md), the run's timeline and the chat.
- A version already handed off (run queued, running, succeeded or waiting on
  you) can't be handed off again; the second person sees "Already handed off by
  Ana". A version whose run failed can be, and so can one whose run waits on you
  with work it couldn't push: the new run goes on where that one stopped
  ([blueprints.md](blueprints.md#when-a-run-fails)). Handing off a version that
  isn't the latest needs a confirmation.

## Custom roles

Settings > People > Roles > New role.

- A custom role starts from Admin, Member or Viewer and turns permissions on or
  off. The page shows the changes from the base role ("Changes from Member:
  added Manage tools").
- **Dependencies turn on automatically** and are announced: turning on "Hand off
  to agents" also turns on "Start sessions" and "View workspaces". Turning a
  permission off turns off everything that needs it.
- Owner-only permissions can't be part of a custom role.
- **You can't grant permissions you don't hold**, whether building a role,
  assigning one, making someone a business unit's admin, moving a team into a
  unit or restoring a unit's admin. Only an owner can make someone an owner.
- You can only change or remove people whose current role is within your own
  permissions. Owners can only be changed by owners, and the last owner can't be
  demoted or removed.
- Deleting a role that people hold asks which role they get instead.

## Members, invitations and removal

Settings > People > Members.

- **Invite people.** Paste many addresses at once; each becomes a chip that is
  checked as you type, and existing members are skipped. Choose a role and,
  optionally, teams (the organization's only team is preselected; someone in no
  team sees no workspaces). Each invitation gets its own link that expires after 7
  days, emailed when email is set up; you can also copy it. "Resend" issues a
  new link (the old one stops working; only a hash of a link is stored) and
  "Revoke" turns it off.
- **Invite link.** Off by default. Admins choose email domains: anyone with an
  address in them who opens the link joins as a Member. Public email services
  such as gmail.com are refused, because anyone can get an address there; an
  install that already has one keeps it, with a warning under **Invite people**,
  until an admin changes it. Anyone else, and anyone who was removed, becomes a **join request** that an admin or the requested
  team's lead approves. "Reset link" stops the old link at once.
- **Remove.** The person is marked removed, not deleted: their name stays on
  what they did, and their next request no longer resolves to them. If they
  have runs in progress you choose to let them finish (default) or cancel them;
  cancelled running agents stop before their next step. Removed people can be
  restored with the role and teams they had. The last owner can't be removed
  ("Transfer ownership first").
- **Transfer ownership.** Owner only, to an Admin, confirmed by typing the
  organization's name. The previous owner becomes an Admin.
- **Export.** A CSV of everyone, their role, teams, status and last activity,
  for access reviews. Cells that start with `=`, `+`, `-` or `@` are escaped.
- **Attribution.** Workspaces, sessions, messages, comments (and who resolved
  them) and runs record the person who created them.

## Explaining access

- Every unavailable control stays focusable (`aria-disabled`) and gives its
  reason: "Viewers can't start sessions. Ask an admin: Sam Lee."
- Each person's page (Settings > People > a name, or "Your access" in the
  account menu) lists every permission as Allowed or Not allowed, with the
  reason.
- "Compare roles" shows the matrix above with custom roles as extra columns.

## Who you are

Every page and action runs as the person behind the session cookie
([sign-in](sign-in.md)). `currentUser()` in `apps/web/lib/auth.ts` builds the
actor from the database on every request, so a role change applies from the
next action, and a removed person is signed out on their next request.

Accepting an invitation creates the account. Only the link in the email also
signs the new person in, because whoever sent the invitation can't see it. The
link they can copy proves nothing about who opens it, and neither does the
shared invite link, so there Gustwork emails a sign-in link to the address
instead ([sign-in.md](sign-in.md#invitations)). An invitation never signs in as
an account that already exists.

To try roles out, the account menu offers **View Gustwork as** in development.
It sets a cookie that picks who you act as while you stay signed in. It is
ignored in production unless `GUSTWORK_ALLOW_ACT_AS=1` is set, which you should
only do on a private demo install.

## Adding a permission or an action

1. Add the permission to `PERMISSION_GROUPS` with its label, description and
   dependencies, and give it to the right built-in roles.
2. Add a row to the matrix above and to `MATRIX` in the core test.
3. In the server action, call `authorize("your_permission")` first.
4. Add the action to `CALLS` in `apps/web/app/actions.test.ts`, and to
   `AUDITED` (make the change through `withAudit`) or `NOT_AUDITED` with a
   reason (docs/audit-log.md). Further checks inside the action go through
   `enforce(actor, decision, permission)` so refusals are recorded.
5. In the page, use `denial("your_permission")` and pass the reason to the
   control (`Unavailable`, or `unavailable` on `FormDialog`).
6. Run `pnpm --filter @gustwork/web exec vitest run test/cross-team app/tenancy.test.ts`.
   It finds new actions, API routes and pages by itself. If it doesn't know
   what to send, give the new parameter, form field or table a value in
   `apps/web/test/sweep-seed.ts`. If it reports something you allow on
   purpose, add that to the test's `BY_DESIGN` with the reason.
