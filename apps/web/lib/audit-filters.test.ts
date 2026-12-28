import { describe, expect, it } from "vitest";
import { filtersToParams, isFiltered, likeEscape, parseAuditFilters } from "./audit-filters";

const NOW = new Date("2026-11-30T12:00:00Z");
const ID = "00000000-0000-4000-8000-000000000001";

describe("audit log filters", () => {
  it("defaults to the last 30 days", () => {
    expect(parseAuditFilters({}, NOW)).toMatchObject({ from: "2026-10-31", to: null, category: null, page: 1 });
    expect(isFiltered(parseAuditFilters({}, NOW), NOW)).toBe(false);
  });

  it("treats a cleared From date as all time", () => {
    const f = parseAuditFilters({ from: "" }, NOW);
    expect(f.from).toBeNull();
    expect(isFiltered(f, NOW)).toBe(true);
    expect(filtersToParams(f).get("from")).toBe("");
  });

  it("ignores malformed values instead of failing the query", () => {
    expect(parseAuditFilters({ category: "nope", action: "drop table", actor: "x'; --", team: "1", from: "yesterday", page: "-3" }, NOW)).toMatchObject({
      category: null,
      action: null,
      actor: null,
      team: null,
      from: null,
      page: 1,
    });
  });

  it("round-trips through the URL", () => {
    const f = parseAuditFilters({ category: "people", action: "member.role_changed", actor: ID, from: "2026-07-01", to: "2026-09-30", q: "Ana", page: "2" }, NOW);
    expect(parseAuditFilters(Object.fromEntries(filtersToParams(f)), NOW)).toEqual(f);
  });

  it("accepts System as an actor", () => {
    expect(parseAuditFilters({ actor: "system" }, NOW).actor).toBe("system");
  });

  it("escapes LIKE wildcards in search", () => {
    expect(likeEscape("100%_done\\")).toBe("100\\%\\_done\\\\");
  });
});
