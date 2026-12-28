"use client";

import { useEffect, useId, useRef, useState } from "react";
import { codeHostTerms, type CodeHostKind } from "@gustwork/core/code-host";
import type { ActionResult } from "@/lib/result";

/**
 * A base branch input that suggests the repository's branches as you type (gustwork#207).
 * `suggest` asks the code host; when it can't answer the field is a plain text input, and the
 * branch is still checked when the form is saved.
 * The suggestions are a list of our own, not a `<datalist>`: a browser narrows a datalist to what
 * is already in the field, so a field that opens on `main` would offer nothing but `main`.
 */
export function BaseBranchField({
  name,
  defaultValue,
  suggest,
  hint,
}: {
  name: string;
  defaultValue: string;
  suggest: (query: string) => Promise<ActionResult<string[]>>;
  hint: React.ReactNode;
}) {
  const id = useId();
  const [value, setValue] = useState(defaultValue);
  const [options, setOptions] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  /** The option the arrow keys are on; -1 while the person is only typing. */
  const [active, setActive] = useState(-1);
  const asked = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const shown = open && options.length > 0;
  useEffect(() => {
    // In a dialog the field may sit at the bottom edge: bring the list, then the option the keys are on, into view.
    if (!shown) return;
    if (active >= 0) list.current?.children[active]?.scrollIntoView({ block: "nearest" });
    else list.current?.scrollIntoView({ block: "nearest" });
  }, [shown, active]);
  const ask = (query: string, wait: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const n = ++asked.current;
      void suggest(query)
        .then((found) => {
          // A slower answer to an earlier question never replaces a newer one.
          if (n !== asked.current || !found.ok) return;
          setOptions(found.data);
          setActive(-1);
        })
        .catch(() => {});
    }, wait);
  };
  const pick = (branch: string) => {
    setValue(branch);
    setOpen(false);
    setActive(-1);
  };
  return (
    <div className="field">
      <label htmlFor={`${id}-input`}>Base branch</label>
      <div className="branch-combo">
        <input
          id={`${id}-input`}
          name={name}
          className="input code"
          value={value}
          required
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={shown}
          aria-controls={`${id}-branches`}
          aria-activedescendant={shown && active >= 0 ? `${id}-branch-${active}` : undefined}
          aria-describedby={`${id}-hint`}
          // The first look lists any branches: the value already there would narrow it to itself.
          onFocus={() => {
            setOpen(true);
            if (asked.current === 0) ask("", 0);
          }}
          onClick={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onChange={(e) => {
            setValue(e.target.value);
            setOpen(true);
            ask(e.target.value, 250);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              if (!options.length) return;
              e.preventDefault();
              setOpen(true);
              setActive((a) => (shown ? (a + (e.key === "ArrowDown" ? 1 : a < 0 ? 0 : options.length - 1)) % options.length : 0));
            } else if (e.key === "Enter" && shown && active >= 0) {
              // Picks the branch; the next Enter submits the form.
              e.preventDefault();
              pick(options[active]!);
            } else if (e.key === "Escape" && shown) {
              // Closes the list only, not the dialog around it.
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
              setActive(-1);
            }
          }}
        />
        <ul ref={list} id={`${id}-branches`} role="listbox" aria-label="Branches" className="branch-list" hidden={!shown}>
          {options.map((b, i) => (
            <li
              key={b}
              id={`${id}-branch-${i}`}
              role="option"
              aria-selected={i === active}
              className="menu-item code"
              // Before the input loses focus, which would close the list.
              onMouseDown={(e) => {
                e.preventDefault();
                pick(b);
              }}
            >
              <span className="truncate">{b}</span>
            </li>
          ))}
        </ul>
      </div>
      <span id={`${id}-hint`} className="hint">
        {hint}
      </span>
    </div>
  );
}

/**
 * The repository and base branch of a new workspace. Once a repository is entered, the base
 * branch is filled in with its default branch on the code host (master, trunk, develop...),
 * unless the person typed one. Left empty, saving uses the host's default too.
 */
