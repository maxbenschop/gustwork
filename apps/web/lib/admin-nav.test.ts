import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ADMIN_PAGES, type AdminUsageFacts, adminNav, advancedHolds, firstAdminPage, onAdminPage, usedAdminPages } from "./admin-nav";

const labels = (pages: { label: string }[]) => pages.map((p) => p.label);
const fresh: AdminUsageFacts = { tools: false, codeSearch: null, reviewerVersions: false, evalSets: false, evalRuns: false, auditStreams: false, policy: {}, branchPattern: null, retention: {}, redaction: {}, storeModelCallBodies: false };
const nav = (over: Partial<Parameters<typeof adminNav>[0]> = {}) => adminNav({ setupDone: false, used: usedAdminPages(fresh), canViewAuditLog: true, ...over });

describe("adminNav", () => {
  it("shows a fresh organization at most eight entries, counting Advanced itself", () => {
    const { main, advanced } = nav();
    expect(labels(main)).toEqual(["Setup", "Models", "People", "Usage", "Environments", "Integrations", "Security"]);
    expect(main.length + 1).toBeLessThanOrEqual(8);
    expect(labels(advanced)).toEqual(["Tools", "Code search", "Blueprints", "Reviewers", "Insights", "Audit log", "Policies", "Data"]);
  });

  it("keeps every page in exactly one of the two lists", () => {
    for (const setupDone of [false, true]) {
      for (const used of [[], ["tools", "policies"], ADMIN_PAGES.map((p) => p.key)] as const) {
        const { main, advanced } = nav({ setupDone, used });
        expect([...main, ...advanced].map((p) => p.key).sort()).toEqual(ADMIN_PAGES.map((p) => p.key).sort());
      }
    }
  });

  it("moves a page with data in it to the main list, after the core pages", () => {
    const { main, advanced } = nav({ used: ["policies", "tools"] });
    expect(labels(main)).toEqual(["Setup", "Models", "People", "Usage", "Environments", "Integrations", "Security", "Tools", "Policies"]);
    expect(labels(advanced)).not.toContain("Policies");
    expect(labels(advanced)).not.toContain("Tools");
  });

  it("moves Setup under Advanced once it is done", () => {
    const { main, advanced } = nav({ setupDone: true });
    expect(labels(main)).not.toContain("Setup");
    expect(labels(advanced)[0]).toBe("Setup");
  });

  it("lists the audit log only for people who may view it, used or not", () => {
    expect(labels(nav({ canViewAuditLog: false }).advanced)).not.toContain("Audit log");
    const promoted = nav({ canViewAuditLog: false, used: ["audit"] });
    expect(labels([...promoted.main, ...promoted.advanced])).not.toContain("Audit log");
  });

  it("is empty under Advanced when everything is in use", () => {
    expect(nav({ used: ADMIN_PAGES.map((p) => p.key) }).advanced).toEqual([]);
  });
});

describe("firstAdminPage", () => {
  it("is Setup until setup is done, then Models: the top of the sidebar's list", () => {
    expect(firstAdminPage(false).href).toBe("/admin/setup");
    expect(firstAdminPage(true).href).toBe("/admin/models");
    for (const setupDone of [false, true]) expect(firstAdminPage(setupDone)).toBe(nav({ setupDone, used: ADMIN_PAGES.map((p) => p.key) }).main[0]);
  });
});

describe("advancedHolds", () => {
  it("opens Advanced on one of its pages and its sub-pages, and on Evals for Reviewers", () => {
    const { advanced } = nav();
    expect(advancedHolds(advanced, "/admin/policies")).toBe(true);
    expect(advancedHolds(advanced, "/admin/audit/streaming")).toBe(true);
    expect(advancedHolds(advanced, "/admin/evals/abc")).toBe(true);
    expect(advancedHolds(advanced, "/admin/models")).toBe(false);
    expect(advancedHolds(advanced, "/admin/toolsmith")).toBe(false);
  });

  it("stays closed for a page that moved to the main list", () => {
    expect(advancedHolds(nav({ used: ["policies"] }).advanced, "/admin/policies")).toBe(false);
  });
});

describe("usedAdminPages", () => {
  it("finds nothing in a fresh organization", () => {
    expect(usedAdminPages(fresh)).toEqual([]);
  });

  it("counts a tool, a chosen code search backend, an eval run, a policy and a data setting", () => {
    expect(usedAdminPages({ ...fresh, tools: true })).toEqual(["tools"]);
    expect(usedAdminPages({ ...fresh, codeSearch: { backend: "builtin" } })).toEqual(["code-search"]);
    expect(usedAdminPages({ ...fresh, evalRuns: true })).toEqual(["reviewers"]);
    expect(usedAdminPages({ ...fresh, policy: { allowedModels: ["claude-*"] } })).toEqual(["policies"]);
    expect(usedAdminPages({ ...fresh, retention: { transcripts: 30 } })).toEqual(["data"]);
    expect(usedAdminPages({ ...fresh, redaction: { cardNumbers: true, patterns: [] } })).toEqual(["data"]);
    expect(usedAdminPages({ ...fresh, storeModelCallBodies: true })).toEqual(["data"]);
  });

  it("counts a saved reviewer prompt or an eval set before any eval has run", () => {
    expect(usedAdminPages({ ...fresh, reviewerVersions: true })).toEqual(["reviewers"]);
    expect(usedAdminPages({ ...fresh, evalSets: true })).toEqual(["reviewers"]);
  });

  it("counts an audit stream, and the link still needs the permission", () => {
    const used = usedAdminPages({ ...fresh, auditStreams: true });
    expect(used).toEqual(["audit"]);
    expect(labels(nav({ used }).main)).toContain("Audit log");
    const hidden = nav({ used, canViewAuditLog: false });
    expect(labels([...hidden.main, ...hidden.advanced])).not.toContain("Audit log");
  });

  it("counts agent branch names as a policy, though it is saved outside `policy`", () => {
    expect(usedAdminPages({ ...fresh, branchPattern: "agents/{id}" })).toEqual(["policies"]);
    expect(usedAdminPages({ ...fresh, branchPattern: "" })).toEqual([]);
  });

  it("ignores a policy saved back to empty", () => {
    expect(usedAdminPages({ ...fresh, policy: { allowedModels: null, requiredReviewers: [], unitRunLimits: {} }, redaction: { cardNumbers: false, patterns: [] } })).toEqual([]);
  });
});

describe("ADMIN_PAGES", () => {
  it("covers every admin route, so none is lost from the sidebar and the command palette", () => {
    const dir = fileURLToPath(new URL("../app/(app)/admin", import.meta.url));
    // Organization and System sit under Account in the sidebar; Evals opens from Reviewers.
    const elsewhere = new Set(["organization", "system"]);
    const routes = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !elsewhere.has(d.name)).map((d) => `/admin/${d.name}`);
    for (const route of routes) expect(ADMIN_PAGES.some((p) => onAdminPage(p, route)), route).toBe(true);
  });

  it("is what the sidebar and the command palette render", () => {
    const read = (file: string) => readFileSync(fileURLToPath(new URL(`../components/${file}`, import.meta.url)), "utf8");
    expect(read("Sidebar.tsx")).toContain("adminNav(");
    expect(read("CommandPalette.tsx")).toContain("ADMIN_PAGES");
    // No admin page is linked by hand next to the lists.
    for (const p of ADMIN_PAGES) expect(read("Sidebar.tsx")).not.toContain(`href="${p.href}"`);
  });
});
