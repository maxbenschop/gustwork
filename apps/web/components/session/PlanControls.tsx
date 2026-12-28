"use client";

import { ChevronsUpDown, Copy, Download, Ellipsis, Link2, List, Share2 } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { type FormAction, useAction } from "../forms";
import { useToast } from "../Toast";
import { useLive } from "./Live";

/** Updates one query parameter, keeping the others. */
function useParam() {
  const router = useRouter();
  const params = useSearchParams();
  return (key: string, value: string | null) => {
    const next = new URLSearchParams(params.toString());
    if (value === null) next.delete(key);
    else next.set(key, value);
    router.push(`?${next.toString()}`, { scroll: false });
  };
}

export function VersionSelect({ versions, current }: { versions: number[]; current: number }) {
  const set = useParam();
  return (
    <label className="version-select">
      <span className="sr-only">Version</span>
      <select value={current} onChange={(e) => set("v", e.target.value)} aria-label="Version">
        {[...versions].reverse().map((v) => (
          <option key={v} value={v}>
            Version {v}
          </option>
        ))}
      </select>
      <ChevronsUpDown size={13} aria-hidden="true" />
    </label>
  );
}

export function CopyMarkdown({ content, className = "" }: { content: string; className?: string }) {
  const toast = useToast();
  return (
    <>
      <button
        type="button"
        className={`btn btn-icon ${className}`}
        title="Copy as Markdown"
        aria-label="Copy as Markdown"
        onClick={async () => {
          await navigator.clipboard.writeText(content);
          toast("Plan copied as Markdown");
        }}
      >
        <Copy size={14} />
      </button>
    </>
  );
}

function downloadMarkdown(content: string, filename: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "text/markdown" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  a.click();
  URL.revokeObjectURL(url);
}

export function DownloadMarkdown({ content, filename, className = "" }: { content: string; filename: string; className?: string }) {
  return (
    <button
      type="button"
      className={`btn btn-icon ${className}`}
      title="Download as Markdown"
      aria-label="Download as Markdown"
      onClick={() => downloadMarkdown(content, filename)}
    >
      <Download size={14} />
    </button>
  );
}

/** Copy and download as ⋯ menu items; the plan head shows them only when its icon buttons no longer fit. */
export function CopyMarkdownItem({ content }: { content: string }) {
  const toast = useToast();
  return (
    <button
      type="button"
      className="menu-item plan-menu-narrow"
      data-close
      onClick={async () => {
        await navigator.clipboard.writeText(content);
        toast("Plan copied as Markdown");
      }}
    >
      <Copy size={14} /> Copy as Markdown
    </button>
  );
}

export function DownloadMarkdownItem({ content, filename }: { content: string; filename: string }) {
  return (
    <button type="button" className="menu-item plan-menu-narrow" data-close onClick={() => downloadMarkdown(content, filename)}>
      <Download size={14} /> Download as Markdown
    </button>
  );
}

/**
 * "Share": who can open this session, and its link. Access follows each person's role
 * (docs/permissions.md); there are no per-session roles yet.
 */
export function ShareButton({ primary = false, icon = false, orgName, owner }: { primary?: boolean; icon?: boolean; orgName: string; owner?: string | null }) {
  const toast = useToast();
  const { others } = useLive();
  return (
    <>
      <Menu
        label="Share"
        title={icon ? "Share" : undefined}
        triggerClassName={icon ? "btn btn-ghost btn-icon" : primary ? "btn btn-primary btn-md" : "btn btn-md"}
        trigger={
          icon ? (
            <Share2 size={15} />
          ) : (
            <>
              <Share2 size={14} strokeWidth={2.25} /> Share
            </>
          )
        }
      >
        <div className="share">
          <strong className="share-title">Share this session</strong>
          <p>Anyone at {orgName} who can view workspaces can open this link. What they can do here depends on their role.</p>
          <p className="faint">
            {owner ? `Started by ${owner}. ` : ""}
            {others.length === 0 ? "Only you are here right now." : `${others.length + 1} people are here right now.`}
          </p>
          <button
            type="button"
            className="btn btn-primary btn-md"
            data-close
            onClick={async () => {
              await navigator.clipboard.writeText(window.location.href);
              toast("Link copied");
            }}
          >
            <Link2 size={14} strokeWidth={2.25} /> Copy link
          </button>
        </div>
      </Menu>
    </>
  );
}

/** A button that opens a small anchored menu; closes on outside click or Escape. */
export function Menu({ trigger, label, children, align = "right", triggerClassName = "btn btn-ghost", title }: { trigger: React.ReactNode; label: string; children: React.ReactNode; align?: "left" | "right"; triggerClassName?: string; title?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  return (
    <div className="menu-wrap" ref={ref}>
      <button type="button" className={triggerClassName} aria-haspopup="menu" aria-expanded={open} aria-label={label} title={title} onClick={() => setOpen((o) => !o)}>
        {trigger}
      </button>
      {open && (
        <div className={`menu menu-${align}`} role="menu" onClick={(e) => (e.target as HTMLElement).closest("a,button[data-close]") && setOpen(false)}>
          {children}
        </div>
      )}
    </div>
  );
}

export function ArtifactsMenu({ plans, currentId }: { plans: { id: string; title: string; versions: number; status: string }[]; currentId: string }) {
  return (
    <Menu
      label="Artifacts"
      align="left"
      trigger={
        <>
          <List size={15} /> Artifacts
        </>
      }
    >
      <div className="menu-label">Artifacts in this session</div>
      {plans.map((p) => (
        <Link key={p.id} href={`?plan=${p.id}`} className="menu-item" aria-current={p.id === currentId ? "true" : undefined} scroll={false}>
          <span className="grow truncate">{p.title}</span>
          <span className="faint">{p.versions === 1 ? "1 version" : `${p.versions} versions`}</span>
        </Link>
      ))}
    </Menu>
  );
}

export function MoreMenu({ children }: { children: React.ReactNode }) {
  return (
    <Menu label="More actions" trigger={<Ellipsis size={16} />}>
      {children}
    </Menu>
  );
}

export function CopyLinkItem() {
  const toast = useToast();
  return (
    <>
      <button
        type="button"
        className="menu-item"
        data-close
        onClick={async () => {
          await navigator.clipboard.writeText(window.location.href);
          toast("Link copied");
        }}
      >
        <Link2 size={14} /> Copy link
      </button>
    </>
  );
}

/**
 * "Revise plan" in the plan's ⋯ menu. A click handler, not a form: the menu closes (and unmounts
 * its items) on the same click, and a form that has left the page is never submitted.
 */
export function ReviseItem({ action, model, label }: { action: FormAction; model: string; label: string }) {
  const { run } = useAction();
  return (
    <button
      type="button"
      className="menu-item"
      data-close
      onClick={() => {
        const fd = new FormData();
        fd.set("model", model);
        run(() => action(fd), { success: "The agent is revising the plan" });
      }}
    >
      {label}
    </button>
  );
}
