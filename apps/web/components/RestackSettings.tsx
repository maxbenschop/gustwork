import { RESTACK_MODE_LABELS } from "@gustwork/core";
import type { workspaces } from "@gustwork/db";
import { setRestackSettings } from "@/app/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Unavailable } from "@/components/Unavailable";
import { hostTerms } from "@/lib/code-host";

/**
 * How the pull requests above a merged one are moved: rebased and force-pushed, or by merging
 * the new base in where the host forbids force-pushes (gustwork#205). `blocked` is why this person
 * can't change it, if they can't.
 */
export async function RestackSettings({ ws, blocked }: { ws: typeof workspaces.$inferSelect; blocked: string | null }) {
  const t = await hostTerms(ws);
  return (
    <section className="section" aria-labelledby="ws-restack">
      <h2 className="section-title" id="ws-restack">
        Restacking
      </h2>
      <p className="section-desc">
        When {t.abbr === "MR" ? "an" : "a"} {t.abbr} of a stack merges, Gustwork moves the open {t.abbrs} above it onto the branch it merged into. Applies to restacks that start after you save.
      </p>
      <ActionForm action={setRestackSettings.bind(null, ws.id)} success="Restacking settings saved" keepValues inlineError className="stack" style={{ gap: 14 }}>
        <fieldset className="field choice" disabled={!!blocked}>
          <legend>How to restack</legend>
          <label className="choice-row">
            <input type="radio" name="mode" value="rebase" defaultChecked={ws.restackMode !== "merge"} />
            <span>
              <strong>{RESTACK_MODE_LABELS.rebase}</strong>
              <span className="hint">
                Each {t.abbr} keeps only its own commits, in a straight line. Its branch is rewritten: {t.name} can mark earlier review comments outdated and, depending on its settings, dismiss
                approvals. Needs force-pushes allowed on agent branches.
              </span>
            </span>
          </label>
          <label className="choice-row">
            <input type="radio" name="mode" value="merge" defaultChecked={ws.restackMode === "merge"} />
            <span>
              <strong>{RESTACK_MODE_LABELS.merge}</strong>
              <span className="hint">
                Adds a merge commit to each {t.abbr} and pushes it like any other commit. Nothing is rewritten, so it works where force-pushes are forbidden, and reviewed commits stay as they are.
              </span>
            </span>
          </label>
        </fieldset>
        <div className="row">
          {blocked ? (
            <Unavailable reason={blocked} className="btn btn-md" inline>
              Save restacking settings
            </Unavailable>
          ) : (
            <SubmitButton className="btn btn-md" pendingLabel="Saving…">
              Save restacking settings
            </SubmitButton>
          )}
        </div>
      </ActionForm>
    </section>
  );
}
