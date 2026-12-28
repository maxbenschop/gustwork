import { describe, expect, it } from "vitest";
import { describeCi, describeIgnored, ignoresCheck, judgeCi, parseChecksConfig, parseIgnoredChecks, type JudgedCheck } from "../src/index";

const check = (name: string, state: JudgedCheck["state"], more: Partial<JudgedCheck> = {}): JudgedCheck => ({ name, state, ...more });
const judge = (checks: JudgedCheck[], ignore?: string[]) => judgeCi(checks, { ignore }, (c) => `- ${c.name}: failed`);

describe("ignore list patterns (gustwork#210)", () => {
  it("takes one pattern per line, dropping blanks and repeats", () => {
    expect(parseIgnoredChecks(" coverage/*\n\n  Vercel – *  \r\ncoverage/*\nCOVERAGE/*\n")).toEqual(["coverage/*", "Vercel – *"]);
    expect(parseIgnoredChecks(["codecov/patch", " "])).toEqual(["codecov/patch"]);
    expect(parseIgnoredChecks("")).toEqual([]);
  });

  it("refuses a pattern that ignores every check, one that is too long, and too many", () => {
    expect(() => parseIgnoredChecks("*")).toThrow(/would ignore every check.*Don't wait for CI/);
    expect(() => parseIgnoredChecks("**")).toThrow(/every check/);
    expect(() => parseIgnoredChecks("x".repeat(201))).toThrow(/200 characters/);
    expect(() => parseIgnoredChecks(Array.from({ length: 51 }, (_, i) => `check-${i}`))).toThrow(/50 patterns/);
  });

  it("matches whole names without regard to case, with * for any run of characters", () => {
    expect(ignoresCheck(["coverage"], "Coverage")).toBe(true);
    expect(ignoresCheck(["coverage"], "coverage/patch")).toBe(false);
    expect(ignoresCheck(["coverage/*"], "coverage/patch")).toBe(true);
    expect(ignoresCheck(["*deploy*"], "Preview Deploy (eu)")).toBe(true);
    expect(ignoresCheck(["vercel*api"], "Vercel – api")).toBe(true);
    expect(ignoresCheck(["a*a"], "a")).toBe(false);
    expect(ignoresCheck(["a*b*c"], "a-c-b")).toBe(false);
    expect(ignoresCheck(["a*b*c"], "a-b-c")).toBe(true);
    // Everything but * is literal: no regular expressions.
    expect(ignoresCheck(["ci (lint)", "a.b"], "ci (lint)")).toBe(true);
    expect(ignoresCheck(["a.b"], "axb")).toBe(false);
    expect(ignoresCheck([], "anything")).toBe(false);
  });

  it("is read from ci.ignoreChecks in .gustwork/config.yml", () => {
    expect(parseChecksConfig("ci:\n  ignoreChecks:\n    - coverage/*\n    - Preview Deploy\n").ci).toEqual({ ignoreChecks: ["coverage/*", "Preview Deploy"] });
    expect(parseChecksConfig("checks: []\n").ci).toBeUndefined();
    expect(() => parseChecksConfig("ci:\n  ignoreChecks: ['*']\n")).toThrow();
    expect(() => parseChecksConfig("ci:\n  ignore: [coverage]\n")).toThrow();
  });
});

describe("the verdict on a commit's checks (gustwork#210)", () => {
  it("counts every check when the host doesn't say which are required", async () => {
    expect(await judge([])).toEqual({ state: "pending", failures: "", none: true });
    expect(await judge([check("unit", "passed"), check("lint", "pending")])).toMatchObject({ state: "pending" });
    expect(await judge([check("unit", "passed"), check("lint", "passed")])).toEqual({
      state: "success",
      failures: "",
      checks: { passed: 2, total: 2 },
      list: [
        { name: "unit", state: "passed" },
        { name: "lint", state: "passed" },
      ],
    });
    expect(await judge([check("unit", "failed"), check("lint", "passed"), check("e2e", "failed")])).toMatchObject({ state: "failure", failures: "- unit: failed\n\n- e2e: failed", checks: { passed: 1, total: 3 } });
  });

  it("goes by the required checks alone when the host names them", async () => {
    const status = await judge([check("build", "passed", { required: true }), check("coverage", "failed", { required: false }), check("preview", "pending", { required: false })]);
    expect(status).toMatchObject({ state: "success", failures: "", checks: { passed: 1, total: 1 } });
    expect(status.ignored).toEqual([
      { name: "coverage", state: "failed", why: "optional" },
      { name: "preview", state: "pending", why: "optional" },
    ]);
    const failed = await judge([check("build", "failed", { required: true }), check("coverage", "failed", { required: false })]);
    expect(failed).toMatchObject({ state: "failure", failures: "- build: failed", checks: { passed: 0, total: 1 } });
  });

  it("waits for a required check that hasn't reported, and doesn't take an optional one for all of CI", async () => {
    const expected = check("build", "pending", { required: true, expected: true });
    // Nothing reported at all: the "no CI" grace applies.
    expect(await judge([expected])).toMatchObject({ state: "pending", none: true });
    // Only checks that don't count reported, finished or not: the commit has CI, and the required check gets its grace.
    for (const other of [check("preview", "passed", { required: false }), check("preview", "pending", { required: false }), check("coverage", "failed", { required: false })]) {
      const waiting = await judge([other, expected]);
      expect(waiting).toMatchObject({ state: "pending", awaiting: ["build"] });
      expect(waiting.none).toBeUndefined();
    }
    // The same when what reported is on the ignore list.
    expect(await judge([check("deploy", "pending", { required: true }), expected], ["deploy"])).toMatchObject({ state: "pending", awaiting: ["build"] });
    const status = await judge([check("unit", "pending", { required: true }), expected]);
    expect(status).toMatchObject({ state: "pending" });
    expect(status.none).toBeUndefined();
    expect(status.awaiting).toBeUndefined();
    // Everything that reported passed: only the missing required check is waited for, by name.
    expect(await judge([check("unit", "passed", { required: true }), check("lint", "passed", { required: false }), expected])).toMatchObject({ state: "pending", awaiting: ["build"] });
    // A failure doesn't wait for it.
    expect(await judge([check("unit", "failed", { required: true }), expected])).toMatchObject({ state: "failure", failures: "- unit: failed", checks: { passed: 0, total: 2 } });
    // An ignored check that isn't there isn't reported as left out.
    expect((await judge([check("unit", "passed", { required: true }), expected], ["build"])).ignored).toBeUndefined();
  });

  it("counts every check that reported once no required check is among them", async () => {
    // What a host answers after the engine gave up on the missing required checks (`expectMissing: false`).
    expect(await judge([check("coverage", "passed", { required: false }), check("lint", "passed", { required: false })])).toMatchObject({ state: "success", checks: { passed: 2, total: 2 } });
    const failed = await judge([check("coverage", "failed", { required: false }), check("lint", "passed", { required: false })]);
    expect(failed).toMatchObject({ state: "failure", failures: "- coverage: failed", checks: { passed: 1, total: 2 } });
    expect(failed.ignored).toBeUndefined();
    expect(await judge([check("preview", "pending", { required: false })])).toMatchObject({ state: "pending" });
    // The ignore list still applies.
    expect(await judge([check("coverage", "failed", { required: false }), check("lint", "passed", { required: false })], ["coverage"])).toMatchObject({ state: "success", checks: { passed: 1, total: 1 }, ignored: [{ name: "coverage", state: "failed", why: "ignored" }] });
  });

  it("leaves ignored checks out, required or not, and says why", async () => {
    const status = await judge([check("build", "passed", { required: true }), check("approval", "pending", { required: true }), check("coverage", "failed", { required: false })], ["approval"]);
    expect(status).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
    expect(status.ignored).toEqual([
      { name: "approval", state: "pending", why: "ignored" },
      { name: "coverage", state: "failed", why: "optional" },
    ]);
    // Everything that reported is ignored: nothing that counts has reported yet.
    expect(await judge([check("coverage", "failed")], ["cov*"])).toMatchObject({ state: "pending", none: true, onlyIgnored: true, ignored: [{ name: "coverage", state: "failed", why: "ignored" }] });
    // Nothing reported at all is not that.
    expect((await judge([])).onlyIgnored).toBeUndefined();
  });

  it("counts the optional checks when every required check is on the ignore list", async () => {
    const approval = check("approval", "pending", { required: true });
    const passed = await judge([approval, check("coverage", "passed", { required: false })], ["approval"]);
    expect(passed).toMatchObject({ state: "success", checks: { passed: 1, total: 1 }, ignored: [{ name: "approval", state: "pending", why: "ignored" }] });
    expect(await judge([approval, check("coverage", "failed", { required: false })], ["approval"])).toMatchObject({ state: "failure" });
    // Also when the ignored required check hasn't reported: it isn't waited for.
    const unreported = await judge([{ ...approval, expected: true }, check("coverage", "passed", { required: false })], ["approval"]);
    expect(unreported).toMatchObject({ state: "success" });
    expect(unreported.awaiting).toBeUndefined();
    // With nothing else on the commit, nothing counts.
    expect(await judge([approval], ["approval"])).toMatchObject({ state: "pending", none: true, onlyIgnored: true });
  });

  it("doesn't call it passed when every check that counts was skipped (gustwork#383)", async () => {
    const skipped = (name: string, more: Partial<JudgedCheck> = {}) => check(name, "passed", { skipped: true, ...more });
    expect(await judge([skipped("test"), skipped("lint")])).toEqual({
      state: "pending",
      failures: "",
      unchecked: "skipped",
      list: [
        { name: "test", state: "passed", skipped: true },
        { name: "lint", state: "passed", skipped: true },
      ],
    });
    // One that did run is a verdict, as is one that failed.
    expect(await judge([skipped("test"), check("lint", "passed")])).toMatchObject({ state: "success", checks: { passed: 2, total: 2 } });
    expect(await judge([skipped("test"), check("lint", "failed")])).toMatchObject({ state: "failure", failures: "- lint: failed" });
    // It goes by the checks that count: the required ones where the host names them, and none on the ignore list.
    expect(await judge([skipped("test", { required: true }), check("labels", "passed", { required: false })])).toMatchObject({ state: "pending", unchecked: "skipped" });
    expect(await judge([skipped("test"), check("preview", "passed")], ["preview"])).toMatchObject({ state: "pending", unchecked: "skipped" });
    // A required check that has yet to report comes first.
    const waiting = await judge([skipped("test", { required: true }), check("build", "pending", { required: true, expected: true })]);
    expect(waiting).toMatchObject({ state: "pending", awaiting: ["build"] });
    expect(waiting.unchecked).toBeUndefined();
  });

  it("says that nothing ran only when the host says so and no other check reported (gustwork#381)", async () => {
    const on = (checks: JudgedCheck[], started: boolean | undefined, ignore?: string[]) => judgeCi(checks, { started, ignore }, (c) => `- ${c.name}: failed`);
    expect(await on([], false)).toEqual({ state: "pending", failures: "", none: true, unchecked: "not_run" });
    expect(await on([check("build", "pending", { required: true, expected: true })], false)).toMatchObject({ none: true, unchecked: "not_run", list: [{ name: "build", state: "pending", required: true }] });
    // Something was started, or the host can't tell.
    for (const started of [true, undefined]) expect(await on([], started)).toEqual({ state: "pending", failures: "", none: true });
    // CI from elsewhere decides as it always did.
    expect(await on([check("buildkite", "passed")], false)).toMatchObject({ state: "success" });
    expect((await on([check("preview", "passed")], false, ["preview"])).unchecked).toBeUndefined();
  });

  it("says when a missing required check may still come from a workflow that is running (gustwork#386)", async () => {
    const gate = check("all-green", "pending", { required: true, expected: true });
    const build = check("build", "passed", { required: true });
    const test = (state: JudgedCheck["state"]) => check("test", state, { required: false, ...(state === "pending" ? { more: true } : {}) });
    expect(await judge([test("pending"), gate])).toMatchObject({ state: "pending", awaiting: ["all-green"], mayStillCome: true });
    expect(await judge([build, test("pending"), gate])).toMatchObject({ state: "pending", awaiting: ["all-green"], mayStillCome: true });
    // Nothing is running that could bring it: finished, someone else's check, or on the ignore list.
    expect((await judge([test("passed"), gate])).mayStillCome).toBeUndefined();
    expect((await judge([check("bot", "pending", { required: false }), gate])).mayStillCome).toBeUndefined();
    expect((await judge([test("pending"), gate], ["test"])).mayStillCome).toBeUndefined();
  });

  it("describes what was left out, and counts it in the run's summary", () => {
    expect(
      describeIgnored([
        { name: "coverage", state: "failed", why: "optional" },
        { name: "preview", state: "pending", why: "ignored" },
      ]),
    ).toBe("coverage failed (not required), preview still running (on the ignore list)");
    expect(describeIgnored([{ name: "e2e", state: "pending", why: "missing" }])).toBe("e2e never reported (required)");
    expect(describeIgnored(Array.from({ length: 5 }, (_, i) => ({ name: `c${i}`, state: "failed" as const, why: "optional" as const })), 2)).toBe("c0 failed (not required), c1 failed (not required), 3 more");
    const ignored = [{ name: "coverage", state: "failed" as const, why: "optional" as const }];
    expect(describeCi([{ outcome: "passed", fixesUsed: 0, ignored }])).toBe("Passed · 1 check ignored");
    expect(describeCi([{ outcome: "passed", fixesUsed: 1, ignored }, { outcome: "passed", fixesUsed: 1, ignored: [...ignored, { name: "preview", state: "pending", why: "ignored" }] }])).toBe("Passed after 1 fix push · 2 checks ignored");
  });
});
