// Run with: node --test scripts/check-design.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./check-design.mjs", import.meta.url));

/** Runs the check on a tree holding one component with this JSX. */
function check(jsx) {
  const dir = mkdtempSync(join(tmpdir(), "check-design-"));
  try {
    writeFileSync(join(dir, "Page.tsx"), `export const Page = () => (\n${jsx}\n);\n`);
    const r = spawnSync(process.execPath, [SCRIPT, dir], { encoding: "utf8" });
    return { ok: r.status === 0, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("dialog-in-p: fails a dialog inside a paragraph, at the dialog's line", () => {
  const r = check('<p className="table-foot">\n  Several departments? <NewUnitDialog trigger="Add" />\n</p>');
  assert.equal(r.ok, false);
  assert.match(r.out, /Page\.tsx:3:\d+ +dialog-in-p +<NewUnitDialog> in <p>/);
  assert.match(check("<p>\n  <dialog>Hi</dialog>\n</p>").out, /dialog-in-p/);
  assert.match(check("<p>{open && <FormDialog><p>Sure?</p></FormDialog>}</p>").out, /dialog-in-p/);
});

test("dialog-in-p: passes a dialog beside a paragraph, in a div, or holding one", () => {
  for (const jsx of [
    '<div className="table-foot">Several departments? <NewUnitDialog trigger="Add" /></div>',
    "<><p>Text</p><FormDialog /></>",
    "<FormDialog><p>Text</p></FormDialog>",
    "<><pre>Text</pre><FormDialog /></>",
    "<p>Text <DialogHint /></p>",
  ]) {
    const r = check(jsx);
    assert.equal(r.ok, true, `${jsx}\n${r.out}`);
  }
});

test("dialog-in-p: a design-allow comment with a reason escapes it", () => {
  assert.equal(check("<p>\n  <FakeDialog /> {/* design-allow: renders only text */}\n</p>").ok, true);
});
