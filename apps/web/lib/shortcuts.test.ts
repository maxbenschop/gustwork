import { describe, expect, it } from "vitest";
import { ariaKeyShortcuts, groupsFor, keyCap, parseKeys, spokenKeys } from "./shortcuts";

describe("parseKeys", () => {
  it("reads chords, sequences and alternatives", () => {
    expect(parseKeys("mod+k")).toEqual([[["mod", "k"]]]);
    expect(parseKeys("g h")).toEqual([[["g"], ["h"]]]);
    expect(parseKeys("j|k")).toEqual([[["j"]], [["k"]]]);
    expect(parseKeys("[|]")).toEqual([[["["]], [["]"]]]);
    expect(parseKeys("/")).toEqual([[["/"]]]);
  });
});

describe("keyCap", () => {
  it("shows the Apple or the PC name of a modifier", () => {
    expect(keyCap("mod", true)).toBe("⌘");
    expect(keyCap("mod", false)).toBe("Ctrl");
    expect(keyCap("alt", false)).toBe("Alt");
  });
  it("prints letters as capitals and leaves symbols alone", () => {
    expect(keyCap("k", true)).toBe("K");
    expect(keyCap("?", true)).toBe("?");
    expect(keyCap("down", false)).toBe("↓");
  });
});

describe("spokenKeys", () => {
  it("says the keys in words", () => {
    expect(spokenKeys("mod+k")).toBe("Command K");
    expect(spokenKeys("mod+k", false)).toBe("Control K");
    expect(spokenKeys("g h")).toBe("G then H");
    expect(spokenKeys("j|k")).toBe("J or K");
  });
});

describe("ariaKeyShortcuts", () => {
  it("lists both platforms for mod", () => {
    expect(ariaKeyShortcuts("mod+k")).toBe("Meta+K Control+K");
    expect(ariaKeyShortcuts("alt+down")).toBe("Alt+ArrowDown");
    expect(ariaKeyShortcuts("g h")).toBe("G H");
  });
});

describe("groupsFor", () => {
  it("lists the current page's groups first", () => {
    expect(groupsFor("/reviews")[0]).toMatchObject({ here: true, group: { title: "Reviews" } });
    expect(groupsFor("/")[0]).toMatchObject({ here: false, group: { title: "General" } });
  });
});
