import { describe, expect, it } from "vitest";
import { nextTurn, transcript, type QueuedTurnMessage } from "../src/index";

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 14, minute));
const msg = (id: string, over: Partial<QueuedTurnMessage> = {}): QueuedTurnMessage => ({
  id,
  authorId: `u-${id}`,
  authorName: id,
  content: `message ${id}`,
  createdAt: at(0),
  mode: "research",
  providerId: "p1",
  model: "m1",
  ...over,
});

describe("nextTurn", () => {
  it("is null when nothing waits", () => {
    expect(nextTurn([])).toBeNull();
  });

  it("sends a single message as it was written, started by its author", () => {
    expect(nextTurn([msg("Ana")])).toEqual({ messageIds: ["Ana"], mode: "research", providerId: "p1", model: "m1", question: "message Ana", createdBy: "u-Ana" });
  });

  it("carries the tool calls an answer approved to the turn that continues the run", () => {
    const turn = nextTurn([msg("Ana", { prompt: "q\n\nApproved.", answers: "q1", approvedToolCalls: ["k1"] }), msg("Ben")])!;
    expect(turn).toMatchObject({ messageIds: ["Ana"], answers: "q1", approvedToolCalls: ["k1"] });
    expect(nextTurn([msg("Ben")])).not.toHaveProperty("approvedToolCalls");
  });

  it("answers messages that waited together as one turn, in order, each with its author and time", () => {
    const turn = nextTurn([msg("Ana", { createdAt: at(2) }), msg("Ben", { createdAt: at(3), model: "m2", providerId: "p2" })])!;
    expect(turn.messageIds).toEqual(["Ana", "Ben"]);
    expect(turn.question).toContain("2 messages were sent while you were working");
    expect(turn.question.indexOf("Ana (14:02 UTC):\nmessage Ana")).toBeGreaterThan(0);
    expect(turn.question.indexOf("Ben (14:03 UTC):\nmessage Ben")).toBeGreaterThan(turn.question.indexOf("Ana (14:02 UTC)"));
    // The first message decides the model and who started the run.
    expect(turn).toMatchObject({ model: "m1", providerId: "p1", createdBy: "u-Ana" });
  });

  it("writes a plan if any waiting message asked for one", () => {
    expect(nextTurn([msg("Ana"), msg("Ben", { mode: "plan" })])!.mode).toBe("plan");
  });

  it("names an author who no longer exists", () => {
    expect(nextTurn([msg("Ana"), msg("x", { authorId: null, authorName: null })])!.question).toContain("Someone (14:00 UTC)");
  });

  it("never merges a plan revision with other messages", () => {
    const revise = msg("rev", { mode: "plan", prompt: "Revise the plan below…", planId: "plan-1" });
    expect(nextTurn([revise, msg("Ben")])).toEqual({ messageIds: ["rev"], mode: "plan", providerId: "p1", model: "m1", question: "Revise the plan below…", planId: "plan-1", createdBy: "u-rev" });
    // Messages ahead of a revision go first; the revision waits for the turn after.
    expect(nextTurn([msg("Ana"), msg("Ben"), revise, msg("Cy")])!.messageIds).toEqual(["Ana", "Ben"]);
  });
});

describe("transcript", () => {
  it("names each person and keeps the last messages only", () => {
    const text = transcript(
      [
        { role: "user", kind: "text", content: "old", authorName: "Ana" },
        { role: "user", kind: "text", content: "How do retries work?", authorName: "Ana" },
        { role: "assistant", kind: "plan", content: "Retry plan", authorName: null },
        { role: "user", kind: "text", content: "from before sign-in", authorName: null },
      ],
      3,
    );
    expect(text).toBe('User (Ana): How do retries work?\n\nAssistant: (created plan "Retry plan")\n\nUser: from before sign-in');
  });
});
