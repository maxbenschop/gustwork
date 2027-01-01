"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { sendMessage } from "@/app/actions";
import type { ModelOption } from "@/lib/models";
import { ModelSelect } from "../ModelSelect";
import { runAction } from "../forms";
import { Unavailable } from "../Unavailable";
import { TypingLine, useLive } from "./Live";

/**
 * The message box. It stays usable while the agent works: a message sent then
 * waits in the queue and goes out when the agent finishes its current turn.
 */
export function Composer(props: {
  sessionId: string;
  models: ModelOption[];
  /** Models exist, but this workspace's team may use none of them. */
  restricted?: boolean;
  defaultMode: "research" | "plan";
  /** Why the current person can't ask or write plans; null when they can. */
  denied: { ask: string | null; plans: string | null };
  /** The agent is in the middle of a turn. */
  working: boolean;
  /** That turn waits for a free agent: nothing works on it yet. */
  starting: boolean;
}) {
  const { setActivity } = useLive();
  const form = useRef<HTMLFormElement>(null);
  const typing = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [pending, start] = useTransition();
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => () => clearTimeout(typing.current), []);

  const stopTyping = () => {
    clearTimeout(typing.current);
    setActivity(null);
  };
  const onInput = (e: React.FormEvent<HTMLTextAreaElement>) => {
    if (!e.currentTarget.value.trim()) return stopTyping();
    setActivity({ kind: "typing" });
    clearTimeout(typing.current);
    typing.current = setTimeout(() => setActivity(null), 4000);
  };
  const submit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    stopTyping();
    setFailed(null);
    start(async () => {
      const r = await runAction(() => sendMessage(props.sessionId, fd));
      // Keep what was typed: nothing is lost when the send fails or the connection drops.
      if (!r.ok) return setFailed(r.error);
      const box = form.current?.elements.namedItem("question");
      if (box instanceof HTMLTextAreaElement) box.value = "";
    });
  };

  return (
    <form ref={form} onSubmit={submit} className="composer">
      <TypingLine />
      <textarea
        name="question"
        required
        placeholder="Ask anything…"
        rows={3}
        className="textarea composer-input"
        aria-describedby="composer-status"
        onInput={onInput}
        onBlur={stopTyping}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit();
        }}
      />
      <div className="row end">
        <span id="composer-status" className={`grow ${failed ? "warn-note" : "faint"}`} role={failed ? "alert" : undefined}>
          {failed ? `Not sent: ${failed}` : props.working && !props.denied.ask ? (props.starting ? "The agent hasn't started yet. Your message is sent when it finishes this step." : "The agent is working. Your message is sent when it finishes this step.") : ""}
        </span>
        <select name="mode" defaultValue={props.defaultMode} aria-label="Type" className="select">
          <option value="research">Ask a question</option>
          <option value="plan" disabled={!!props.denied.plans}>
            Write a plan
          </option>
        </select>
        <ModelSelect options={props.models} restricted={props.restricted} />
        {props.denied.ask ? (
          <Unavailable reason={props.denied.ask} className="btn btn-primary btn-md">
            Send
          </Unavailable>
        ) : (
          <button className="btn btn-primary btn-md" disabled={props.models.length === 0 || pending}>
            {props.working ? "Queue" : "Send"}
          </button>
        )}
      </div>
    </form>
  );
}
