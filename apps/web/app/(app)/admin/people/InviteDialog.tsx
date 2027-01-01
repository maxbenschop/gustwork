"use client";

import { emailError, parseEmails } from "@gustwork/core/emails";
import { UserPlus, X } from "lucide-react";
import { useId, useRef, useState } from "react";
import { CopyButton } from "@/components/CopyButton";
import { Unavailable } from "@/components/Unavailable";
import type { RoleOption } from "@/lib/people";
import { createInvites, resetInviteLink, setInviteLink, type InviteResult } from "./actions";
import { RoleRadios } from "./RoleRadios";
import { ConfirmDialog } from "@/components/Dialog";
import { ActionForm, SubmitButton } from "@/components/forms";

export interface InviteLinkSettings {
  enabled: boolean;
  domains: string[];
  /** Those of `domains` that are public email services, where anyone can get an address. New ones are refused. */
  shared: string[];
  /** "/join/<token>", or null when the link has never been turned on. */
  path: string | null;
}

/**
 * "Invite people": many emails as chips, a role, optional teams,
 * then one link per person to copy, emailed too when email is set up. Admins also manage the shared
 * invite link below a hairline.
 */
export function InviteDialog(props: {
  unavailable: string | null;
  primary?: boolean;
  roles: RoleOption[];
  teams: { id: string; name: string }[];
  defaultTeamIds: string[];
  /** Leads must pick one of their teams; admins may leave teams empty. */
  teamsRequired: boolean;
  /** Under the teams when they are required: whose teams these are. */
  teamsHint?: string;
  memberEmails: string[];
  pendingEmails: string[];
  emailConfigured: boolean;
  /** Null when the current person can't manage the shared link. */
  link: InviteLinkSettings | null;
  /** The company's likely email domain; empty when the person's own address doesn't tell. */
  suggestedDomain: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [chips, setChips] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [announce, setAnnounce] = useState("");
  const [result, setResult] = useState<InviteResult | null>(null);
  const hintId = useId();
  const members = new Set(props.memberEmails);
  const invited = new Set(props.pendingEmails);

  if (props.unavailable) {
    return (
      <Unavailable reason={props.unavailable} className="btn btn-primary btn-md">
        <UserPlus size={14} strokeWidth={2.25} /> Invite people
      </Unavailable>
    );
  }

  const skipReason = (e: string) => (members.has(e) ? "Already a member" : invited.has(e) ? "Already invited" : null);
  const addFrom = (text: string) => {
    const parsed = parseEmails(text).filter((p) => !chips.includes(p.email));
    if (!parsed.length) return;
    setChips((c) => [...c, ...parsed.map((p) => p.email)]);
    const bad = parsed.filter((p) => p.error).length;
    setAnnounce(`${parsed.length} added${bad ? `, ${bad} invalid` : ""}`);
  };
  const commitDraft = () => {
    if (draft.trim()) addFrom(draft);
    setDraft("");
  };
  const valid = chips.filter((c) => !emailError(c) && !skipReason(c));
  const firstError = chips.map((c) => emailError(c)).find(Boolean);

  const close = () => {
    ref.current?.close();
    setChips([]);
    setDraft("");
    setResult(null);
  };

  // Returns the action's result, so the form keeps the chosen role and teams and shows the error when it fails.
  const submit = async (fd: FormData) => {
    const all = [...chips, ...parseEmails(draft).map((p) => p.email)];
    fd.set("emails", all.join("\n"));
    const r = await createInvites(fd);
    if (r.ok) {
      setResult(r.data);
      setChips([]);
      setDraft("");
    }
    return r;
  };

  return (
    <>
      <button type="button" className="btn btn-primary btn-md" onClick={() => ref.current?.showModal()}>
        <UserPlus size={14} strokeWidth={2.25} /> Invite people
      </button>
      <dialog ref={ref} className="dialog" aria-labelledby={`${hintId}-title`} onClose={close}>
        <div className="dialog-head">
          <h2 className="dialog-title" id={`${hintId}-title`}>
            Invite people
          </h2>
          <button type="button" className="btn btn-ghost btn-icon" aria-label="Close" onClick={close}>
            <X size={16} />
          </button>
        </div>

        {result ? (
          <div className="dialog-body">
            {result.created.length > 0 ? (
              <>
                <p>{inviteSummary(result.created, props.emailConfigured)}</p>
                <ul className="link-list" role="list">
                  {result.created.map((c) => (
                    <li key={c.email}>
                      <span className="truncate">{c.email}</span>
                      <CopyButton text={c.path} label="Copy link" announce={`Invite link for ${c.email} copied`} />
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p>No new invites were created.</p>
            )}
            {result.skipped.length > 0 && (
              <div>
                <p className="muted">Skipped:</p>
                <ul className="link-list" role="list">
                  {result.skipped.map((s) => (
                    <li key={s.email}>
                      <span className="truncate">{s.email}</span>
                      <span className="faint">{s.reason}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <ActionForm action={submit} inlineError>
            <div className="dialog-body">
              {!props.emailConfigured && (
                <p className="warn-note" id={`${hintId}-smtp`}>
                  Email is not set up. Copy each invite link after creating it.
                </p>
              )}
              <div className="field">
                <label htmlFor={`${hintId}-emails`}>Emails</label>
                <div className="email-box" onClick={() => document.getElementById(`${hintId}-emails`)?.focus()}>
                  {chips.map((c) => {
                    const err = emailError(c);
                    const skip = err ? null : skipReason(c);
                    return (
                      <button
                        key={c}
                        type="button"
                        className="email-chip"
                        aria-label={`Remove ${c}`}
                        aria-invalid={err ? true : undefined}
                        data-skip={skip ? true : undefined}
                        title={err ?? skip ?? undefined}
                        onClick={(e) => {
                          e.stopPropagation();
                          setChips((cs) => cs.filter((x) => x !== c));
                        }}
                      >
                        {c}
                        {skip && <span className="badge" data-tone="neutral">{skip}</span>}
                        <X size={12} aria-hidden="true" />
                      </button>
                    );
                  })}
                  <textarea
                    id={`${hintId}-emails`}
                    rows={1}
                    value={draft}
                    placeholder={chips.length ? "" : "ana@acme.com, ben@acme.com"}
                    aria-describedby={`${hintId}-hint`}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (/[,;\n\s]$/.test(v)) {
                        addFrom(v);
                        setDraft("");
                      } else setDraft(v);
                    }}
                    onPaste={(e) => {
                      e.preventDefault();
                      addFrom(`${draft} ${e.clipboardData.getData("text")}`);
                      setDraft("");
                    }}
                    onBlur={commitDraft}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitDraft();
                      } else if (e.key === "Backspace" && !draft && chips.length) setChips((c) => c.slice(0, -1));
                    }}
                  />
                </div>
                <span className="hint" id={`${hintId}-hint`} role={firstError ? "alert" : undefined}>
                  {firstError ?? "Separate addresses with commas or new lines. Existing members are skipped."}
                </span>
                <span className="sr-only" role="status" aria-live="polite">
                  {announce}
                </span>
              </div>

              <RoleRadios options={props.roles} defaultValue="member" idPrefix={`${hintId}-role`} />

              {props.teams.length > 0 && (
                <fieldset className="field choice">
                  <legend>Teams{props.teamsRequired ? "" : " (optional)"}</legend>
                  {props.teams.map((t) => (
                    <label key={t.id} className="choice-row">
                      <input type="checkbox" name="teams" value={t.id} defaultChecked={props.defaultTeamIds.includes(t.id)} />
                      <span>{t.name}</span>
                    </label>
                  ))}
                  <span className="hint">{props.teamsRequired ? (props.teamsHint ?? "You can invite people into the teams you lead.") : "Members and viewers see only their teams' workspaces."}</span>
                </fieldset>
              )}
            </div>
            <div className="dialog-foot">
              <button type="button" className="btn btn-md" onClick={close}>
                Cancel
              </button>
              <SubmitButton pendingLabel={props.emailConfigured ? "Sending…" : "Creating…"} disabled={valid.length === 0 && !draft.trim()}>
                {props.emailConfigured ? "Send invites" : "Create invites"}
              </SubmitButton>
            </div>
          </ActionForm>
        )}

        {props.link && <InviteLinkSection link={props.link} suggestedDomain={props.suggestedDomain} />}
        {result && (
          <div className="dialog-foot">
            <button type="button" className="btn btn-md" onClick={() => setResult(null)}>
              Invite more
            </button>
            <button type="button" className="btn btn-md btn-primary" onClick={close}>
              Done
            </button>
          </div>
        )}
      </dialog>
    </>
  );
}

/** The shared link: off by default; anyone in the listed domains joins as a Member, others ask to join. */
function InviteLinkSection({ link, suggestedDomain }: { link: InviteLinkSettings; suggestedDomain: string }) {
  const [enabled, setEnabled] = useState(link.enabled);
  const [domains, setDomains] = useState(link.domains.join(", ") || suggestedDomain);
  const label = domains.trim() ? domains.split(/[\s,;]+/).filter(Boolean).map((d) => `@${d.replace(/^@/, "")}`).join(" or ") : null;
  return (
    <div className="dialog-body" style={{ borderTop: "1px solid var(--border)", paddingTop: 16 }}>
      {link.enabled && link.shared.length > 0 && (
        <div className="banner" data-tone="warn" role="status">
          <strong>Anyone can join with this link</strong>
          {link.shared.join(" and ")} {link.shared.length === 1 ? "is a public email service" : "are public email services"}: anybody who has the link can get an address there and join as a member. Remove {link.shared.length === 1 ? "it" : "them"} or turn the link off, and invite people by email instead.
        </div>
      )}
      <ActionForm action={setInviteLink} success="Link settings saved" keepValues className="stack">
        <label className="switch-row">
          <input type="checkbox" role="switch" name="enabled" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <span>
            Anyone with {label ? `an ${label} email` : "your company's email domain"} can join as a member
            <span className="hint" style={{ display: "block" }}>
              Anyone else who opens the link can ask to join. Admins and the team&rsquo;s leads approve.
            </span>
          </span>
        </label>
        <label className="field">
          Email domains
          <input name="domains" className="input" value={domains} onChange={(e) => setDomains(e.target.value)} placeholder="acme.com" />
        </label>
        <div>
          <SubmitButton className="btn" pendingLabel="Saving…">
            Save link settings
          </SubmitButton>
        </div>
      </ActionForm>
      {link.path && (
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          {link.enabled && <CopyButton text={link.path} />}
          <ConfirmDialog
            trigger="Reset link"
            triggerClassName="btn btn-ghost"
            title="Reset the invite link?"
            consequences={<p>The current link stops working for everyone who has it. People who already joined are not affected. Share the new link with anyone who still needs to join.</p>}
            confirmLabel="Reset link"
            pendingLabel="Resetting…"
            successMessage="The old link no longer works"
            action={() => resetInviteLink()}
          />
        </div>
      )}
    </div>
  );
}

/** What the dialog says after creating invites: emailed, or links to send by hand, and which emails didn't go out. */
function inviteSummary(created: InviteResult["created"], emailConfigured: boolean): string {
  const n = created.length;
  if (!emailConfigured) return `${n === 1 ? "1 invite created." : `${n} invites created.`} Send each person their link. Links expire in 7 days.`;
  const failed = created.filter((c) => !c.emailed).map((c) => c.email);
  const sent = n - failed.length;
  const head = sent === n ? (n === 1 ? "1 invite sent by email." : `${n} invites sent by email.`) : `${sent} of ${n} invites sent by email.`;
  return failed.length ? `${head} Gustwork couldn't email ${failed.join(", ")}: copy ${failed.length === 1 ? "that link" : "those links"} and send ${failed.length === 1 ? "it" : "them"} yourself. Links expire in 7 days.` : `${head} Links expire in 7 days. A link you copy here asks the person to confirm their email address.`;
}
