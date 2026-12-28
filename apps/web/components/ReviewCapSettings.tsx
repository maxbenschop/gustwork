import { MAX_REVIEW_CAP, reviewUnits } from "@gustwork/core";
import { reviewCapScopes, reviewLoad, type workspaces } from "@gustwork/db";
import { setReviewCap } from "@/app/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Unavailable } from "@/components/Unavailable";
import { hostTerms } from "@/lib/code-host";
import { db } from "@/lib/db";

/**
 * "Open agent pull requests awaiting review" (gustwork#214): a cap on how many agent pull requests wait
 * for review here before new hand-offs wait too. `blocked` is why this person can't change it, if they can't.
 */
export async function ReviewCapSettings({ ws, blocked }: { ws: typeof workspaces.$inferSelect; blocked: string | null }) {
  const t = await hostTerms();
  const [load, scopes] = await Promise.all([reviewLoad(db, [ws.id]), reviewCapScopes(db, ws.id)]);
  const now = reviewUnits(load);
  const team = scopes.find((s) => s.kind === "team");
  const usage = `Now ${now.open} open${now.starting ? `, and ${now.starting} ${now.starting === 1 ? "hand-off" : "hand-offs"} opening ${now.starting === 1 ? "one" : "theirs"}` : ""}.`;
  return (
    <section className="section" aria-labelledby="ws-review-cap">
      <h2 className="section-title" id="ws-review-cap">
        Review capacity
      </h2>
      <p className="section-desc">
        Agents can open {t.changes} faster than people review them. With a cap, a new hand-off waits once this many agent {t.changes} are open and not approved, and starts by itself when one is
        merged, closed or approved. Work already running is never stopped.
      </p>
      <ActionForm action={setReviewCap.bind(null, ws.id)} success="Review cap saved" keepValues inlineError className="stack" style={{ gap: 14 }}>
        <fieldset className="stack" style={{ gap: 14, border: 0, padding: 0, margin: 0 }} disabled={!!blocked}>
          <label className="field">
            Open agent {t.changes} awaiting review
            <input
              name="reviewCap"
              className="input"
              type="number"
              min={1}
              max={MAX_REVIEW_CAP}
              step={1}
              inputMode="numeric"
              defaultValue={ws.reviewCap ?? ""}
              placeholder="No cap"
              autoComplete="off"
              aria-describedby="ws-review-cap-hint"
              style={{ maxWidth: 160 }}
            />
            <span id="ws-review-cap-hint" className="hint">
              A stack counts once, and so does a hand-off still opening its {t.abbr}. {usage} Leave empty for no cap; clearing it starts every hand-off waiting here.
              {team ? ` The ${team.name ?? "team"} team also caps its workspaces at ${team.cap}.` : ""}
            </span>
          </label>
        </fieldset>
        <div className="row">
          {blocked ? (
            <Unavailable reason={blocked} className="btn btn-md" inline>
              Save review cap
            </Unavailable>
          ) : (
            <SubmitButton className="btn btn-md" pendingLabel="Saving…">
              Save review cap
            </SubmitButton>
          )}
        </div>
      </ActionForm>
    </section>
  );
}
