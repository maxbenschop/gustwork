"use client";

import { ChevronDown, Copy, FileCode2, Plug, SquareTerminal } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { createSshAccess } from "@/app/actions";
import { unwrap } from "../forms";
import { useToast } from "../Toast";

type Access = Extract<Awaited<ReturnType<typeof createSshAccess>>, { ok: true }>["data"];

const REPO_DIR = "/workspace/repo";

/** Both editors ship the same Remote-SSH URL scheme. */
const editorUrl = (scheme: "vscode" | "cursor", a: Access) => `${scheme}://vscode-remote/ssh-remote+${a.user}@${a.host}:${a.port}${REPO_DIR}`;
const sshCommand = (a: Access) => `ssh -p ${a.port} ${a.user}@${a.host}`;

/**
 * "Attach": ways into the run's sandbox. Every SSH item first asks the server
 * for a fresh credential (the token is the SSH user name, valid for 15 minutes
 * to connect), so nothing sensitive is rendered into the page beforehand.
 */
export function AttachMenu(props: {
  runId: string;
  terminalHref: string;
  /** False when the worker has SSH turned off. */
  ssh: boolean;
  /** The agent is working right now: editing alongside it is possible but not advised. */
  agentWorking: boolean;
}) {
  const [open, setOpen] = useState(false);
  const toast = useToast();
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

  const withAccess = (use: (a: Access) => void | Promise<void>, done: (a: Access) => string) => async () => {
    setOpen(false);
    try {
      const access = unwrap(await createSshAccess(props.runId));
      await use(access);
      toast(done(access), { ms: 8000 });
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : "Couldn't create SSH access. Try again in a moment.", { tone: "bad" });
    }
  };
  const openIn = (scheme: "vscode" | "cursor", name: string) =>
    withAccess(
      (a) => void (window.location.href = editorUrl(scheme, a)),
      (a) => `Opening ${name}. Host key: ${a.fingerprint}`,
    );
  const copy = withAccess(
    (a) => navigator.clipboard.writeText(sshCommand(a)),
    (a) => `SSH command copied. Connect within 15 minutes. Host key: ${a.fingerprint}`,
  );

  return (
    <div className="menu-wrap" ref={ref}>
      <button type="button" className="btn btn-md" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Plug size={14} strokeWidth={2.25} /> Attach <ChevronDown size={14} />
      </button>
      {open && (
        <div className="menu menu-right attach-menu" role="menu">
          <Link href={props.terminalHref} className="menu-item" role="menuitem" onClick={() => setOpen(false)}>
            <SquareTerminal size={14} /> Open terminal
          </Link>
          {props.ssh ? (
            <>
              <div className="menu-label">{props.agentWorking ? "Without pausing the agent" : "In your editor"}</div>
              <button type="button" className="menu-item" role="menuitem" onClick={openIn("vscode", "VS Code")}>
                <FileCode2 size={14} /> Open in VS Code
              </button>
              <button type="button" className="menu-item" role="menuitem" onClick={openIn("cursor", "Cursor")}>
                <FileCode2 size={14} /> Open in Cursor
              </button>
              <button type="button" className="menu-item" role="menuitem" onClick={copy}>
                <Copy size={14} /> Copy SSH command
              </button>
              {props.agentWorking && <p className="menu-note">The agent is still working. Take over first so you don't edit the same files.</p>}
            </>
          ) : (
            <p className="menu-note">SSH and editor access are turned off on this worker.</p>
          )}
        </div>
      )}
    </div>
  );
}
