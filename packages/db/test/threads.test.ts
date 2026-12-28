import { describe, expect, it } from "vitest";
import type { Db } from "../src/index";
import { carryThreads } from "../src/threads";

/**
 * A fake database: `select` returns `rows`, and every write is recorded as
 * { op, values } in order. Writes made inside `transaction` are flagged `tx`.
 */
function fakeDb(rows: unknown[]) {
  const writes: { op: string; values: Record<string, unknown>; tx: boolean }[] = [];
  let inTx = false;
  const builder = (op: string, values: Record<string, unknown> = {}): object =>
    new Proxy(() => {}, {
      get: (_t, prop) => {
        if (prop === "then") {
          if (op !== "select") writes.push({ op, values, tx: inTx });
          return (resolve: (v: unknown) => void) => resolve(op === "select" ? rows : []);
        }
        return (arg: unknown) => builder(op, prop === "set" || prop === "values" ? (arg as Record<string, unknown>) : values);
      },
    });
  const db = {
    select: () => builder("select"),
    update: () => builder("update"),
    insert: () => builder("insert"),
    transaction: async (fn: (tx: unknown) => Promise<void>) => {
      inTx = true;
      try {
        await fn(db);
      } finally {
        inTx = false;
      }
    },
  };
  return { db: db as unknown as Db, writes };
}

const prev = { id: "v2", version: 2, content: "## Approach\n- Migrate all rows in one transaction\n- Quotes reuse existing fee utilities\n" };
const next = { id: "v3", version: 3, content: "## Approach\n- Migrate all rows in one transaction\n" };
const thread = (id: string, quote: string, extra: Record<string, unknown> = {}) => ({ id, quote, originVersion: null, anchor: "anchored", ...extra });

describe("carryThreads", () => {
  it("moves a thread and its replies to the new version, inside one transaction", async () => {
    const { db, writes } = fakeDb([thread("t1", "Migrate all rows in one transaction")]);
    await carryThreads(db, prev, next, []);
    expect(writes).toEqual([
      { op: "update", values: { planVersionId: "v3", quote: "Migrate all rows in one transaction", anchor: "anchored", originVersion: 2 }, tx: true },
      { op: "update", values: { planVersionId: "v3" }, tx: true },
    ]);
  });

  it("leaves a thread whose passage is gone on the old version, marked outdated", async () => {
    const { db, writes } = fakeDb([thread("t1", "Quotes reuse existing fee utilities")]);
    await carryThreads(db, prev, next, []);
    expect(writes).toEqual([{ op: "update", values: { anchor: "outdated", originVersion: 2 }, tx: true }]);
  });

  it("replies 'Addressed in Version N' on threads sent to the agent, without resolving them", async () => {
    const { db, writes } = fakeDb([thread("t1", "Migrate all rows in one transaction"), thread("t2", "Quotes reuse existing fee utilities")]);
    await carryThreads(db, prev, next, ["t1", "t2"]);
    const replies = writes.filter((w) => w.op === "insert").map((w) => w.values);
    expect(replies).toEqual([
      expect.objectContaining({ parentId: "t1", planVersionId: "v3", body: "Addressed in Version 3.", author: "Agent" }),
      expect.objectContaining({ parentId: "t2", planVersionId: "v2", body: "Addressed in Version 3.", author: "Agent" }),
    ]);
    expect(writes.some((w) => "resolved" in w.values)).toBe(false);
  });

  it("skips threads that are already outdated", async () => {
    const { db, writes } = fakeDb([thread("t1", "Migrate all rows in one transaction", { anchor: "outdated" })]);
    await carryThreads(db, prev, next, ["t1"]);
    expect(writes).toEqual([]);
  });
});
