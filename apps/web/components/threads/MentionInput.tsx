"use client";

import { mentionQuery } from "@gustwork/core/threads";
import { useId, useRef, useState } from "react";
import type { Person } from "./types";

/**
 * A comment box with @mention autocomplete, using the ARIA combobox pattern: the
 * textarea owns a listbox of matching people; arrows move, Enter or Tab picks,
 * Escape closes the list. Cmd/Ctrl+Enter submits.
 */
export function MentionInput(props: {
  value: string;
  onChange: (v: string) => void;
  people: Person[];
  label: string;
  placeholder?: string;
  autoFocus?: boolean;
  onSubmit: () => void;
  onCancel?: () => void;
  minHeight?: number;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const [q, setQ] = useState<{ start: number; query: string } | null>(null);
  const [active, setActive] = useState(0);
  const matches = q ? props.people.filter((p) => p.name.toLowerCase().split(/\s+/).some((w, i, all) => all.slice(i).join(" ").startsWith(q.query.toLowerCase()))).slice(0, 6) : [];
  // With no match, only hint while the query is one word: past a space it is ordinary text.
  const open = !!q && (matches.length > 0 || (q.query.length > 0 && !/\s/.test(q.query)));

  const read = (el: HTMLTextAreaElement) => {
    setQ(mentionQuery(el.value, el.selectionStart ?? el.value.length));
    setActive(0);
  };

  const pick = (p: Person) => {
    const el = ref.current;
    if (!el || !q) return;
    const caret = el.selectionStart ?? props.value.length;
    const next = `${props.value.slice(0, q.start)}@${p.name} ${props.value.slice(caret)}`;
    props.onChange(next);
    setQ(null);
    const at = q.start + p.name.length + 2;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(at, at);
    });
  };

  return (
    <div className="mention-input">
      <textarea
        ref={ref}
        autoFocus={props.autoFocus}
        className="textarea"
        style={{ minHeight: props.minHeight ?? 64 }}
        aria-label={props.label}
        placeholder={props.placeholder}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && matches[active] ? `${listId}-${matches[active].id}` : undefined}
        value={props.value}
        onChange={(e) => {
          props.onChange(e.target.value);
          read(e.target);
        }}
        onClick={(e) => read(e.currentTarget)}
        onBlur={() => setTimeout(() => setQ(null), 120)}
        onKeyDown={(e) => {
          if (open && matches.length) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setActive((a) => (a + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
              return;
            }
            if ((e.key === "Enter" && !e.metaKey && !e.ctrlKey) || e.key === "Tab") {
              e.preventDefault();
              pick(matches[active]!);
              return;
            }
          }
          if (e.key === "Escape") {
            e.preventDefault();
            if (open) setQ(null);
            else props.onCancel?.();
            return;
          }
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            props.onSubmit();
          }
        }}
      />
      <ul id={listId} role="listbox" aria-label="People" className="mention-list" hidden={!open}>
        {matches.map((p, i) => (
          <li
            key={p.id}
            id={`${listId}-${p.id}`}
            role="option"
            aria-selected={i === active}
            className="menu-item"
            onMouseDown={(e) => {
              e.preventDefault();
              pick(p);
            }}
          >
            <Avatar name={p.name} /> {p.name}
          </li>
        ))}
        {open && matches.length === 0 && <li className="faint mention-empty">No one in this organization is called “{q!.query}”.</li>}
      </ul>
    </div>
  );
}

export function Avatar({ name, agent }: { name: string; agent?: boolean }) {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
  return (
    <span className="avatar" data-agent={agent ? "true" : undefined} aria-hidden="true">
      {initials || "?"}
    </span>
  );
}
