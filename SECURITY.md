# Security policy

Gustwork runs coding agents with full permissions inside sandboxes, next to
your source code and your model keys. We treat a way out of a sandbox, a
leaked credential or a missing permission check as the most serious kind of
bug.

## Reporting a vulnerability

**Don't open a public issue, pull request or discussion.**

Report it privately through GitHub: open the repository's
[Security tab](https://github.com/maxbenschop/gustwork/security) and choose
**Report a vulnerability**
([direct link](https://github.com/maxbenschop/gustwork/security/advisories/new)).
Only the maintainers can read the report. We work on the fix with you in that
advisory, and it is where you get credit.

If GitHub doesn't offer you **Report a vulnerability** there, private
reporting is switched off by mistake. Open a public issue that says only
"I have a security report" and nothing about the problem, and a maintainer
will open a private channel with you.

A good report has:

- the version or commit, and how Gustwork is installed (Docker compose, Helm,
  the one-server installer; which sandbox provider);
- what an attacker needs to start with (no account, a Viewer, a Member, code
  in a repository an agent reads, a shell in a sandbox);
- steps to reproduce, or a proof of concept;
- what the attacker ends up with.

Please don't test against an install you don't own, read or change other
people's data, or run anything that degrades a service. A local install
(`docker compose up`, README) is enough to reproduce almost everything.

## What to expect

| Step | Target |
| --- | --- |
| We confirm we received the report | 3 working days |
| First assessment: confirmed or not, and how severe | 10 working days |
| Fix released, critical or high severity | 30 days from confirmation |
| Fix released, medium or low severity | 90 days from confirmation |
| Public advisory | With the fixed release, or 90 days after confirmation at the latest unless we agree otherwise with you |

Severity follows [CVSS 3.1](https://www.first.org/cvss/v3-1/). We tell you
when the targets can't be met and why. Fixes go out as patch releases for the
supported versions below, with a GitHub security advisory (and a CVE when the
issue warrants one) that names the affected versions, the fix and any
workaround. Reporters are credited in the advisory unless they ask not to be.

There is no bug bounty.

## Supported versions

| Version | Security fixes |
| --- | --- |
| Latest minor release | Yes |
| The minor release before it | Yes |
| Anything older | No: upgrade first |

This is the support window in
[docs/releases.md](docs/releases.md#support-window). Skipping minor versions
when upgrading is supported inside it. Releases are signed; verify one before
installing it ([docs/releases.md](docs/releases.md#verifying-a-release)).

## In scope

Anything in this repository, in its published images
(`ghcr.io/maxbenschop/gustwork-*`) and in its Helm chart. Examples of what we
most want to hear about:

- reaching the network, the host, another sandbox or another run's data from
  inside a sandbox;
- a GitHub token, model provider key or other stored secret reaching a
  sandbox, a log, a pull request or a person who shouldn't see it;
- pushing outside a run's own branch, or to another repository, through the
  git gateway;
- acting without signing in, or doing something your role doesn't allow;
- reading another team's workspace, or on a hosted install another
  organization's data;
- prompt injection that gets past a control described in
  [docs/security.md](docs/security.md#prompt-injection-model), for example
  text that escapes its `<untrusted-data>` fence or a secret the push scan
  should have caught;
- changing or deleting audit log events.

## Out of scope

- An agent doing something unwanted **inside its own sandbox** because of
  text it read. Gustwork assumes this happens; the sandbox, the push gate and
  human review are the controls ([docs/threat-model.md](docs/threat-model.md)).
  It is in scope once something leaves the sandbox that shouldn't.
- The gaps already listed under
  [Known gaps](docs/security.md#known-gaps-fix-before-production) and in the
  threat model's [residual risks](docs/threat-model.md#residual-risks), unless
  you found a way to make one worse than described.
- Installs configured against the documentation: `GUSTWORK_ALLOW_ACT_AS=1`,
  `GUSTWORK_SANDBOX_EGRESS=open`, the worker's ports published to the
  internet.
- Vulnerabilities in a dependency with no way to reach them through
  Gustwork. Tell us anyway if a published image ships one with a fix
  available; the release scan should have stopped it.
- Denial of service that needs an account with permission to start runs.
  Budgets and limits are the control there.

## More

- [docs/security.md](docs/security.md): how Gustwork defends itself.
- [docs/threat-model.md](docs/threat-model.md): assets, trust boundaries,
  threats and the control for each.
- [docs/security-questionnaire.md](docs/security-questionnaire.md): answers
  for vendor reviews.
- [docs/compliance-controls.md](docs/compliance-controls.md): SOC 2 and
  ISO 27001 mapping.
- [docs/penetration-tests.md](docs/penetration-tests.md): outside reviews and
  their results.
