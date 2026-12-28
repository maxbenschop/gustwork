# Commit identity, co-authors, sign-off and signing

Agent commits can come from an identity your code host accepts, credit the person who handed the
work off, carry a Developer Certificate of Origin sign-off, and be signed. Set this per workspace
under **Settings → Commits**.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| Author name and email | Empty | Author and committer of agent commits. Empty: the code host's bot account (`<app-slug>[bot]` with its `users.noreply.github.com` address when Gustwork uses a GitHub App), otherwise `gustwork[bot] <bot@gustwork.local>`. |
| Add Co-authored-by | On | Adds `Co-authored-by: <name> <email>` for the person who started the run (`runs.created_by`). GitHub then shows them on the commit, and keeps them after a squash merge. On GitHub this needs their GitHub account linked (**Your account → Link GitHub**), and uses GitHub's no-reply address: their own email never ends up in the repository. Without a linked account the line is left out. On GitLab, Bitbucket and Azure DevOps the email is their Gustwork account email, so anyone who can read the repository sees it. |
| Add Signed-off-by | Off | Adds `Signed-off-by: <author>` for repositories with a DCO check. |
| Signing key | None | **Create signing key** makes an Ed25519 SSH key. Gustwork signs every commit with it before the push. |

A commit a person made in the sandbox during a take-over keeps them as its author; only the
committer, trailers and signature change. Its `Signed-off-by` still names the configured identity,
because Gustwork can't sign off for a person. DCO checks want a sign-off from the commit's author,
so with sign-off on, that commit fails the DCO check until the person adds their own
`Signed-off-by` (for example with `git commit --amend -s` during the take-over).

## How it works

Commits are made in the sandbox as before. Before every push, including the push of a
restack, the worker settles the commits the push would send that the remote branch doesn't have
yet. Commits already on the branch (earlier runs' commits, a person's commits) keep their ids, so
the push stays a fast-forward (`settleOutgoing` in `packages/core/src/engine.ts`, helpers in
`packages/core/src/commit-identity.ts`):

1. It reads each commit object, oldest first.
2. It sets the committer (and the author, when the author is the agent), adds the trailers, and
   points it at its rewritten parent.
3. With a signing key, the worker signs that text in its own process (SSHSIG, the format
   `ssh-keygen -Y sign -n git` writes) and adds the `gpgsig` header.
4. It writes the commit into the clone with `git hash-object` and moves the branch to it.

The private key is stored sealed like every other organization secret (`workspaces.commit_signing_key_enc`,
in `SECRET_COLUMNS`, so it is re-encrypted on key rotation). The worker opens it per run and never
writes it into the sandbox: the sandbox receives only finished, signed commit objects. Settling is
deterministic, so settling a settled commit changes nothing.

## Making signatures show as verified

A host shows a signed commit as verified when the public key belongs to an account and the
committer email is verified on that same account.

- **GitHub:** create a machine user (or use an existing bot account), add the public key under
  *Settings → SSH and GPG keys → New SSH key* with key type **Signing key**, verify its email,
  and enter that email as the author email. The GitHub App's own `[bot]` account can't hold a
  signing key, so a signed commit with an empty author email shows as **Unverified**. The settings
  card warns about this when a key exists and no author email is set.
- **GitLab:** add the key to the bot user's *SSH Keys* with usage type **Signing** (or
  *Authentication & Signing*); the author email must be one of the user's verified emails. This also
  satisfies push rules that require a verified committer email.
- **Bitbucket and Azure DevOps:** add the key to the account whose email you enter, where the host
  supports SSH signature verification.

## When the host refuses the push

When a push is refused because of a signature, committer email, push rule or sign-off, the step
stops as **Needs you** with the host's own message and a link to these settings. Nothing is pushed.
Change the settings, then retry the step.

## Not covered yet

- GitHub API-created commits (verified without a key, `Forge.createCommits`) are not implemented;
  signing with an SSH key works on every host instead.
- GPG keys are not supported, only SSH (Ed25519).
