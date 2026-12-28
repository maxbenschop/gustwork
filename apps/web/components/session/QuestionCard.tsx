"use client";

import { MessageCircleQuestion } from "lucide-react";
import { useState, useTransition } from "react";
import { answerQuestion } from "@/app/actions";
import { runAction } from "../forms";
import { Unavailable } from "../Unavailable";
import { useLive } from "./Live";

/**
 * The agent's question, with a box to answer it. In a shared session it shows
 * who is writing an answer and who answered; the first answer wins.
 * `children` is the question, already rendered as Markdown on the server.
 */
export function QuestionCard(props: {
  id: string;
  answered: boolean;
  answeredBy?: string | null;
  /** Answered while the agent was on another turn: the answer is queued and goes out when that turn ends. */
  waiting?: boolean;
  unavailable?: string | null;
  /** The question is about tool calls that need approval: answer with Approve or Deny. */
  approval?: boolean;
  children: React.ReactNode;
}) {
  const { others, setActivity } = useLive();
  const [pending, start] = useTransition();
  const [draft, setDraft] = useState("");
  /** Set when someone else's answer got there first: this answer stays on screen as a draft. */
  const [lostTo, setLostTo] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const answering = others.filter((v) => v.activity?.kind === "answering" && v.activity.messageId === props.id).map((v) => v.name);

  const submit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    // Approve and Deny are both submit buttons: the one pressed is the decision.
    const button = (e.nativeEvent as SubmitEvent).submitter;
    if (button instanceof HTMLButtonElement && button.name) fd.set(button.name, button.value);
    setActivity(null);
    setFailed(null);
    start(async () => {
      let lost: string | null = null;
      const r = await runAction(async () => {
        const res = await answerQuestion(props.id, fd);
        if (res.ok && !res.data.ok) lost = res.data.answeredFirstBy;
        return res;
      });
      if (!r.ok) setFailed(r.error);
      else if (lost) setLostTo(lost);
      else setDraft("");
    });
  };

  return (
    <div className="question-card" id={`question-${props.id}`}>
      <div className="row" style={{ gap: 8 }}>
        <MessageCircleQuestion size={16} strokeWidth={2} />
        <strong>
          {props.answered
            ? props.approval
              ? "The agent asked to use a tool"
              : "The agent asked"
            : props.approval
              ? "The agent needs approval to use a tool"
              : "The agent needs an answer to continue"}
        </strong>
      </div>
      <div className="prose">{props.children}</div>
      {props.answered || lostTo ? (
        <>
          <p className="faint">
            {lostTo ? `${lostTo} answered first.` : props.answeredBy ? `Answered by ${props.answeredBy}.` : "Answered."}{" "}
            {props.waiting && !lostTo ? "The agent continues with the answer when it finishes its current turn." : "The agent continued in a new run."}
          </p>
          {draft && (
            <label className="field">
              Your answer was not sent. It is kept here so you can copy it into a message.
              <textarea className="textarea" style={{ minHeight: 64 }} value={draft} onChange={(e) => setDraft(e.target.value)} />
            </label>
          )}
        </>
      ) : props.unavailable ? (
        <Unavailable reason={props.unavailable} className="btn btn-primary btn-md" inline>
          {props.approval ? "Approve" : "Send answer"}
        </Unavailable>
      ) : (
        <form onSubmit={submit} className="stack" style={{ gap: 8 }}>
          <textarea
            name="answer"
            required={!props.approval}
            className="textarea"
            style={{ minHeight: props.approval ? 48 : 64 }}
            placeholder={props.approval ? "Note for the agent (optional)" : "Your answer"}
            aria-label={props.approval ? "Note for the agent" : "Your answer"}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onFocus={() => setActivity({ kind: "answering", messageId: props.id })}
            onBlur={() => setActivity(null)}
          />
          <div className="row end">
            <span className={`grow ${failed ? "warn-note" : ""}`} role={failed ? "alert" : undefined}>
              {failed ? `Not sent: ${failed}` : answering.length ? `${answering.join(" and ")} ${answering.length === 1 ? "is" : "are"} answering` : ""}
            </span>
            {props.approval ? (
              <>
                <button name="decision" value="deny" className="btn btn-md" disabled={pending}>
                  Deny
                </button>
                <button name="decision" value="approve" className="btn btn-primary btn-md" disabled={pending}>
                  Approve and continue
                </button>
              </>
            ) : (
              <button className="btn btn-primary btn-md" disabled={pending}>
                Send answer
              </button>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
