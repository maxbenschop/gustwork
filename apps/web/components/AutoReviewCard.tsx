import type { workspaces } from "@gustwork/db";
import { setAutoReview } from "@/app/actions";
import { autoReviewModes } from "@/components/AutoReviewChoice";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Unavailable } from "@/components/Unavailable";
import { hostTerms } from "@/lib/code-host";
import type { ModelOption } from "@/lib/models";

/** The workspace's automatic review setting. `blocked` is why this person can't change it, if they can't. */
export async function AutoReviewSettings({
  ws,
  models,
  blocked,
  connected,
}: {
  ws: typeof workspaces.$inferSelect;
  models: ModelOption[];
  blocked: string | null;
  /** Whether this install hears about pull requests at all: by its code host's webhooks, or by asking GitHub every few minutes. */
  connected: boolean;
}) {
  const readOnly = Boolean(blocked);
  const t = await hostTerms(ws);
  return (
    <section className="section" aria-labelledby="ws-auto-review">
      <h2 className="section-title" id="ws-auto-review">
        Automatic reviews
      </h2>
      <p className="section-desc">Reviews {t.changes} when they are opened, and the new commits on every push after that.</p>
      {!connected && (
        <p className="warn-note" role="note" style={{ marginBottom: 12 }}>
          {t.name === "GitLab"
            ? "Not receiving merge requests yet: connect GitLab under Admin → Setup with an address GitLab can reach, or set up the webhook and GITLAB_WEBHOOK_SECRET (see docs/code-hosts.md)."
            : t.name === "Bitbucket"
              ? "Not receiving pull requests yet: connect Bitbucket under Admin → Setup with an address Bitbucket can reach, or set up the webhook and BITBUCKET_WEBHOOK_SECRET (see docs/code-hosts.md)."
              : t.name === "Azure DevOps"
                ? "Not receiving pull requests yet: connect Azure DevOps under Admin → Setup with an address Azure DevOps can reach, or set up the service hooks and AZURE_DEVOPS_WEBHOOK_SECRET (see docs/code-hosts.md)."
                : "Not receiving pull requests yet: connect GitHub under Admin → Setup with an address GitHub can reach, or set up the webhook and GITHUB_WEBHOOK_SECRET (see the README)."}
        </p>
      )}
      <ActionForm action={setAutoReview.bind(null, ws.id)} success="Automatic reviews saved" keepValues inlineError className="stack" style={{ gap: 12 }}>
        <label className="field">
          Review
          <select name="autoReview" defaultValue={ws.autoReview} className="select" disabled={readOnly} style={{ width: "100%", maxWidth: 360 }}>
            {autoReviewModes(t).map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Model
          <select name="model" defaultValue={ws.autoReviewModel ?? ""} className="select" disabled={readOnly} style={{ width: "100%", maxWidth: 360 }}>
            <option value="">First available model</option>
            {models.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="row" style={{ gap: 6 }}>
          <input type="checkbox" name="drafts" defaultChecked={ws.autoReviewDrafts} disabled={readOnly} /> Also review drafts
        </label>
        <label className="row" style={{ gap: 6 }}>
          <input type="checkbox" name="bots" defaultChecked={ws.autoReviewBots} disabled={readOnly} /> Also review {t.changes} from bots
        </label>
        <div className="row">
          {blocked ? (
            <Unavailable reason={blocked} className="btn btn-md" inline>
              Save automatic reviews
            </Unavailable>
          ) : (
            <SubmitButton className="btn btn-md" pendingLabel="Saving…">
              Save automatic reviews
            </SubmitButton>
          )}
        </div>
      </ActionForm>
    </section>
  );
}
