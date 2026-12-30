# Legal: license, contributions and hosted terms

Status: **not ready for paying customers.** Decision 6 in
[decisions.md](../decisions.md) keeps all hosted code under the AGPL, keeps the
right to sell commercial licenses, and promises EU data residency and audited
support access. The documents below make those promises binding. They are the
owner's to decide with a lawyer; this page tracks them, and lists the facts
about how Gustwork works that the lawyer needs. HALL-55 tracks the work, and
the last launch gate in [hosted.md](../hosted.md#launch-gates) depends on it.

## Status

| Item | State | Owner's next step |
| --- | --- | --- |
| Contributor license agreement | In use: [cla.md](cla.md), version 2. Checked against Dutch copyright and contract law with an AI legal review tool, not by a lawyer. The check is built (below). | Have a lawyer read it before the first commercial license is sold (questions 2 and 3 below). |
| License position (AGPL for hosted, commercial licenses) | Not reviewed | Counsel reviews the README's "License" section, decision 6, and the questions below. |
| Terms of service | Not written | Counsel drafts; publish; set the three settings below. |
| Privacy policy | Not written | Same. |
| Data processing agreement | Not written | Counsel drafts from "Facts for counsel". |
| Subprocessor list | Draft: [subprocessors.md](subprocessors.md), providers not chosen | Choose providers; publish. |
| Retention and backup schedule | Draft: [retention.md](retention.md); what the code does today is filled in | Decide backup retention; publish it in the DPA. |
| Hosting region and provider, billing provider, prices | Not decided | Owner decision; they fill in the subprocessor list. |
| Outside penetration test aimed at crossing tenants | Not done. Scope and where the summary will go: [penetration-tests.md](../penetration-tests.md) | Book before the beta (GitHub #105). |

## What the code does

**Contributor license agreement.** [CONTRIBUTING.md](../../CONTRIBUTING.md)
explains it. A contributor signs by adding their entry, keyed by GitHub user
id, to [`.github/cla/signatures.json`](../../.github/cla/signatures.json) in
their pull request. The `CLA` workflow (`.github/workflows/cla.yml`, script
`scripts/check-cla.mjs`) passes when the author has signed the current
version, is an organization member or owner (`author_association`), is a bot,
or is on the owner's list of exempted people (`EXEMPT_USERS` in the script).
Ask an exempted person for a license before selling their work under
commercial terms. It fails when a pull request adds, changes or removes anyone else's
entry. It runs on `pull_request_target`, so GitHub takes the workflow and the
script from the base branch and a pull request can't edit the check that
judges it. It never checks out or runs the pull request's code: it reads the
pull request's `signatures.json` through the API as data, with a read-only
token. GitHub blocks that event on public repositories by default; a policy
under Settings > Actions > Policies allows it for this one file. Because GitHub reads the workflow from `main`, the check first runs on
pull requests opened after it is merged. Only the pull request's author is
checked, not the author of each commit or `Co-authored-by` trailer: whoever
opens the pull request answers for everything in it, and maintainers don't
merge a pull request that carries an unsigned outside person's work (they
ask that person to sign in a pull request of their own first). Counsel should
confirm that this is enough. Raise `CLA_VERSION` in
the script when the agreement changes in a way contributors must accept
again. A member whose organization membership is private may show up as
`CONTRIBUTOR`; they sign like anyone else, or make their membership public.

**Terms at hosted sign-up.** With `GUSTWORK_TERMS_URL`,
`GUSTWORK_PRIVACY_URL` and `GUSTWORK_TERMS_VERSION` all set (http or https
URLs), the hosted sign-up form has a required "I agree to the terms of
service and the privacy policy on behalf of the organization" box linking to
both. The version is stored with the sign-up request, then on the
organization (`organizations.terms_version`, `terms_accepted_at`, migration
`0020_hosted_terms`) when it is created, and in the `setup.completed` audit
event. Without all three, sign-up asks nothing and `gustwork doctor` warns
under "Hosted settings". Self-hosted installs ignore them. Not built yet:
asking existing organizations to accept a new version.

## Facts for counsel

What the hosted service holds, where it goes, and for how long. Each item
names where it is decided in the code or docs.

- **Roles.** Each customer organization is the controller of what its people
  put in; we process it on its behalf. Sign-up data (name, work email, client
  IP) and the GitHub account that starts a trial are ours, for running and
  protecting the service.
- **Models: bring your own key.** An organization registers its own model
  provider and key, and pays that provider directly (decision 6). Prompts,
  code and plans sent to the model pass through Gustwork's model gateway (in
  our region; it adds the key and enforces limits) and go on to the provider
  the organization chose, under the organization's own contract with it. Is
  that provider then the customer's processor and not our subprocessor?
  Please confirm, and how the DPA should say so. Keys are stored encrypted;
  each call's metadata (model, tokens, cost) is kept in `model_calls` for
  usage and budgets.
- **Code.** Agents clone the organization's repositories into a sandbox (a
  Firecracker microVM, one per run, nothing shared between organizations),
  and Gustwork keeps a code index and warm repository snapshots per
  organization ([hosted.md](../hosted.md) section 3). All in the one EU
  region at launch.
- **Region.** One region at launch, in the EU; an organization's region is
  fixed at sign-up (`organizations.region`). Which cloud provider and where is
  still open.
- **Outbound network.** Sandboxes reach only Gustwork's model gateway and
  the hosts the organization allows on its environments (package registries
  by default) ([security.md](../security.md)).
- **Support access.** No standing access. An operator requests access per
  case, limited in time, read-only unless granted for writing, and every
  step is in the organization's audit log ([operator-console.md](../operator-console.md)).
- **Leaving.** The owner can export everything as JSON and delete the
  organization; deletion runs 7 days after the request, then removes every
  row. Backups age out separately ([retention.md](retention.md)).
- **Source.** The running commit is public at `/source` on every hosted
  address, as the AGPL requires.
- **Email** goes out through an SMTP provider (not chosen). **Monitoring**
  uses Prometheus, OpenTelemetry traces and structured logs
  ([monitoring](../monitoring/README.md)); whether traces or logs go to an
  outside service is not decided.

## Questions for counsel

1. The AGPL position: hosted runs exactly this repository's code, publishes
   the running commit, and holds nothing back. Anything else we must do (for
   example for customer-modified blueprints or prompts)?
2. Commercial licenses under a CLA that also promises the AGPL version stays
   available (cla.md section 4): is the grant broad enough, and do we need a
   corporate CLA at launch? Chapter Ia of the Dutch Copyright Act gives makers a
   right to fair payment that they can't sign away (articles 25c and 25h). It does
   not apply to computer programs (article 45n). Does it matter for documentation
   and designs that people contribute for free?
3. The other author in [AUTHORS.md](../../AUTHORS.md) contributed before and
   after the first draft of the CLA, which named no legal party. They sign
   version 2, which also covers earlier work, before any commercial license is
   sold. Until then that work is available under the AGPL only.
4. Terms: who accepts (the person signing up, on behalf of the
   organization), what to do when the terms change, and whether existing
   organizations must accept a new version before they continue.
5. The DPA: the bring-your-own-key point above; transfers if a subprocessor
   is outside the EU; breach notice timing; audit rights.
6. `github_trials` keeps a GitHub user id and login after the organization is
   deleted, so the same account can't start a second trial. Retention and
   lawful basis (retention.md)?
