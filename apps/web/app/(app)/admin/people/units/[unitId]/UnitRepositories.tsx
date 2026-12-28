import { owningRule, repoMatches, type RepoRule } from "@gustwork/core";
import { codeRepos, repositoryOwners, workspaces } from "@gustwork/db";
import { asc } from "drizzle-orm";
import { ConfirmDialog } from "@/components/Dialog";
import { ActionForm, SubmitButton } from "@/components/forms";
import { db } from "@/lib/db";
import { addUnitRepository, removeUnitRepository, setUnitRepoSharing } from "../actions";

/*
 * Business unit > Repositories and Sharing > Repositories (gustwork#186, docs/business-units.md).
 * The repositories Gustwork knows are the code search index and the workspaces: counting matches
 * never calls the code host.
 */

async function knownRepos(): Promise<string[]> {
  const [indexed, ws] = await Promise.all([db.select({ repo: codeRepos.repo }).from(codeRepos), db.select({ repo: workspaces.repo }).from(workspaces)]);
  return [...new Set([...indexed, ...ws].map((r) => r.repo.toLowerCase()))].sort();
}

const repositories = (n: number) => (n === 0 ? "No known repository yet" : `${n} known ${n === 1 ? "repository" : "repositories"}`);

/** The repositories a unit owns: one row per name or pattern, with how many known repositories it decides. */
export async function UnitRepositories(props: { unit: { id: string; name: string }; readOnly: string | null }) {
  const { unit, readOnly } = props;
  const [rules, known] = await Promise.all([
    db.select({ id: repositoryOwners.id, pattern: repositoryOwners.pattern, unitId: repositoryOwners.unitId }).from(repositoryOwners).orderBy(asc(repositoryOwners.pattern)),
    knownRepos(),
  ]);
  const mine = rules.filter((r) => r.unitId === unit.id);
  // A repository counts for the rule that decides its owner, so a name taken by another unit's rule isn't counted twice.
  const decides = (rule: RepoRule & { id: string }) => known.filter((repo) => owningRule(repo, rules)?.id === rule.id).length;
  return (
    <section aria-labelledby="repos-title">
      <h2 id="repos-title" className="sr-only">
        Repositories
      </h2>
      <p className="muted" style={{ marginBottom: 16 }}>
        Repositories {unit.name} owns. Only {unit.name}&rsquo;s teams can create workspaces and docs sources on them, and only their runs find them in code search. A name wins over a pattern;
        of two patterns, the longer one wins.{readOnly ? " An organization admin assigns them." : ""}
      </p>
      {mine.length === 0 ? (
        <div className="empty">
          <strong>{unit.name} owns no repositories</strong>
          <p>Everything its teams use comes from the organization.</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Repository or pattern</th>
                <th>Matches</th>
                <th hidden={!!readOnly}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {mine.map((r) => (
                <tr key={r.id}>
                  <td>
                    <span className="code" style={{ overflowWrap: "anywhere" }}>
                      {r.pattern}
                    </span>
                  </td>
                  <td className="muted">{repositories(decides(r))}</td>
                  <td className="row-actions" hidden={!!readOnly}>
                    <div className="row end">
                      <ConfirmDialog
                        trigger={
                          <>
                            Remove<span className="sr-only"> {r.pattern}</span>
                          </>
                        }
                        triggerClassName="btn btn-ghost btn-danger-quiet"
                        title={`Remove ${r.pattern} from ${unit.name}?`}
                        consequences={
                          <p>
                            The repositories it matches become the organization&rsquo;s, unless another rule gives them to a unit. Teams the organization shares them with can then use them, and{" "}
                            {unit.name}&rsquo;s existing workspaces on them keep working.
                          </p>
                        }
                        confirmLabel="Remove repository"
                        pendingLabel="Removing…"
                        successMessage={`${r.pattern} removed from ${unit.name}`}
                        action={removeUnitRepository.bind(null, unit.id, r.id)}
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!readOnly && (
        <ActionForm action={addUnitRepository.bind(null, unit.id)} success={`Repository added to ${unit.name}`} inlineError className="row" style={{ marginTop: 16, gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
          <label className="field" style={{ flex: "1 1 240px", marginBottom: 0 }}>
            Repository or pattern
            <input name="pattern" className="input" placeholder="acme/payments-*" required autoComplete="off" spellCheck={false} maxLength={500} />
          </label>
          <SubmitButton className="btn btn-md" pendingLabel="Adding…">
            Add repository
          </SubmitButton>
        </ActionForm>
      )}
    </section>
  );
}

/** Sharing > Repositories: which of the organization's repositories the unit's teams may use. */
export async function UnitRepoSharing(props: { unit: { id: string; name: string; access: { repos?: string[] | null } }; readOnly: string | null }) {
  const { unit, readOnly } = props;
  const list = unit.access.repos;
  const [rules, known] = await Promise.all([db.select({ pattern: repositoryOwners.pattern, unitId: repositoryOwners.unitId }).from(repositoryOwners), knownRepos()]);
  const shared = list == null ? null : known.filter((repo) => !owningRule(repo, rules) && list.some((p) => repoMatches(p, repo))).length;
  return (
    <section aria-labelledby="repo-sharing-title" style={{ marginTop: 32 }}>
      <ActionForm action={setUnitRepoSharing.bind(null, unit.id)} success="Repositories saved" inlineError keepValues className="stack">
        <fieldset className="access-group" disabled={!!readOnly}>
          <legend className="perm-group-head">
            <h3 id="repo-sharing-title">Repositories</h3>
          </legend>
          <p className="muted">
            Which of the organization&rsquo;s repositories {unit.name}&rsquo;s teams may create workspaces and docs sources on and find in code search. Repositories {unit.name} owns are always
            its own.
          </p>
          <div className="row" style={{ gap: 20, flexWrap: "wrap" }}>
            <label className="row" style={{ gap: 6 }}>
              <input type="radio" name="reposMode" value="all" defaultChecked={list == null} /> Every repository the organization owns
            </label>
            <label className="row" style={{ gap: 6 }}>
              <input type="radio" name="reposMode" value="selected" defaultChecked={list != null} /> Only these
            </label>
          </div>
          <label className="field">
            One repository or pattern per line
            <textarea name="repos" className="input code" rows={4} defaultValue={(list ?? []).join("\n")} placeholder={"acme/shared-*\nacme/design-system"} spellCheck={false} aria-describedby="repo-sharing-hint" />
            <span className="hint" id="repo-sharing-hint">
              {shared === null ? "Ignored while every repository is shared." : shared === 0 ? "Matches no known repository the organization owns." : `Matches ${repositories(shared)} the organization owns.`}
            </span>
          </label>
        </fieldset>
        {!readOnly && (
          <div className="row">
            <SubmitButton className="btn btn-md" pendingLabel="Saving…">
              Save repositories
            </SubmitButton>
          </div>
        )}
      </ActionForm>
    </section>
  );
}
