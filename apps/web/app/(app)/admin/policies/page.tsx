import Link from "next/link";
import { DEFAULT_BRANCH_PATTERN, RUN_BRANCH_PREFIX } from "@gustwork/core/branch-pattern";
import { effectiveIssueStarters, DEFAULT_MODEL_ENDPOINTS, MAX_REQUIRED_APPROVALS, MAX_UNIT_WEIGHT, PUBLIC_MODEL_APIS, builtinRole, unitRoleKeys } from "@gustwork/core";
import { DEFAULT_ALLOWED_HOSTS } from "@gustwork/egress/allowlist";
import { BranchPatternField } from "@/components/BranchPatternField";
import { ActionForm, SubmitButton } from "@/components/forms";
import { IssueStarterChoices } from "@/components/IssueStarterChoices";
import { PageHeader } from "@/components/PageHeader";
import { Unavailable } from "@/components/Unavailable";
import { customRoles, denial, organization } from "@/lib/auth";
import { reviewerPresets } from "@/lib/reviewers";
import { githubLinkAvailable } from "@/lib/sign-in-options";
import { unitList } from "@/lib/units";
import { setOrganizationPolicy } from "./actions";

export const metadata = { title: "Policies" };

/**
 * Admin → Policies (docs/business-units.md): rules for the whole organization that no team or
 * business unit can override. Anyone can read them; changing them needs the role's own
 * permission to manage models, environments and reviewers.
 */
