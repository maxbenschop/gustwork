import { describe, expect, it } from "vitest";
import { heldSentence, holdOn, parseHoldReason, sessionIdFrom, type LegalHold } from "../src/holds";
import { parseScopeRetention, RETENTION_KINDS, scopedRetentionDays, scopeRetentionProblem } from "../src/retention";

describe("retention per business unit and workspace (gustwork#223)", () => {
  it("applies the strictest of the organization's, the unit's and the workspace's", () => {
    expect(scopedRetentionDays({ messages: 90 }, false, [null, { messages: 7 }], "messages")).toBe(7);
    expect(scopedRetentionDays({ messages: 90 }, false, [{ messages: 30 }, { messages: 60 }], "messages")).toBe(30);
    expect(scopedRetentionDays({ messages: 90 }, false, [null, null], "messages")).toBe(90);
    // Kept by the organization: a scope's period still applies.
    expect(scopedRetentionDays({}, false, [null, { messages: 7 }], "messages")).toBe(7);
    // Longer only where the organization allows it.
    expect(scopedRetentionDays({ messages: 30 }, false, [null, { messages: 365 }], "messages")).toBe(30);
    expect(scopedRetentionDays({ messages: 30 }, true, [null, { messages: 365 }], "messages")).toBe(365);
    expect(scopedRetentionDays({ messages: 30 }, true, [{ messages: 100 }, { messages: 365 }], "messages")).toBe(100);
    // The archived repositories' index is the organization's alone.
    expect(scopedRetentionDays({}, false, [null, { archived_code_index: 1 }], "archived_code_index")).toBe(30);
  });

  it("refuses a longer period than the organization's unless allowed, naming it", () => {
    expect(scopeRetentionProblem({ messages: 30 }, false, "messages", 31)).toBe("Messages: the organization keeps them 30 days, and only an owner can allow longer here (Admin → Data).");
    expect(scopeRetentionProblem({ messages: 30 }, true, "messages", 31)).toBeNull();
    expect(scopeRetentionProblem({}, false, "messages", 3650)).toBeNull();
    const form = (v: Record<string, string>) => (k: string) => v[k] ?? "";
    expect(parseScopeRetention(form({ messages: "7", run_events: "" }), { messages: 90 }, false)).toEqual({ settings: { messages: 7 }, problem: null });
    expect(parseScopeRetention(form({ messages: "0" }), {}, false).problem).toMatchObject({ kind: "messages" });
    expect(parseScopeRetention(form({ sessions: "400" }), { sessions: 365 }, false).problem).toMatchObject({ kind: "sessions" });
  });

  it("adds Sessions and plans, off by default", () => {
    expect(RETENTION_KINDS[0]).toBe("sessions");
    expect(scopedRetentionDays({}, false, [], "sessions")).toBeNull();
  });
});

describe("legal holds (gustwork#223)", () => {
  const holds: LegalHold[] = [
    { id: "1", kind: "workspace", targetId: "ws", targetName: "API", reason: "Case 1" },
    { id: "2", kind: "person", targetId: "sam", targetName: "Sam Lee", reason: "Case 2" },
  ];

  it("finds the hold that covers a session, its workspace or a person in it", () => {
    expect(holdOn(holds, { workspaceIds: ["ws"] })?.id).toBe("1");
    expect(holdOn(holds, { workspaceIds: ["other"], personIds: [null, "sam"] })?.id).toBe("2");
    expect(holdOn(holds, { sessionIds: ["ws"] })).toBeNull();
  });

  it("says what is held and why only to people who may know (gustwork#417)", () => {
    expect(heldSentence("This workspace", holds[1]!, { details: true })).toBe("This workspace is under the legal hold on Sam Lee's work (Case 2), so it can't be deleted. An owner can release the hold on Admin → Data.");
    expect(heldSentence("This workspace", holds[1]!, { details: false })).toBe("This workspace is under a legal hold, so it can't be deleted. An owner can release the hold on Admin → Data.");
  });

  it("needs a reason, and reads a session from its link or ID", () => {
    expect(() => parseHoldReason("  ")).toThrow(/Say why/);
    expect(parseHoldReason(" Case\n2026-14 ")).toBe("Case 2026-14");
    const id = "0b9e7a7c-1f6e-4c39-9a51-6f5f7c2d8e10";
    expect(sessionIdFrom(`https://gustwork.acme.com/w/1b9e7a7c-1f6e-4c39-9a51-6f5f7c2d8e10/s/${id}?panel=hidden`)).toBe(id);
    expect(sessionIdFrom(id.toUpperCase())).toBe(id);
    expect(sessionIdFrom("Fix login")).toBeNull();
  });
});
