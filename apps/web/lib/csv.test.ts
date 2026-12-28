import { describe, expect, it } from "vitest";
import { csvCell } from "./csv";

describe("csvCell", () => {
  it("leaves plain text alone", () => expect(csvCell("Ana Ruiz")).toBe("Ana Ruiz"));
  it("quotes commas, quotes and new lines", () => expect(csvCell('a, "b"\nc')).toBe('"a, ""b""\nc"'));
  it("defuses formulas", () => {
    expect(csvCell("=HYPERLINK(\"x\")")).toBe("\"'=HYPERLINK(\"\"x\"\")\"");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("-1")).toBe("'-1");
  });
});
