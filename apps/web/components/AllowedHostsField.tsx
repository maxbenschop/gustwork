"use client";

import { EGRESS_PRESETS, type EgressPreset } from "@gustwork/egress/presets";
import { useEffect, useId, useRef, useState } from "react";
import { Badge } from "@/components/StatusPill";

const lines = (text: string) => text.split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
const holds = (text: string, p: EgressPreset) => {
  const have = new Set(lines(text));
  return p.hosts.every((h) => have.has(h));
};

/**
 * An environment's allowed hosts: one per line, plus presets that add a reviewed list of hosts
 * in one step. Ticking a preset appends its hosts to the list, where they stay visible and
 * editable; a preset shows as ticked while every one of its hosts is in the list. Only the
 * list is posted (`allowedHosts`), so the server checks and audits exactly what was saved.
 */
export function AllowedHostsField({ initial, suggest, focusHost }: { initial: string[]; suggest?: { presetId: string; host: string }; focusHost?: boolean }) {
  const id = useId();
  const initialText = initial.join("\n");
  const [text, setText] = useState(initialText);
  // Until someone edits the list it follows `initial`, so a save that refreshes the page shows the
  // saved list. The dialog resets its form after a successful save; a controlled textarea ignores
  // that, so the reset is applied here, or "Add environment" would open on the last list added.
  const [touched, setTouched] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const latest = useRef(initialText);
  latest.current = initialText;
  useEffect(() => {
    if (!touched) setText(initialText);
  }, [initialText, touched]);
  // Arriving from a blocked request: show what changed. The dialog focuses the suggested preset,
  // so its badge is in view, or else the list, with the caret after the blocked host at its end.
  useEffect(() => {
    const t = area.current;
    if (!focusHost || !t) return;
    t.setSelectionRange(t.value.length, t.value.length);
    t.scrollTop = t.scrollHeight;
  }, [focusHost]);
  useEffect(() => {
    const form = area.current?.form;
    if (!form) return;
    const onReset = () => {
      setTouched(false);
      setText(latest.current);
    };
    form.addEventListener("reset", onReset);
    return () => form.removeEventListener("reset", onReset);
  }, []);

  const edit = (next: string | ((t: string) => string)) => {
    setTouched(true);
    setText(next);
  };

  const toggle = (p: EgressPreset, on: boolean) =>
    edit((t) => {
      const current = lines(t);
      if (on) return [...current, ...p.hosts.filter((h) => !current.includes(h))].join("\n");
      // Keep hosts another ticked preset still needs.
      const kept = new Set(EGRESS_PRESETS.filter((o) => o.id !== p.id && holds(t, o)).flatMap((o) => o.hosts));
      return current.filter((h) => kept.has(h) || !p.hosts.includes(h)).join("\n");
    });

  return (
    <>
      <fieldset className="choice host-presets" aria-describedby={`${id}-hint`}>
        <legend>Presets</legend>
        <span className="hint" id={`${id}-hint`}>
          Ticking a preset adds its hosts to the list below. Unticking removes them, including any that were on the list before.
        </span>
        {EGRESS_PRESETS.map((p) => (
          <label key={p.id} className="choice-row">
            <input autoFocus={focusHost && suggest?.presetId === p.id} type="checkbox" checked={holds(text, p)} onChange={(e) => toggle(p, e.target.checked)} aria-describedby={`${id}-${p.id}`} />
            <span>
              <strong>
                {p.name} {suggest?.presetId === p.id && <Badge tone="info">Suggested</Badge>}
              </strong>
              <span className="hint" id={`${id}-${p.id}`}>
                {p.description}: <span className="code">{p.hosts.join(", ")}</span>
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <label className="field">
        Allowed hosts
        <textarea
          name="allowedHosts"
          className="textarea code"
          rows={8}
          ref={area}
          value={text}
          onChange={(e) => edit(e.target.value)}
          placeholder="registry.npmjs.org"
          spellCheck={false}
          autoComplete="off"
          autoFocus={focusHost && !suggest}
        />
        <span className="hint">
          One per line. Presets add their hosts here, where you can edit them. <code>*.example.com</code> covers subdomains; add <code>:port</code> for ports
          other than 80 and 443. The model gateway and the git host are always allowed. Everything else is blocked and shows up in the run&rsquo;s activity.
        </span>
      </label>
    </>
  );
}
