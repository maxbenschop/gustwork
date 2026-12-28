"use client";

import type { Culprit, DiffFile } from "@gustwork/core";
import { useMemo, useRef, useState } from "react";
import { ActionForm, type FormAction, SubmitButton } from "@/components/forms";

const MARK = { add: "+", del: "-", ctx: " " } as const;

interface Selection {
  file: number;
  /** Indexes into the file's lines: where the selection started and where it ends. */
  anchor: number;
  focus: number;
}

/**
 * The diff of an incident PR with selectable lines. Click a line (Shift+click to extend),
 * or move with the arrow keys and extend with Shift+arrow, then describe the bug in one sentence.
 * With `readOnly` it only shows the diff with the saved culprit highlighted.
 */
export function CulpritPicker({ files, culprit, action, readOnly }: { files: DiffFile[]; culprit: Culprit | null; action: FormAction; readOnly?: string | null }) {
  const flat = useMemo(() => files.map((f) => f.hunks.flatMap((h, hi) => h.lines.map((l, li) => ({ ...l, hunk: hi, first: li === 0 })))), [files]);
  const [sel, setSel] = useState<Selection | null>(() => {
    if (!culprit) return null;
    const file = files.findIndex((f) => f.path === culprit.path);
    if (file < 0) return null;
    const idx = flat[file]!.map((l, i) => (l.line >= culprit.startLine && l.line <= culprit.endLine ? i : -1)).filter((i) => i >= 0);
    return idx.length ? { file, anchor: idx[0]!, focus: idx.at(-1)! } : null;
  });
  const refs = useRef(new Map<string, HTMLDivElement>());

  const range = sel && { from: Math.min(sel.anchor, sel.focus), to: Math.max(sel.anchor, sel.focus) };
  const picked = sel && range ? flat[sel.file]!.slice(range.from, range.to + 1) : [];
  const startLine = picked.length ? Math.min(...picked.map((l) => l.line)) : null;
  const endLine = picked.length ? Math.max(...picked.map((l) => l.line)) : null;
  const path = sel ? files[sel.file]!.path : "";
  const summary = sel && startLine !== null ? `${startLine === endLine ? `Line ${startLine}` : `Lines ${startLine} to ${endLine}`} of ${path} selected` : "No lines selected";

  const select = (file: number, index: number, extend: boolean) => {
    if (readOnly) return;
    setSel((cur) => (extend && cur && cur.file === file ? { ...cur, focus: index } : { file, anchor: index, focus: index }));
    refs.current.get(`${file}:${index}`)?.focus();
  };
  const onKey = (e: React.KeyboardEvent, file: number, index: number) => {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (step) {
      const next = index + step;
      if (next < 0 || next >= flat[file]!.length) return;
      e.preventDefault();
      if (e.shiftKey || !readOnly) select(file, next, e.shiftKey);
      refs.current.get(`${file}:${next}`)?.focus();
    } else if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      select(file, index, e.shiftKey);
    }
  };
  // One tab stop for the whole diff: the selection's end, or the first line.
  const tabStop = sel ? `${sel.file}:${sel.focus}` : "0:0";

  return (
    <div className="stack">
      {!readOnly && <p className="muted">Click the lines that caused the problem. Shift+click, or Shift with the arrow keys, selects a range.</p>}
      {files.map((f, fi) => (
        <section key={f.path} className="diff" aria-label={f.path}>
          <h3 className="diff-file code">{f.path}</h3>
          <div role="listbox" aria-multiselectable="true" aria-label={`Lines of ${f.path}`} className="diff-lines">
            {flat[fi]!.map((l, i) => {
              const on = !!sel && sel.file === fi && !!range && i >= range.from && i <= range.to;
              const key = `${fi}:${i}`;
              return (
                <div key={i}>
                  {l.first && <div className="diff-hunk code">{f.hunks[l.hunk]!.header}</div>}
                  <div
                    ref={(el) => void (el ? refs.current.set(key, el) : refs.current.delete(key))}
                    role="option"
                    aria-selected={on}
                    tabIndex={key === tabStop ? 0 : -1}
                    className="diff-line code"
                    data-kind={l.kind}
                    onClick={(e) => select(fi, i, e.shiftKey)}
                    onKeyDown={(e) => onKey(e, fi, i)}
                  >
                    <span className="diff-num">{l.kind === "del" ? "" : l.line}</span>
                    <span className="diff-mark" aria-hidden="true">
                      {MARK[l.kind]}
                    </span>
                    <span className="sr-only">{l.kind === "add" ? "Added: " : l.kind === "del" ? "Removed: " : ""}</span>
                    <span className="diff-text">{l.text || " "}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ))}
      {readOnly ? (
        <p className="muted">{culprit ? `Culprit: ${culprit.note}` : readOnly}</p>
      ) : (
        <ActionForm action={action} success="Culprit saved" keepValues className="culprit-bar">
          <input type="hidden" name="path" value={path} />
          <input type="hidden" name="startLine" value={startLine ?? ""} />
          <input type="hidden" name="endLine" value={endLine ?? ""} />
          <p role="status" className="muted">
            {summary}
          </p>
          <label className="field grow">
            What went wrong, in one sentence
            <input name="note" className="input" defaultValue={culprit?.note ?? ""} placeholder="Double-counted refunds when currency differs" required maxLength={300} />
          </label>
          <SubmitButton pendingLabel="Saving…" disabled={startLine === null}>
            Save culprit
          </SubmitButton>
        </ActionForm>
      )}
    </div>
  );
}
