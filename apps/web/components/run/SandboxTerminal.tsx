"use client";

import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import { openTerminal } from "@/app/actions";
import { unwrap } from "../forms";

type Phase = "connecting" | "open" | "closed" | "error";

const CONNECT_TIMEOUT_MS = 10_000;

/**
 * A shell in the run's sandbox. Asks the server for a one-time credential (the
 * permission check happens there), then talks to the worker's terminal gateway.
 */
export function SandboxTerminal({ runId, announce }: { runId: string; announce: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<Phase>("connecting");
  const [message, setMessage] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    setPhase("connecting");
    setMessage("");
    const fail = (text: string) => {
      if (disposed) return;
      setPhase("error");
      setMessage(text);
    };

    (async () => {
      const [{ Terminal }, { FitAddon }, credential] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit"), openTerminal(runId).then(unwrap)]);
      if (disposed || !box.current) return;
      const css = getComputedStyle(document.documentElement);
      const term = new Terminal({
        // Screen readers get the output through xterm's live region; mode changes are announced by the status line below.
        screenReaderMode: true,
        cursorBlink: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
        fontFamily: css.getPropertyValue("--mono") || "monospace",
        fontSize: 13,
        scrollback: 5000,
        // xterm paints a canvas, so it needs resolved colours rather than var() references.
        theme: { background: css.getPropertyValue("--ink").trim(), foreground: css.getPropertyValue("--on-ink").trim() },
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(box.current);
      fit.fit();

      // "Press Esc then Tab to leave the terminal": the shell needs Tab, so only that pair moves focus on.
      let escaped = false;
      term.attachCustomKeyEventHandler((e) => {
        if (e.type !== "keydown") return true;
        const leave = escaped && e.key === "Tab";
        escaped = e.key === "Escape";
        return !leave;
      });

      const ws = new WebSocket(credential.url);
      ws.binaryType = "arraybuffer";
      const send = (m: object) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
      const timer = setTimeout(() => {
        fail("Couldn't reach the sandbox. Reload, or check the environment in Settings.");
        ws.close();
      }, CONNECT_TIMEOUT_MS);
      let ended = false;

      ws.onopen = () => send({ type: "auth", token: credential.token, cols: term.cols, rows: term.rows });
      ws.onmessage = (e) => {
        if (typeof e.data !== "string") return term.write(new Uint8Array(e.data as ArrayBuffer));
        const msg = JSON.parse(e.data) as { type: string; message?: string; code?: number };
        if (msg.type === "ready") {
          clearTimeout(timer);
          setPhase("open");
          term.focus();
        } else if (msg.type === "exit") {
          ended = true;
          setPhase("closed");
          setMessage(`The shell exited${msg.code ? ` with code ${msg.code}` : ""}.`);
        } else if (msg.type === "error") {
          ended = true;
          clearTimeout(timer);
          fail(msg.message ?? "The terminal was closed.");
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        if (!ended) fail("Couldn't reach the sandbox. Reload, or check the environment in Settings.");
      };
      ws.onclose = () => {
        clearTimeout(timer);
        if (ended || disposed) return;
        setPhase((p) => (p === "open" ? "closed" : p));
        setMessage((m) => m || "The connection to the sandbox was lost.");
      };

      const typed = term.onData((data) => send({ type: "input", data }));
      const resized = term.onResize(({ cols, rows }) => send({ type: "resize", cols, rows }));
      const observer = new ResizeObserver(() => fit.fit());
      observer.observe(box.current);
      cleanup = () => {
        clearTimeout(timer);
        observer.disconnect();
        typed.dispose();
        resized.dispose();
        ws.close();
        term.dispose();
      };
      if (disposed) cleanup();
    })().catch((err: unknown) => fail(err instanceof Error && err.message ? err.message : "Couldn't open a terminal."));

    return () => {
      disposed = true;
      cleanup();
    };
  }, [runId, attempt]);

  return (
    <div className="terminal">
      <div className="terminal-bar">
        {/* Polite, and only for mode changes: output lines are never announced from here. */}
        <span role="status" aria-live="polite" className="terminal-status" data-phase={phase}>
          {phase === "connecting" && "Connecting to sandbox"}
          {phase === "open" && announce}
          {phase === "closed" && message}
          {phase === "error" && `Error: ${message}`}
        </span>
        {(phase === "closed" || phase === "error") && (
          <button type="button" className="btn btn-md" onClick={() => setAttempt((n) => n + 1)}>
            Reconnect
          </button>
        )}
      </div>
      <div ref={box} className="terminal-screen" aria-label="Sandbox terminal" />
      <p className="hint">Press Esc then Tab to leave the terminal.</p>
    </div>
  );
}
