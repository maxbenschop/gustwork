import { describe, expect, it } from "vitest";
import { waitingNoticeAt } from "./waiting-notice";

describe("waitingNoticeAt", () => {
  it("puts the notice on the waiting event even when the hand-off message, written at the same moment, sorts after it", () => {
    const at = waitingNoticeAt(
      [
        { id: "m1", runId: "r1", kind: "event" }, // Waiting for review capacity…
        { id: "m2", runId: "r1", kind: "text" }, // Handed off version 1… (same created_at, later id)
      ],
      new Set(["r1"]),
    );
    expect(at.get("r1")).toBe("m1");
  });

  it("uses the run's latest event, and leaves runs that don't wait alone", () => {
    const at = waitingNoticeAt(
      [
        { id: "m1", runId: "r1", kind: "event" },
        { id: "m2", runId: "r1", kind: "event" },
        { id: "m3", runId: "r2", kind: "event" },
        { id: "m4", runId: null, kind: "event" },
      ],
      new Set(["r1"]),
    );
    expect([...at]).toEqual([["r1", "m2"]]);
  });
});
