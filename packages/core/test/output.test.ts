import { describe, expect, it } from "vitest";
import { execResult, OutputTail } from "../src/output";

describe("OutputTail", () => {
  const bytes = (n: number, from = 0) => Buffer.from(Array.from({ length: n }, (_, i) => (from + i) % 251));

  it("keeps everything up to the limit", () => {
    const out = new OutputTail(10);
    out.push(Buffer.from("hello "));
    out.push(Buffer.from("all"));
    expect(out.text()).toBe("hello all");
    out.push(Buffer.from("!"));
    expect([out.text(), out.truncated]).toEqual(["hello all!", false]);
  });

  it("keeps the last bytes of a longer output, whatever pieces it comes in", () => {
    const max = 1000;
    for (const total of [1001, 1999, 2000, 2001, 5000, 20_000]) {
      for (const piece of [1, 7, 499, 999, 1000, 1001, 2500, total]) {
        const all = bytes(total);
        const out = new OutputTail(max);
        for (let i = 0; i < total; i += piece) out.push(all.subarray(i, i + piece));
        expect(out.bytes().equals(all.subarray(-max)), `${total} bytes in pieces of ${piece}`).toBe(true);
        expect(out.truncated).toBe(true);
      }
    }
  });

  it("never holds more than twice the limit", () => {
    const out = new OutputTail(1000);
    const held = () => (out as unknown as { buf: Buffer }).buf.length;
    let most = 0;
    for (let i = 0; i < 5000; i++) {
      out.push(bytes(1 + (i % 300), i));
      most = Math.max(most, held());
    }
    out.push(bytes(50_000));
    expect(Math.max(most, held())).toBeLessThanOrEqual(2000);
  });

  it("doesn't start in the middle of a character", () => {
    const text = "aé€😀".repeat(50);
    for (let max = 1; max < 40; max++) {
      const out = new OutputTail(max);
      out.push(Buffer.from(text));
      expect(text.endsWith(out.text()), `${max} bytes: ${JSON.stringify(out.text())}`).toBe(true);
      expect(Buffer.byteLength(out.text())).toBeGreaterThan(max - 4);
    }
  });

  it("leaves output that isn't text alone when nothing was cut", () => {
    const out = new OutputTail(10);
    out.push(Buffer.from([0x80, 0x61]));
    expect(out.text()).toBe("�a");
  });

  it("a result says that stdout was cut, not stderr", () => {
    const [cut, whole] = [new OutputTail(3), new OutputTail(3)];
    cut.push(Buffer.from("abcdef"));
    whole.push(Buffer.from("abc"));
    expect(execResult(0, cut, whole)).toEqual({ exitCode: 0, stdout: "def", stderr: "abc", truncated: true });
    expect(execResult(1, whole, cut)).toEqual({ exitCode: 1, stdout: "abc", stderr: "def" });
  });
});
