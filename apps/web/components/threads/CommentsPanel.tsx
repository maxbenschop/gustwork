"use client";

import { mentionParts } from "@gustwork/core/threads";
import { Check, Link2, MessageSquare, Pencil, RotateCcw, Trash2, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Kbd } from "@/components/Kbd";
import { Badge } from "@/components/StatusPill";
import { useToast } from "@/components/Toast";
import { ago } from "@/lib/time";
import { Avatar, MentionInput } from "./MentionInput";
import type { Person, PlanThread, ThreadComment } from "./types";
import { errorMessage, scrollBehavior } from "./util";

export type Filter = "open" | "resolved" | "outdated";

export const threadFilter = (t: PlanThread): Filter => (t.resolved ? "resolved" : t.anchor === "outdated" ? "outdated" : "open");

export interface ThreadActions {
  reply(threadId: string, body: string): Promise<void>;
  setResolved(threadId: string, resolved: boolean): Promise<void>;
  edit(commentId: string, body: string): Promise<void>;
  remove(commentId: string): Promise<void>;
}

/** How long the Undo toast for a deleted comment stays (longer while hovered). */
const UNDO_MS = 6000;

/** Threads with more replies than this collapse the middle ones. */
const COLLAPSE_AFTER = 20;

/** The Comments panel: filter chips, then one card per thread. */
export function CommentsPanel(props: {
  threads: PlanThread[];
  version: number;
  people: Person[];
  active: string | null;
  filter: Filter;
  onFilter: (f: Filter) => void;
  onShow: (t: PlanThread) => void;
  onClose: () => void;
  actions: ThreadActions;
  /** Why the viewer can't comment; null when they can. */
  denied: string | null;
}) {
  const counts = { open: 0, resolved: 0, outdated: 0 };
  for (const t of props.threads) counts[threadFilter(t)]++;
  const shown = props.threads.filter((t) => threadFilter(t) === props.filter);
  const tab = (f: Filter, label: string) => (
    <button type="button" className="annot-tab" aria-pressed={props.filter === f} onClick={() => props.onFilter(f)}>
      {label}
      <span className="count">{counts[f]}</span>
    </button>
  );
  const empty: [string, string] =
    props.filter === "open"
      ? props.threads.length === 0
        ? [`No comments on Version ${props.version}`, "Select text in the plan and choose Comment."]
        : ["No open threads", "Everything on this version is resolved."]
      : props.filter === "resolved"
        ? ["No resolved threads", "Resolved threads collect here."]
        : ["No outdated threads", "Threads whose passage is removed in a new version show up here."];

  return (
    <aside className="annot-panel" aria-label="Comments">
      <header className="annot-head">
        <h2 className="annot-title">Comments</h2>
        <button type="button" className="btn btn-ghost btn-icon" aria-label="Close comments" onClick={props.onClose}>
          <X size={16} />
        </button>
      </header>
      <div className="annot-tabs" role="group" aria-label="Show">
        {tab("open", "Open")}
        {tab("resolved", "Resolved")}
        {tab("outdated", "Outdated")}
      </div>
      <div className="annot-list">
        {shown.length === 0 && (
          <div className="annot-empty">
            <MessageSquare size={18} aria-hidden />
            <strong>{empty[0]}</strong>
            <span>{empty[1]}</span>
          </div>
        )}
        {shown.map((t) => (
          <ThreadCard key={t.id} thread={t} version={props.version} people={props.people} active={props.active === t.id} onShow={() => props.onShow(t)} actions={props.actions} denied={props.denied} />
        ))}
      </div>
    </aside>
  );
}

