import { describe, expect, it } from "vitest";
import { changeFor, diffPlans, diffWords, parseBlocks, parseSections } from "./plan-diff";

const v1 = `# Migrate billing

Move invoices to the new store.

## Approach
- Copy rows in one transaction.
- Switch reads.

## Rollback
Restore the snapshot.

## Risks
Downtime during the copy.`;

describe("diffWords", () => {
  it("marks inserted and removed words and joins a rewritten phrase", () => {
    const pieces = diffWords("Copy rows in one transaction.", "Copy rows in batches of 1,000.");
    expect(pieces.filter((p) => p.op === "same").map((p) => p.text).join("")).toBe("Copy rows in .");
    expect(pieces.filter((p) => p.op === "del").map((p) => p.text)).toEqual(["one transaction"]);
    expect(pieces.filter((p) => p.op === "ins").map((p) => p.text)).toEqual(["batches of 1,000"]);
  });
});

describe("parse", () => {
  it("splits sections at ## outside code fences and blocks by kind", () => {
    const secs = parseSections("Intro\n\n## A\n```\n## not a heading\n```\n## B\nText");
    expect(secs.map((s) => s.title)).toEqual(["", "A", "B"]);
    const kinds = parseBlocks("### Sub\n\n- one\n  more\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```ts\nx()\n```").map((b) => b.kind);
    expect(kinds).toEqual(["heading", "item", "item", "table", "code"]);
  });
});

describe("diffPlans", () => {
  it("reports no changes for identical plans", () => {
    const d = diffPlans(v1, v1);
    expect(d.changes).toBe(0);
    expect(d.sectionsChanged).toBe(0);
  });

  it("diffs a changed list item by word and leaves the rest alone", () => {
    const d = diffPlans(v1, v1.replace("Copy rows in one transaction.", "Copy rows in batches of 1,000."));
    expect(d.sectionsChanged).toBe(1);
    expect(d.changes).toBe(1);
    const approach = d.sections.find((s) => s.title === "Approach")!;
    const op = approach.ops.find((o) => o.op === "change");
    expect(op && op.op === "change" && op.detail.kind).toBe("words");
    expect(d.additions).toBe(1);
    expect(d.removals).toBe(1);
  });

  it("pairs a changed block with its closest match, not the first similar one", () => {
    const a = "## Stack\n### PR 3 — Add SEPA Verification of Payee\n- Check names";
    const b = "## Stack\n### PR 3 — Add SEPA Instant behind the resolver\n- Instant adapter\n\n### PR 4 — Add SEPA Verification of Payee\n- Check names";
    const ops = diffPlans(a, b).sections[0]!.ops;
    expect(ops.map((o) => o.op)).toEqual(["ins", "ins", "change", "same"]);
  });

  it("shows a moved section as moved, not removed and added", () => {
    const moved = v1.replace("## Rollback\nRestore the snapshot.\n\n", "") + "\n\n## Rollback\nRestore the snapshot first.";
    const d = diffPlans(v1, moved);
    const rb = d.sections.find((s) => s.title === "Rollback")!;
    expect(rb.status).toBe("changed");
    expect(rb.movedFrom).toBe("Approach");
    expect(d.sections.filter((s) => s.status === "removed" || s.status === "added")).toHaveLength(0);
  });

  it("keeps removed sections in their old place and counts added ones", () => {
    const d = diffPlans(v1, v1.replace("## Rollback\nRestore the snapshot.\n\n", "") + "\n\n## Testing\nRun the suite.");
    expect(d.sections.map((s) => [s.title, s.status])).toEqual([
      ["", "same"],
      ["Approach", "same"],
      ["Rollback", "removed"],
      ["Risks", "same"],
      ["Testing", "added"],
    ]);
  });

  it("matches a renamed section by its content", () => {
    const d = diffPlans(v1, v1.replace("## Risks", "## Known risks"));
    const s = d.sections.find((x) => x.title === "Known risks")!;
    expect(s.status).toBe("changed");
    expect(s.titlePieces?.some((p) => p.op === "ins" && p.text.includes("Known"))).toBe(true);
  });

  it("diffs code by line and tables by cell", () => {
    const a = "## Steps\n```\nstep one\nstep two\n```\n\n| Step | Owner |\n|---|---|\n| Copy | Ana |";
    const b = "## Steps\n```\nstep one\nstep 2\n```\n\n| Step | Owner |\n|---|---|\n| Copy | Lee |";
    const ops = diffPlans(a, b).sections[0]!.ops.filter((o) => o.op === "change");
    expect(ops.map((o) => o.op === "change" && o.detail.kind)).toEqual(["lines", "table"]);
    const table = ops[1]!;
    if (table.op !== "change" || table.detail.kind !== "table") throw new Error("expected a table");
    const row = table.detail.rows.find((r) => r.op === "change");
    expect(row && row.op === "change" && row.cells[1]).toEqual([
      { op: "del", text: "Ana" },
      { op: "ins", text: "Lee" },
    ]);
  });

  it("switches to section-level marks when most of the plan changed", () => {
    const other = `# Something else\n\n${"Entirely new words about a different topic. ".repeat(20)}\n\n## Plan\nWrite it again from scratch with nothing shared.`;
    const d = diffPlans(v1 + "\n" + "Filler sentence that pads the plan a little. ".repeat(6), other);
    expect(d.rewritten).toBe(true);
    expect(d.sections.filter((s) => s.status !== "same").every((s) => s.n)).toBe(true);
  });

  it("links a review note to the change that touched its quote", () => {
    const d = diffPlans(v1, v1.replace("Downtime during the copy.", "No downtime: the copy runs online."));
    expect(changeFor(d, "Downtime during")).toBe(1);
    expect(changeFor(d, "Switch reads")).toBeNull();
  });

  it("handles a long plan quickly", () => {
    const section = (i: number) => `## Section ${i}\n${"Some words that repeat in every paragraph of the plan. ".repeat(10)}\n\n- item ${i}\n`;
    const a = Array.from({ length: 200 }, (_, i) => section(i)).join("\n");
    const b = a.replace("- item 50", "- item fifty").replace("## Section 120", "## Section 120\nNew line.");
    const t = performance.now();
    const d = diffPlans(a, b);
    expect(performance.now() - t).toBeLessThan(1000);
    expect(d.changes).toBe(2);
  });
});
