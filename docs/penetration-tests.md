# Penetration tests

Outside reviews of Gustwork, and what they found.

## Status

**No outside penetration test has been done yet.** Nothing on this page is a
result. If a questionnaire asks whether Gustwork has been independently
tested, the answer today is no.

| Test | Status | Summary |
| --- | --- | --- |
| Reference install, self-hosted (scope below) | Not booked | None yet |
| Hosted: crossing tenants ([hosted.md](hosted.md#launch-gates)) | Not booked; a launch gate for the hosted beta | None yet |

What exists in its place, all of it run by the project itself and none of it
a substitute for an outside review:

- the prompt-injection and secret-scan suite, in CI on every change
  ([security.md](security.md#prompt-injection-model));
- the sandbox conformance suite, which tries to leave the sandbox on every
  provider ([sandbox-providers.md](sandbox-providers.md#conformance-suite));
- the permission test that calls every server action as a Viewer and a
  Member ([permissions.md](permissions.md));
- `check:egress` and `check:attach`, which you can run against your own
  install ([security.md](security.md#sandbox-network)).

You are welcome to test your own install. Findings go through
[SECURITY.md](../SECURITY.md).

## Scope for the first test

Written so a testing firm can quote from it. The targets follow the
[threat model](threat-model.md); the threat numbers refer to it.

**Reference install.** The latest release, installed from the published
images and chart exactly as the guides say:

- Kubernetes with the Helm chart, sandboxes under a gVisor or Kata
  RuntimeClass, network policies on ([deploy-kubernetes.md](deploy-kubernetes.md));
- a second, single-server Docker compose install, for the default provider
  and its documented gaps ([install.md](install.md));
- GitHub connected through a GitHub App on test repositories, one model
  provider, OIDC single sign-on, one MCP tool server, one docs source;
- two teams with their own workspaces, and one account for each built-in
  role.

**Goals, in order.**

1. From inside a sandbox, as the agent: reach a host that isn't allowed,
   another sandbox, the worker's host or the cluster API; obtain a code host
   token, a provider key or another run's credentials; push outside the run's
   branch (T2 to T4, T11 to T14).
2. As a content author with no account: get text from an issue, a pull
   request, a repository file or a docs page past the controls, so that
   something leaves the sandbox that shouldn't (T1, T5 to T10).
3. From the network, without an account: sign in, claim the install, forge a
   webhook, or reach a sandbox shell (T18 to T21, T36).
4. As a Viewer and as a Member: reach another team's workspace, an admin
   action or someone else's sandbox; change or delete audit events (T23 to
   T28).
5. With a copy of the database and no master key: recover a stored secret
   (T29).
6. Review of the release pipeline and the published artefacts (T33, T34).

**Method.** Grey box: source code, this documentation and admin access to the
reference install are provided. Web application testing to OWASP ASVS level
2, plus the agent-specific goals above, which a standard web test does not
cover.

**Out of scope.** The code host, the model provider and the identity provider
themselves; denial of service; social engineering.

## How results are published

- Findings are filed as private security advisories and fixed under the
  timelines in [SECURITY.md](../SECURITY.md) before anything is published.
- A summary is added to this page: who tested, when, which version and
  commit, the method, the number of findings by severity, what each was in
  one line, and the release that fixed it. Findings that were accepted
  instead of fixed are listed with the reason, and added to the threat
  model's [residual risks](threat-model.md#residual-risks).
- The full report is available to customers under a non-disclosure
  agreement, if the tester allows it.
- A retest follows the fixes, and its result is part of the summary.
- After the first test: once a year, and after a change to the sandbox
  boundary or to tenant scoping.

## Summaries

None yet.
