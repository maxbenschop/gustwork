# Contributing to Gustwork

Thanks for helping. Issues and pull requests are welcome. Before we merge your
first pull request, you sign the [contributor license
agreement](#contributor-license-agreement).

## Before you start

- For anything bigger than a small fix, open an issue first so we can agree on
  the approach.
- Coding agents and people follow the same notes: [AGENTS.md](AGENTS.md).
- UI changes follow [docs/design/README.md](docs/design/README.md); the pull
  request template lists what to check.

## Making a change

```bash
pnpm install
pnpm typecheck
pnpm test
```

Both must pass. Schema changes need a migration (`pnpm db:generate`); CI
fails when `packages/db/src/schema.ts` and the migrations disagree.

A change to what the engine does with git (branches, fetches, pushes, restacks)
gets a case in `packages/core/test/real-git.test.ts`. It runs the blueprints
shipped in `blueprints/` against a real git remote in a temp directory, with a
scripted agent and code host (`real-git-world.ts`), so it needs no network or
Docker. The fake sandbox of `engine.test.ts` answers git commands by pattern
and can't tell you what git would do.

## Branches

Work lands on `preview` first and reaches `main` only after it has been tried
there.

| Branch | What it is | How it changes |
| --- | --- | --- |
| `preview` | The default branch: where everything is integrated and tested, weekly runs included | Pull requests from your branch |
| `main` | What has been approved. Releases are tagged here | A promotion: a pull request from `preview` |

1. Branch from `preview` and open your pull request against it; it is the
   base GitHub offers. CI runs the main checks on the pull request (not on
   drafts) and does not run again once it merges.
2. Try the change on `preview`. To test the images a release would ship, tag a
   pre-release there ([docs/releases.md](docs/releases.md#cutting-a-release-maintainers)).
3. A maintainer promotes: a pull request from `preview` into `main`, merged
   with **a merge commit**. Never squash or rebase a promotion: `main` would
   then hold copies of the commits on `preview`, and the next promotion
   conflicts with itself. That pull request is where CI runs the heavy jobs
   (images, offline bundle, backup and restore, sandbox conformance).

   ```bash
   gh pr create --base main --head preview --title "Promote preview to main" --label "skip changelog"
   gh pr merge preview --merge
   ```

CI fails a pull request into `main` from any other branch, with one
exception: a fix that can't wait goes on a `hotfix/` branch, straight into
`main`. Afterwards, bring `preview` level again, so the fix isn't lost and the
next promotion merges cleanly:

```bash
git fetch origin && git switch preview && git merge origin/main && git push
```

## Contributor license agreement

Gustwork is licensed under the [AGPL-3.0](LICENSE), and we plan to sell
commercial licenses too (README, "License"). To keep that possible, outside
contributors sign the [contributor license agreement](docs/legal/cla.md)
once, before their first pull request is merged. You keep the copyright in
your work, and everything we merge stays available under the AGPL.

To sign, add your entry to [`.github/cla/signatures.json`](.github/cla/signatures.json)
in your pull request. The **CLA** check on the pull request prints the exact
entry, with your GitHub user id; fill in your full name. The entry is public. Each person signs
in their own pull request, and the check refuses a pull request that adds or
changes anyone else's entry. Members of the organization and bots don't sign.

The check looks at the author of the pull request only, so whoever opens it
answers for every commit in it. Don't include work by someone who hasn't
signed, whether as their commits or a `Co-authored-by` line: ask them to sign
in a pull request of their own first. We don't merge a pull request that
carries an unsigned outside person's work.

Contributing for your employer? Make sure they allow it (section 6 of the
agreement). A company that wants to sign for its employees opens an issue
that asks for a company agreement instead.

## Reporting a security problem

Don't open a public issue. Report it privately from the repository's
**Security** tab ("Report a vulnerability"); [SECURITY.md](SECURITY.md) says
what to include and what happens next. How Gustwork defends itself is in
[docs/security.md](docs/security.md) and [docs/threat-model.md](docs/threat-model.md).

A change that adds a way in, a way out, a stored secret or a new kind of
untrusted input updates the threat model in the same pull request.