function ThreadCard(props: { thread: PlanThread; version: number; people: Person[]; active: boolean; onShow: () => void; actions: ThreadActions; denied: string | null }) {
  const t = props.thread;
  const ref = useRef<HTMLElement>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  /** The reply box is one line until it is used. */
  const [replying, setReplying] = useState(false);
  const path = usePathname();
  const search = useSearchParams();
  const first = t.comments[0]!;
  const replies = t.comments.length - 1;
  const author = first.deleted ? "deleted comment" : first.author;

  useEffect(() => {
    if (props.active) ref.current?.scrollIntoView({ behavior: scrollBehavior(), block: "nearest" });
  }, [props.active]);

  const send = async () => {
    const body = draft.trim();
    if (!body || busy) return;
    setBusy(true);
    setError(null);
    try {
      await props.actions.reply(t.id, body);
      setDraft("");
      setReplying(false);
    } catch (e) {
      const why = errorMessage(e, "");
      setError(why ? `Couldn't post your reply: ${why}` : "Couldn't post your reply. It's still here; try again.");
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async () => {
    const q = new URLSearchParams(search.toString());
    q.delete("v");
    q.set("thread", t.id);
    await navigator.clipboard?.writeText(`${location.origin}${path}?${q.toString()}`);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const versionHref = (v: number) => {
    const q = new URLSearchParams(search.toString());
    q.set("v", String(v));
    q.set("thread", t.id);
    return `${path}?${q.toString()}`;
  };

  // 20+ replies: keep the first comment and the last three, collapse the rest.
  const list = !expanded && t.comments.length > COLLAPSE_AFTER + 1 ? [first, null, ...t.comments.slice(-3)] : t.comments;
  const hidden = t.comments.length - 4;

  return (
    <article ref={ref} className="thread" data-active={props.active || undefined} aria-label={`${t.kind === "strike" ? "Strike" : "Comment"} by ${author}, ${replies} ${replies === 1 ? "reply" : "replies"}`}>
      <div className="thread-head">
        <button type="button" className="annot-quote" data-kind={t.kind} onClick={props.onShow} disabled={t.version !== props.version} title={t.version === props.version ? "Show in the plan" : undefined}>
          {t.quote}
        </button>
        <div className="thread-tools">
          {!props.denied && (
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-xs"
              onClick={() => props.actions.setResolved(t.id, !t.resolved)}
              aria-label={t.resolved ? "Reopen thread" : "Resolve thread"}
              title={t.resolved ? "Reopen" : "Resolve"}
            >
              {t.resolved ? <RotateCcw size={14} /> : <Check size={15} />}
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-icon btn-xs" onClick={copyLink} aria-label="Copy link to thread" title={copied ? "Copied" : "Copy link"}>
            {copied ? <Check size={14} /> : <Link2 size={14} />}
          </button>
        </div>
      </div>
      {(t.kind === "strike" || t.anchor !== "anchored") && (
        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
          {t.kind === "strike" && <Badge tone="bad">Suggests removal</Badge>}
          {t.anchor === "moved" && <Badge tone="neutral">Moved</Badge>}
          {t.anchor === "outdated" && <Badge tone="warn">Outdated</Badge>}
          {t.anchor === "outdated" && t.version !== props.version && (
            <Link href={versionHref(t.version)} className="link" style={{ fontSize: 13 }}>
              View in Version {t.version}
            </Link>
          )}
        </div>
      )}

      {list.map((c) =>
        c ? (
          <CommentView key={c.id} comment={c} people={props.people} actions={props.actions} canEdit={!props.denied} isFirst={c.id === first.id} strike={t.kind === "strike"} />
        ) : (
          <button key="more" type="button" className="link thread-more" onClick={() => setExpanded(true)}>
            {hidden} more replies
          </button>
        ),
      )}

      {t.resolved && (
        <p className="thread-note">
          <Check size={13} aria-hidden /> Resolved{t.resolvedBy ? ` by ${t.resolvedBy}` : ""}. Replying reopens it.
        </p>
      )}

      {props.denied ? (
        <p className="thread-note">{props.denied}</p>
      ) : (
        <div
          className="thread-reply"
          data-open={replying || draft.trim() ? "" : undefined}
          onFocus={() => setReplying(true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setReplying(false);
          }}
        >
          <MentionInput
            value={draft}
            onChange={setDraft}
            people={props.people}
            label="Reply"
            placeholder={t.resolved ? "Reply to reopen…" : "Reply…"}
            onSubmit={send}
            onCancel={() => {
              setDraft("");
              (document.activeElement as HTMLElement | null)?.blur();
            }}
            minHeight={replying || draft.trim() ? 64 : 34}
          />
          {error && (
            <p role="alert" className="error-text">
              {error}
            </p>
          )}
          {(replying || draft.trim()) && (
            <div className="thread-reply-actions">
              <Kbd keys="mod+enter" className="faint" />
              <span className="grow" />
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setDraft("");
                  setReplying(false);
                }}
              >
                Cancel
              </button>
              <button type="button" className="btn btn-primary" disabled={busy || !draft.trim()} onClick={send}>
                Reply
              </button>
            </div>
          )}
        </div>
      )}
    </article>
  );
}

function CommentView(props: { comment: ThreadComment; people: Person[]; actions: ThreadActions; canEdit: boolean; isFirst: boolean; strike: boolean }) {
  const c = props.comment;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(c.body);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  /**
   * A delete waits behind an Undo toast and is sent when the toast goes (it stays while hovered), as in
   * Linear: undo instead of "Are you sure?". Leaving the page or closing the panel sends it at once.
   */
  const [pendingDelete, setPendingDelete] = useState(false);
  const waiting = useRef(false);
  const remove = props.actions.remove;
  const send = useRef(() => {});
  send.current = () => {
    if (!waiting.current) return;
    waiting.current = false;
    void remove(c.id);
  };
  useEffect(() => () => send.current(), []);
  if (c.deleted) return <p className="faint comment-deleted">Comment deleted</p>;
  if (pendingDelete) return null;

  const del = () => {
    setPendingDelete(true);
    waiting.current = true;
    toast(props.isFirst ? "Comment deleted" : "Reply deleted", {
      ms: UNDO_MS,
      onClose: () => send.current(),
      action: {
        label: "Undo",
        onClick: () => {
          waiting.current = false;
          setPendingDelete(false);
        },
      },
    });
  };

  const save = async () => {
    setError(null);
    try {
      await props.actions.edit(c.id, draft);
      setEditing(false);
    } catch (e) {
      const why = errorMessage(e, "");
      setError(why ? `Couldn't save your edit: ${why}` : "Couldn't save your edit. Try again.");
    }
  };

  return (
    <div className="thread-comment">
      <Avatar name={c.author} agent={c.agent} />
      <div className="comment-meta">
        <strong className="comment-author">{c.author}</strong>
        {c.agent && <Badge tone="info">Agent</Badge>}
        <span className="comment-time" suppressHydrationWarning>
          {ago(new Date(c.createdAt))}
          {c.edited ? " · edited" : ""}
        </span>
        {c.mine && props.canEdit && !editing && (
          <span className="comment-tools">
            {!(props.strike && props.isFirst) && (
              <button type="button" className="btn btn-ghost btn-icon btn-xs" aria-label="Edit comment" title="Edit" onClick={() => (setDraft(c.body), setEditing(true))}>
                <Pencil size={13} />
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-xs"
              aria-label="Delete comment"
              title="Delete"
              onClick={del}
            >
              <Trash2 size={13} />
            </button>
          </span>
        )}
      </div>
      {editing ? (
        <div className="comment-edit">
          <MentionInput value={draft} onChange={setDraft} people={props.people} label="Edit comment" autoFocus onSubmit={save} onCancel={() => setEditing(false)} />
          {error && (
            <p role="alert" className="error-text">
              {error}
            </p>
          )}
          <div className="thread-reply-actions">
            <span className="grow" />
            <button type="button" className="btn btn-ghost" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" disabled={!draft.trim()} onClick={save}>
              Save
            </button>
          </div>
        </div>
      ) : props.strike && props.isFirst && !c.body ? (
        <p className="comment-body faint">Marked this passage for removal.</p>
      ) : (
        <p className="comment-body">
          {mentionParts(c.body, props.people).map((p, i) =>
            p.person ? (
              <span key={i} className="mention">
                {p.text}
              </span>
            ) : (
              p.text
            ),
          )}
        </p>
      )}
    </div>
  );
}