export function NewWorkspaceRepoFields({
  hosts,
  defaultBranch,
}: {
  /**
   * The code hosts the install reaches, the default first, each with what its repository field
   * accepts. With more than one (gustwork#212) the dialog asks which the repository is on.
   */
  hosts: { kind: CodeHostKind; name: string; placeholder: string; pattern: string; hint: string }[];
  defaultBranch: (repo: string, teamId: string, codeHost: string) => Promise<ActionResult<string | null>>;
}) {
  const id = useId();
  const [kind, setKind] = useState(hosts[0]?.kind ?? "github");
  const host = hosts.find((h) => h.kind === kind) ?? hosts[0]!;
  const t = codeHostTerms(host.kind);
  const [branch, setBranch] = useState("");
  /** The repository the branch was filled in from; empty when it wasn't. */
  const [filledFrom, setFilledFrom] = useState("");
  /** The person typed a branch of their own: it is never replaced. */
  const typed = useRef(false);
  const asked = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const look = (input: HTMLInputElement, wait: number) => {
    clearTimeout(timer.current);
    const repo = input.value.trim();
    if (typed.current || repo === filledFrom) return;
    // Another repository: the branch filled in from the last one says nothing about this one, even if
    // the host can't name this one's default. A new question also makes a late answer about the last one stale.
    if (filledFrom) {
      asked.current++;
      setBranch("");
      setFilledFrom("");
    }
    if (!repo || !input.validity.valid) return;
    const team = input.form?.elements.namedItem("teamId");
    const teamId = team instanceof HTMLSelectElement ? team.value : "";
    const codeHost = hosts.length > 1 ? kind : "";
    timer.current = setTimeout(() => {
      const n = ++asked.current;
      void defaultBranch(repo, teamId, codeHost)
        .then((r) => {
          const found = r.ok ? r.data : null;
          // The person may have typed a branch while the host was asked.
          if (n !== asked.current || !found || typed.current) return;
          setBranch(found);
          setFilledFrom(repo);
        })
        .catch(() => {});
    }, wait);
  };
  return (
    <>
      {hosts.length > 1 && (
        <label className="field">
          Code host
          <select
            name="codeHost"
            className="select"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as CodeHostKind);
              // Another host: a branch filled in from the last one's answer says nothing here.
              asked.current++;
              if (!typed.current) setBranch("");
              setFilledFrom("");
            }}
          >
            {hosts.map((h) => (
              <option key={h.kind} value={h.kind}>
                {h.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="field">
        Repository
        <input name="repo" className="input" placeholder={host.placeholder} required pattern={host.pattern} autoComplete="off" spellCheck={false} onChange={(e) => look(e.target, 600)} onBlur={(e) => look(e.target, 0)} />
        <span className="hint">{host.hint}</span>
      </label>
      {/* Side by side when there is room; at 320px the base branch moves under the name instead of squeezing it. */}
      <div className="row" style={{ alignItems: "start", gap: 12, flexWrap: "wrap" }}>
        <label className="field" style={{ flex: "3 1 120px", minWidth: 0 }}>
          Name
          <input name="name" className="input" placeholder="Payments API" />
        </label>
        <label className="field" style={{ flex: "1 1 180px", maxWidth: "100%" }}>
          Base branch
          <input
            name="baseBranch"
            className="input code"
            placeholder="main"
            value={branch}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            aria-describedby={`${id}-hint`}
            onChange={(e) => {
              setBranch(e.target.value);
              // Emptied again: the next repository may fill it in.
              typed.current = e.target.value !== "";
              setFilledFrom("");
            }}
          />
          <span id={`${id}-hint`} className="hint" aria-live="polite">
            {filledFrom ? `The default branch on ${t.name}.` : `Empty uses the repository's default branch.`}
          </span>
        </label>
      </div>
    </>
  );
}
