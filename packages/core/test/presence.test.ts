import { describe, expect, it } from "vitest";
import { GONE_MS, IDLE_MS, STALE_MS, describeViewer, isIdle, parseBeat, sameOrigin, typingLine, viewers, type PresenceBeat } from "../src/index";

const NOW = 1_800_000_000_000;
const beat = (conn: string, userId: string, over: Partial<PresenceBeat> = {}): PresenceBeat => ({ conn, userId, name: userId, viewing: "conversation", activeAt: NOW, seenAt: NOW, ...over });

describe("viewers", () => {
  it("shows one entry for the same person in two tabs: the tab they last used", () => {
    const list = viewers([beat("tab-1", "ana", { viewing: "conversation", activeAt: NOW - 60_000 }), beat("tab-2", "ana", { viewing: "plan", section: 2 })], NOW);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ userId: "ana", viewing: "plan", section: 2 });
  });

  it("keeps what someone is doing in one tab when another tab of theirs is the active one", () => {
    const [ana] = viewers([beat("tab-1", "ana", { activeAt: NOW - 60_000, activity: { kind: "typing" } }), beat("tab-2", "ana", { viewing: "plan" })], NOW);
    expect(ana).toMatchObject({ viewing: "plan", activity: { kind: "typing" } });
  });

  it("drops a tab that stopped sending heartbeats", () => {
    expect(viewers([beat("t", "ana", { seenAt: NOW - STALE_MS - 1 })], NOW)).toEqual([]);
    expect(viewers([beat("t", "ana", { seenAt: NOW - STALE_MS + 1000 })], NOW)).toHaveLength(1);
  });

  it("dims people after 5 minutes without activity and removes them after 15", () => {
    const idle = beat("t", "ana", { activeAt: NOW - IDLE_MS - 1 });
    expect(viewers([idle], NOW)).toHaveLength(1);
    expect(isIdle(idle, NOW)).toBe(true);
    expect(isIdle(beat("t", "ana", { activeAt: NOW - IDLE_MS + 1000 }), NOW)).toBe(false);
    expect(viewers([beat("t", "ana", { activeAt: NOW - GONE_MS - 1 })], NOW)).toEqual([]);
  });

  it("lists the most recently active person first", () => {
    expect(viewers([beat("a", "ana", { activeAt: NOW - 5000 }), beat("b", "ben")], NOW).map((v) => v.userId)).toEqual(["ben", "ana"]);
  });
});

describe("describeViewer", () => {
  it("says where someone is looking", () => {
    const [v] = viewers([beat("t", "Ben", { viewing: "plan" })], NOW);
    expect(describeViewer(v!, NOW)).toBe("Ben, viewing the plan");
    expect(describeViewer({ ...v!, activeAt: NOW - IDLE_MS - 1 }, NOW)).toBe("Ben, idle");
  });
});

describe("typingLine", () => {
  it("reads naturally for any number of people", () => {
    expect(typingLine([])).toBe("");
    expect(typingLine(["Ben"])).toBe("Ben is typing");
    expect(typingLine(["Ben", "Ana"])).toBe("Ben and Ana are typing");
    expect(typingLine(["Ben", "Ana", "Cy"])).toBe("Ben, Ana and 1 other are typing");
    expect(typingLine(["Ben", "Ana", "Cy", "Di"])).toBe("Ben, Ana and 2 others are typing");
  });
});

describe("parseBeat", () => {
  const ok = { conn: "0b0c7a52-tab1", viewing: "plan", planVersionId: "v-1", section: 3, activity: { kind: "answering", messageId: "m-1" }, idleMs: 2000 };

  it("reads a heartbeat and turns idle time into a server timestamp", () => {
    expect(parseBeat(ok, NOW)).toEqual({ conn: "0b0c7a52-tab1", viewing: "plan", planVersionId: "v-1", section: 3, activity: { kind: "answering", messageId: "m-1" }, activeAt: NOW - 2000, seenAt: NOW });
  });

  it("never takes who the person is from the browser", () => {
    const parsed = parseBeat({ ...ok, userId: "someone-else", name: "Admin" }, NOW);
    expect(parsed).not.toHaveProperty("userId");
    expect(parsed).not.toHaveProperty("name");
  });

  it("refuses malformed heartbeats and drops fields it doesn't know", () => {
    expect(parseBeat(null, NOW)).toBeNull();
    expect(parseBeat({ ...ok, conn: "x" }, NOW)).toBeNull();
    expect(parseBeat({ ...ok, viewing: "admin" }, NOW)).toBeNull();
    expect(parseBeat({ ...ok, idleMs: -5 }, NOW)).toBeNull();
    expect(parseBeat({ ...ok, section: 1.5, activity: { kind: "shouting" }, planVersionId: "<script>" }, NOW)).toMatchObject({ section: undefined, activity: undefined, planVersionId: undefined });
  });
});

describe("sameOrigin", () => {
  it("accepts our own pages and requests without an Origin header", () => {
    expect(sameOrigin("https://gustwork.acme.com", "gustwork.acme.com")).toBe(true);
    expect(sameOrigin("http://localhost:3000", "localhost:3000")).toBe(true);
    expect(sameOrigin(null, "gustwork.acme.com")).toBe(true);
  });

  it("refuses other sites, and an origin that isn't a URL, without throwing", () => {
    expect(sameOrigin("https://evil.example", "gustwork.acme.com")).toBe(false);
    // A sandboxed frame sends the literal string "null".
    expect(sameOrigin("null", "gustwork.acme.com")).toBe(false);
    expect(sameOrigin("not a url", "gustwork.acme.com")).toBe(false);
    expect(sameOrigin("https://gustwork.acme.com", null)).toBe(false);
  });
});
