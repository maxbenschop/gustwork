import { signingKeyFingerprint } from "@gustwork/core";
import type { workspaces } from "@gustwork/db";
import { createCommitSigningKey, removeCommitSigningKey, setCommitSettings } from "@/app/actions";
import { CopyButton } from "@/components/CopyButton";
import { ConfirmDialog } from "@/components/Dialog";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Unavailable } from "@/components/Unavailable";
import { hostTerms } from "@/lib/code-host";

/**
 * Who agent commits come from, their trailers, and the key they are signed with (docs/commit-identity.md).
 * `blocked` is why this person can't change them, if they can't.
 */
export async function CommitSettings({ ws, blocked }: { ws: typeof workspaces.$inferSelect; blocked: string | null }) {
  const t = await hostTerms(ws);
  const readOnly = Boolean(blocked);
  const defaultAuthor = t.name === "GitHub" ? "the GitHub App's bot account" : "gustwork[bot]";
  const key = ws.commitSigningPublicKey;
  return (
    <section className="section" aria-labelledby="ws-commits">
      <h2 className="section-title" id="ws-commits">
        Commits
      </h2>
      <p className="section-desc">Who agent commits come from, and who they credit. Applies to the next push of every run.</p>
      <ActionForm action={setCommitSettings.bind(null, ws.id)} success="Commit settings saved" keepValues inlineError className="stack" style={{ gap: 12 }}>
        <fieldset className="stack" style={{ gap: 12, border: 0, padding: 0, margin: 0 }} disabled={readOnly}>
          <label className="field">
            Author name
            <input name="authorName" className="input" defaultValue={ws.commitAuthorName ?? ""} placeholder={defaultAuthor} maxLength={200} autoComplete="off" style={{ maxWidth: 360 }} />
          </label>
          <label className="field">
            Author email
            <input name="authorEmail" type="email" className="input" defaultValue={ws.commitAuthorEmail ?? ""} placeholder="Leave empty for the default" maxLength={254} autoComplete="off" aria-describedby="ws-commit-author-hint" style={{ maxWidth: 360 }} />
            <span id="ws-commit-author-hint" className="hint">
              Empty: commits come from {defaultAuthor}. Hosts that check the committer need an email the bot account has verified.
            </span>
          </label>
          <label className="row" style={{ gap: 6 }}>
            <input type="checkbox" name="coAuthor" defaultChecked={ws.commitCoAuthor} aria-describedby="ws-commit-coauthor-hint" /> Add Co-authored-by for the person who handed off the work
          </label>
          <span id="ws-commit-coauthor-hint" className="hint" style={{ marginTop: -8 }}>
            {t.name === "GitHub"
              ? "Only for people who linked their GitHub account, with GitHub's no-reply address. Others are not named, so nobody's email ends up in the repository."
              : "The line carries the person's Gustwork account email, so anyone who can read the repository sees it."}
          </span>
          <label className="row" style={{ gap: 6 }}>
            <input type="checkbox" name="signOff" defaultChecked={ws.commitSignOff} /> Add Signed-off-by, for repositories that check the DCO
          </label>
        </fieldset>
        <div className="row">
          {blocked ? (
            <Unavailable reason={blocked} className="btn btn-md" inline>
              Save commit settings
            </Unavailable>
          ) : (
            <SubmitButton className="btn btn-md" pendingLabel="Saving…">
              Save commit settings
            </SubmitButton>
          )}
        </div>
      </ActionForm>

      <h3 className="field" style={{ marginTop: 20 }}>
        Signing
      </h3>
      {key ? (
        <div className="stack" style={{ gap: 8 }}>
          <p className="section-desc" style={{ margin: 0 }}>
            Commits are signed with this SSH key. On {t.name}, add it as a signing key to the account whose verified email is the author email.
          </p>
          {!ws.commitAuthorEmail && (
            <p className="warn-note" role="note" style={{ margin: 0 }}>
              No author email is set, so {t.name} will show these commits as Unverified: {defaultAuthor} can&apos;t hold a signing key. Enter the verified email of the account that holds this key as the author email above.
            </p>
          )}
          <code className="code" style={{ display: "block", overflowWrap: "anywhere", padding: 8 }}>
            {key}
          </code>
          <span className="hint">Fingerprint {signingKeyFingerprint(key)}</span>
          <div className="row" style={{ flexWrap: "wrap" }}>
            <CopyButton text={key} label="Copy public key" announce="Public key copied" className="btn btn-md" />
            <ConfirmDialog
              trigger="Remove signing key"
              unavailable={blocked}
              title="Remove the signing key?"
              consequences={<p>Commits pushed from now on are unsigned. Repositories that require signed commits will refuse them. The key is deleted and can&apos;t be recovered.</p>}
              confirmLabel="Remove signing key"
              pendingLabel="Removing…"
              successMessage="Signing key removed"
              action={removeCommitSigningKey.bind(null, ws.id)}
            />
          </div>
        </div>
      ) : (
        <div className="stack" style={{ gap: 8 }}>
          <p className="section-desc" style={{ margin: 0 }}>
            Commits are not signed. Gustwork can keep an SSH key and sign every commit before it is pushed; the key never enters the sandbox.
          </p>
          {!ws.commitAuthorEmail && (
            <span className="hint">Set an author email first: a host shows a signature as verified only when the key and the author email belong to the same account.</span>
          )}
          <ActionForm action={createCommitSigningKey.bind(null, ws.id)} success="Signing key created" className="row">
            {blocked ? (
              <Unavailable reason={blocked} className="btn btn-md" inline>
                Create signing key
              </Unavailable>
            ) : (
              <SubmitButton className="btn btn-md" pendingLabel="Creating…">
                Create signing key
              </SubmitButton>
            )}
          </ActionForm>
        </div>
      )}
    </section>
  );
}