export default async function PoliciesPage() {
  const [org, denials, presets, units, custom, membersDenied] = await Promise.all([
    organization(),
    Promise.all([denial("manage_models"), denial("manage_environments"), denial("manage_reviewers")]),
    reviewerPresets(),
    unitList(),
    customRoles(),
    denial("manage_members"),
  ]);
  const readOnly = denials.find(Boolean) ?? null;
  const starters = effectiveIssueStarters(null, org.issueStarters);
  const canLink = await githubLinkAvailable(org);
  const policy = org.policy;
  const required = new Set(policy.requiredReviewers ?? []);
  const workerIdentity = new Set(policy.unitWorkerIdentity ?? []);
  const runLimits = policy.unitRunLimits ?? {};
  const weights = policy.unitWeights ?? {};
  const warmLimits = policy.unitWarmLimits ?? {};
  const unitRoles = new Set(unitRoleKeys(policy));
  // Admin and Owner are never offered: a unit's admin can't make anyone an organization admin.
  const roleChoices = [
    { key: "member", name: builtinRole("member").label },
    { key: "viewer", name: builtinRole("viewer").label },
    ...custom.map((r) => ({ key: r.id, name: r.name })),
  ];

  return (
    <div className="page page-read">
      <PageHeader title="Policies" description="Rules for the whole organization. Teams and business units work inside them and can't change them." />
      {readOnly && (
        <p className="form-note" style={{ marginBottom: 16 }}>
          {readOnly}
        </p>
      )}
      <ActionForm action={setOrganizationPolicy} success="Policies saved" keepValues inlineError className="stack">
        <fieldset disabled={!!readOnly} className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
          <section className="section" aria-labelledby="policy-models">
            <div className="section-head">
              <h2 id="policy-models" className="section-title">
                Allowed models
              </h2>
            </div>
            <p className="section-desc">
              Runs may only use models whose name matches a line here, whichever provider offers them and whoever owns that provider. Use * for any characters, as in claude-*. Leave it empty to
              allow every model. Checked when a run is created and again when it starts.
            </p>
            <label className="field">
              <span className="sr-only">Allowed models</span>
              <textarea name="allowedModels" className="textarea code" rows={4} defaultValue={(policy.allowedModels ?? []).join("\n")} placeholder="Every model" />
            </label>
          </section>

          <section className="section" aria-labelledby="policy-egress">
            <div className="section-head">
              <h2 id="policy-egress" className="section-title">
                Egress ceiling for business units
              </h2>
            </div>
            <p className="section-desc">
              The most an environment owned by a business unit may let its sandboxes reach, and where a unit&rsquo;s own tool servers may be. A unit&rsquo;s admin can allow fewer hosts, never more. One host per line; *.example.com covers
              subdomains. Leave it empty for the built-in package registries ({DEFAULT_ALLOWED_HOSTS.length} hosts). The organization&rsquo;s own environments are set on{" "}
              <Link href="/admin/environments" className="link">
                Environments
              </Link>
              .
            </p>
            <label className="field">
              <span className="sr-only">Hosts business units may allow</span>
              <textarea name="unitEgress" className="textarea code" rows={5} defaultValue={(policy.unitEgress ?? []).join("\n")} placeholder={DEFAULT_ALLOWED_HOSTS.slice(0, 3).join("\n")} />
            </label>
          </section>

          <section className="section" aria-labelledby="policy-model-endpoints">
            <div className="section-head">
              <h2 id="policy-model-endpoints" className="section-title">
                Model providers of business units
              </h2>
            </div>
            <p className="section-desc">
              Where a business unit&rsquo;s own model providers may send requests. One host per line; *.example.com covers subdomains. A Bedrock or Vertex AI endpoint names its region, as in
              bedrock-runtime.eu-west-1.amazonaws.com. Leave it empty for the public model APIs: {PUBLIC_MODEL_APIS.join(" and ")} for API providers, the endpoint its region implies for Bedrock and Vertex AI providers, and the Azure OpenAI domains for Azure OpenAI providers. Checked when a provider is saved and again before every run.
            </p>
            <label className="field">
              <span className="sr-only">Approved model endpoints for business units</span>
              <textarea name="unitModelEndpoints" className="textarea code" rows={4} defaultValue={(policy.unitModelEndpoints ?? []).join("\n")} placeholder={DEFAULT_MODEL_ENDPOINTS.slice(0, 3).join("\n")} />
            </label>
            <p className="section-desc">
              A provider on the worker&rsquo;s own cloud identity spends from this install&rsquo;s cloud account. Business units can only use it when they are ticked here; others store credentials with
              the provider.
            </p>
            {units.length === 0 ? (
              <p className="dim">No business units are set up.</p>
            ) : (
              <div className="row" style={{ gap: 16, flexWrap: "wrap" }}>
                {units.map((u) => (
                  <label key={u.id} className="row" style={{ gap: 6 }}>
                    <input type="checkbox" name="unitWorkerIdentity" value={u.id} defaultChecked={workerIdentity.has(u.id)} /> <span>{u.name}</span>
                  </label>
                ))}
              </div>
            )}
          </section>

          <section className="section" aria-labelledby="policy-images">
            <div className="section-head">
              <h2 id="policy-images" className="section-title">
                Approved sandbox images
              </h2>
            </div>
            <p className="section-desc">
              The container images an environment owned by a business unit may use. One per line: a registry, as in ghcr.io, allows every image on it; a pattern, as in ghcr.io/acme/*, allows
              matching images, whatever their tag. Docker Hub images are written docker.io/library/node. Leave it empty to allow any image. Checked when an environment is saved and again
              before every sandbox starts.
            </p>
            <label className="field">
              <span className="sr-only">Approved sandbox images</span>
              <textarea name="unitImages" className="textarea code" rows={4} defaultValue={(policy.unitImages ?? []).join("\n")} placeholder={"ghcr.io/acme/*\ndocker.io/library/node"} />
            </label>
          </section>

          <section className="section" aria-labelledby="policy-unit-runs">
            <div className="section-head">
              <h2 id="policy-unit-runs" className="section-title">
                Run capacity per unit
              </h2>
            </div>
            <p className="section-desc">
              How the workers are shared between business units. The queue takes turns between units, then between each unit&rsquo;s teams, so a unit with many teams gets no more than one with
              few. Teams outside a unit take their turn together as one more.
            </p>
            <ul className="section-desc stack" style={{ gap: 4, paddingLeft: 18 }}>
              <li>
                <strong>Runs at once</strong>: the most runs a unit&rsquo;s teams may have going together. The rest wait in the queue, and its teams can only set their own limit at or below
                it. Empty: no cap. Runs already going are not stopped.
              </li>
              <li>
                <strong>Queue share</strong>: how many turns the unit gets for each one of the others. 2 gives it twice the share. Empty: 1.
              </li>
              <li>
                <strong>Warm sandboxes</strong>: the most idle sandboxes each worker keeps ready for all of the unit&rsquo;s environments together. 0 turns them off. Empty: each
                environment&rsquo;s own warm pool.
              </li>
            </ul>
            {units.length === 0 ? (
              <p className="dim">No business units are set up.</p>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Business unit</th>
                      <th>Runs at once</th>
                      <th>Queue share</th>
                      <th>Warm sandboxes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {units.map((u) => (
                      <tr key={u.id}>
                        <td className="strong" title={u.name}>
                          {u.name}
                        </td>
                        <td>
                          <input
                            name={`unitRunLimit:${u.id}`}
                            aria-label={`Runs at once for ${u.name}`}
                            className="input"
                            type="number"
                            min={1}
                            max={10000}
                            step={1}
                            inputMode="numeric"
                            defaultValue={runLimits[u.id] ?? ""}
                            placeholder="No cap"
                            autoComplete="off"
                            style={{ width: 112 }}
                          />
                        </td>
                        <td>
                          <input
                            name={`unitWeight:${u.id}`}
                            aria-label={`Queue share for ${u.name}`}
                            className="input"
                            type="number"
                            min={1}
                            max={MAX_UNIT_WEIGHT}
                            step={1}
                            inputMode="numeric"
                            defaultValue={weights[u.id] ?? ""}
                            placeholder="1"
                            autoComplete="off"
                            style={{ width: 112 }}
                          />
                        </td>
                        <td>
                          <input
                            name={`unitWarmLimit:${u.id}`}
                            aria-label={`Warm sandboxes for ${u.name}`}
                            className="input"
                            type="number"
                            min={0}
                            max={1000}
                            step={1}
                            inputMode="numeric"
                            defaultValue={warmLimits[u.id] ?? ""}
                            placeholder="No cap"
                            autoComplete="off"
                            style={{ width: 112 }}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="section" aria-labelledby="policy-approvals">
            <div className="section-head">
              <h2 id="policy-approvals" className="section-title">
                Minimum plan approvals
              </h2>
            </div>
            <p className="section-desc">
              The fewest approvals a plan needs before hand-off in a workspace of a business unit&rsquo;s team, whatever the workspace&rsquo;s own setting. With a minimum, admins of those
              workspaces can&rsquo;t hand off without approval. The organization&rsquo;s own workspaces keep their settings.
            </p>
            <label className="field" style={{ maxWidth: 240 }}>
              <span className="sr-only">Minimum plan approvals</span>
              <select name="minPlanApprovals" className="select" defaultValue={String(policy.minPlanApprovals ?? 0)}>
                <option value="0">No minimum</option>
                {Array.from({ length: MAX_REQUIRED_APPROVALS }, (_, i) => (
                  <option key={i + 1} value={String(i + 1)}>
                    At least {i + 1}
                  </option>
                ))}
              </select>
            </label>
          </section>

          <section className="section" aria-labelledby="policy-unit-roles">
            <div className="section-head">
              <h2 id="policy-unit-roles" className="section-title">
                Roles business units may give
              </h2>
            </div>
            <p className="section-desc">
              A business unit&rsquo;s admins can invite people into the unit&rsquo;s teams with these roles, and change the role of someone whose teams are all in the unit, never above their own
              role. Leads of a unit&rsquo;s team invite with these too. Admin and Owner stay with the organization.
              {membersDenied ? " Changing this also needs Manage members." : ""}
            </p>
            <input type="hidden" name="unitRolesShown" value="1" />
            <fieldset className="row" style={{ gap: 16, flexWrap: "wrap", border: 0, padding: 0, margin: 0 }} disabled={!!membersDenied}>
              <legend className="sr-only">Roles business units may give</legend>
              {roleChoices.map((r) => (
                <label key={r.key} className="row" style={{ gap: 6 }}>
                  <input type="checkbox" name="unitRoles" value={r.key} defaultChecked={unitRoles.has(r.key)} /> <span>{r.name}</span>
                </label>
              ))}
            </fieldset>
            {membersDenied &&
              [...unitRoles].map((k) => <input key={k} type="hidden" name="unitRoles" value={k} />)}
          </section>

          <section className="section" aria-labelledby="policy-reviewers">
            <div className="section-head">
              <h2 id="policy-reviewers" className="section-title">
                Required reviewers
              </h2>
            </div>
            <p className="section-desc">Every AI review runs these reviewers, on top of the ones its blueprint or workspace asks for. A workspace&rsquo;s review settings can add reviewers, not drop these.</p>
            {presets.length === 0 ? (
              <p className="dim">No reviewers are set up.</p>
            ) : (
              <div className="row" style={{ gap: 16, flexWrap: "wrap" }}>
                {presets.map((r) => (
                  <label key={r} className="row" style={{ gap: 6 }}>
                    <input type="checkbox" name="requiredReviewers" value={r} defaultChecked={required.has(r)} /> <span className="code">{r}</span>
                  </label>
                ))}
              </div>
            )}
          </section>

          <section className="section" aria-labelledby="policy-branches">
            <div className="section-head">
              <h2 id="policy-branches" className="section-title">
                Agent branch names
              </h2>
            </div>
            <p className="section-desc">
              How agents name the branches they push, for repositories whose rules only accept certain names. The fixed text before the first placeholder is the only place agents
              may push to. A workspace can set its own pattern in its settings. Runs already started keep their branch.
            </p>
            <BranchPatternField
              label="Pattern"
              value={org.branchPattern ?? ""}
              inherited={DEFAULT_BRANCH_PATTERN}
              parentPrefix={RUN_BRANCH_PREFIX}
              inheritNote={`Empty uses Gustwork's default.`}
            />
          </section>

          <section className="section" aria-labelledby="policy-starters">
            <div className="section-head">
              <h2 id="policy-starters" className="section-title">
                Starting work from GitHub
              </h2>
            </div>
            <p className="section-desc">
              Who can start work by labelling a GitHub issue or commenting <span className="code">/gustwork</span> on it. This is the default: a workspace can choose differently in its settings.
            </p>
            <IssueStarterChoices name="issueStarters" legend="Who can start work from issues" value={starters} canLink={canLink} />
          </section>

          <section className="section" aria-labelledby="policy-budgets">
            <div className="section-head">
              <h2 id="policy-budgets" className="section-title">
                Budget floors
              </h2>
            </div>
            <p className="section-desc">
              A budget the organization sets on a team or a provider, on{" "}
              <Link href="/admin/usage" className="link">
                Usage
              </Link>
              , is marked Organization. A business unit&rsquo;s admins can add stricter budgets, but can&rsquo;t remove it or move a workspace to a team the organization holds less tightly.
            </p>
          </section>

          <section className="section" aria-labelledby="policy-retention">
            <div className="section-head">
              <h2 id="policy-retention" className="section-title">
                Data retention
              </h2>
            </div>
            <p className="section-desc">
              How long sessions, run logs and model call bodies are kept is also set for the whole organization, by its owner, on{" "}
              <Link href="/admin/data" className="link">
                Data
              </Link>
              .
            </p>
          </section>
        </fieldset>
        <div className="row">
          {readOnly ? (
            <Unavailable reason={readOnly} className="btn btn-md" inline>
              Save policies
            </Unavailable>
          ) : (
            <SubmitButton pendingLabel="Saving…">Save policies</SubmitButton>
          )}
        </div>
      </ActionForm>
    </div>
  );
}
