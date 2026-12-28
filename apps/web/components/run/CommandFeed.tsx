"use client";

import { ArrowDownToLine } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export interface FeedLine {
  id: number;
  kind: "command" | "tool" | "text" | "output" | "error" | "step";
  text: string;
}

const FOLD_AFTER = 20;

/**
 * What the agent is doing, as a read-only terminal: its commands with a `$`
 * prefix, other tool calls, and step output folded after 20 lines.
 */
export function CommandFeed({ lines, live }: { lines: FeedLine[]; live: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [pinned, setPinned] = useState(true);
  const shown = errorsOnly ? lines.filter((l) => l.kind === "error") : lines;

  // Follow the output while the reader is at the end; stop as soon as they scroll up.
  useEffect(() => {
    if (pinned && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown.length, pinned]);

  return (
    <div className="terminal">
      <div className="terminal-bar">
        <span className="terminal-status">{live ? "Read-only. The agent keeps working while you watch." : "Read-only. What the agent ran."}</span>
        <label className="row" style={{ gap: 6, fontSize: 13 }}>
          <input type="checkbox" checked={errorsOnly} onChange={(e) => setErrorsOnly(e.target.checked)} /> Errors only
        </label>
        {!pinned && (
          <button
            type="button"
            className="btn btn-md"
            onClick={() => {
              setPinned(true);
              box.current?.scrollTo({ top: box.current.scrollHeight });
            }}
          >
            <ArrowDownToLine size={13} /> Jump to latest
          </button>
        )}
      </div>
      <div
        ref={box}
        className="terminal-screen feed"
        tabIndex={0}
        role="log"
        aria-label="Agent commands"
        aria-live="off"
        onScroll={(e) => {
          const el = e.currentTarget;
          setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
        }}
      >
        {shown.length === 0 && <p className="feed-empty">{errorsOnly ? "No errors so far." : "Nothing has run yet."}</p>}
        {shown.map((l) => (
          <Line key={l.id} line={l} />
        ))}
      </div>
    </div>
  );
}

function Line({ line }: { line: FeedLine }) {
  if (line.kind === "command") {
    return (
      <pre className="feed-line" data-kind="command">
        <span aria-hidden="true">$ </span>
        {line.text}
      </pre>
    );
  }
  const rows = line.text.split("\n");
  const prefix = line.kind === "error" ? "Error: " : "";
  if (rows.length <= FOLD_AFTER) {
    return (
      <pre className="feed-line" data-kind={line.kind}>
        {prefix}
        {line.text}
      </pre>
    );
  }
  return (
    <details className="feed-line" data-kind={line.kind}>
      <summary>
        <pre>
          {prefix}
          {rows.slice(0, FOLD_AFTER).join("\n")}
        </pre>
        <span className="feed-more">Show {rows.length - FOLD_AFTER} more lines</span>
      </summary>
      <pre>{rows.slice(FOLD_AFTER).join("\n")}</pre>
    </details>
  );
}
