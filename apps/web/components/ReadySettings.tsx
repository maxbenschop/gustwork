import type { workspaces } from "@gustwork/db";
import { setReadySettings } from "@/app/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Unavailable } from "@/components/Unavailable";
import { hostTerms } from "@/lib/code-host";

/**
 * Whether the agent first gets one attempt at the blocking findings of Gustwork's review (gustwork#16),
 * and whether runs take their own draft pull requests out of draft (gustwork#204). `blocked` is why
 * this person can't change it, if they can't.
 */
export async function ReadySettings({ ws, blocked }: { ws: typeof workspaces.$inferSelect; blocked: string | null }) {
  const t = await hostTerms(ws);
  return (
    <section className="section" aria-labelledby="ws-ready">
      <h2 className="section-title" id="ws-ready">
        Ready for review
      </h2>
      <p className="section-desc">
        Agents open every {t.change} as a draft, and {t.name} asks nobody to review a draft. Someone with Hand off to agents can mark each one ready from its run or the review inbox. Applies to runs
        that start after you save.
      </p>
      <ActionForm action={setReadySettings.bind(null, ws.id)} success="Ready for review settings saved" keepValues inlineError className="stack" style={{ gap: 14 }}>
        <fieldset className="stack" style={{ gap: 14, border: 0, padding: 0, margin: 0 }} disabled={!!blocked}>
          <label className="choice-row">
            <input type="checkbox" name="fixFindings" defaultChecked={ws.fixFindings} />
            <span>
              <strong>Fix blocking findings once before asking for review</strong>
              <span className="hint">
                When Gustwork&apos;s review finds a blocking problem in a {t.change} its agent opened, the agent gets one attempt to fix it. This uses more model budget. Anything left stays a draft.
              </span>
            </span>
          </label>
          <label className="choice-row">
            <input type="checkbox" name="whenGreen" defaultChecked={ws.readyWhenGreen} />
            <span>
              <strong>Mark ready when CI passes and Gustwork&apos;s review has no blocking findings</strong>
              <span className="hint">
                The run marks the {t.abbr} ready itself, and {t.name} asks its reviewers. A {t.abbr} that CI didn&apos;t check or left failing, that Gustwork didn&apos;t review, or that has a blocking
                finding stays a draft. Agents never merge.
              </span>
            </span>
          </label>
        </fieldset>
        <div className="row">
          {blocked ? (
            <Unavailable reason={blocked} className="btn btn-md" inline>
              Save ready for review settings
            </Unavailable>
          ) : (
            <SubmitButton className="btn btn-md" pendingLabel="Saving…">
              Save ready for review settings
            </SubmitButton>
          )}
        </div>
      </ActionForm>
    </section>
  );
}
