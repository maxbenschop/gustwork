"use client";

import { usePathname } from "next/navigation";
import { useHostTerms } from "./HostTerms";
import { Bone, LoadingStatus, SkeletonBar, SkeletonList, SkeletonSummary, SkeletonTable, SkeletonTabs, SkeletonTitle, type SkeletonColumn } from "./Skeleton";

/**
 * The skeleton for pages without a hand-made one (their loading.tsx re-exports this): it reads the URL so the bar shows
 * the page's real title and the body has the page's shape (a list's real column headers, a detail
 * page's title and summary, a settings page's sections). Keep entries in step with the pages.
 */

type Spec =
  | { kind: "list"; title: string; description?: boolean; tabs?: string[]; tab?: number; actions?: number; columns: SkeletonColumn[]; rows?: number }
  | { kind: "detail"; parent: string; title?: string; facts?: string[]; tabs?: string[] }
  | { kind: "read"; title: string; parent?: string; sections?: number; steps?: number; description?: boolean; actions?: number }
  | { kind: "form"; parent: string; title: string; fields?: number };

const PEOPLE_TABS = ["Members", "Teams", "Business units", "Service accounts", "Roles"];
const REVIEWER_TABS = ["Reviewers", "Eval sets"];

const ROUTES: [RegExp, Spec][] = [
  [/^\/search/, { kind: "read", title: "Search", sections: 0 }],
  [/^\/account\/notifications/, { kind: "read", parent: "Inbox", title: "Notification settings", sections: 1 }],
  [/^\/account/, { kind: "list", title: "Your account", columns: [{ label: "Device", w: 160, role: "grow" }, { label: "IP address", w: 96 }, { label: "Signed in", w: 72 }, { label: "Last active", w: 56, role: "when" }], rows: 3 }],
  [/^\/admin\/setup/, { kind: "read", parent: "Admin", title: "Set up Gustwork", sections: 0, steps: 7, description: true, actions: 1 }],
  [/^\/admin\/models/, { kind: "list", title: "Models", description: true, actions: 1, columns: [{ label: "Provider", w: 80 }, { label: "API", w: 72 }, { label: "Base URL", w: 140 }, { label: "Models", w: 180, role: "grow" }, { label: "Fallbacks", w: 60 }, { label: "This month", w: 40, role: "num" }, { label: "Access", w: 64 }, { label: "Status", w: 72, pill: true }], rows: 3 }],
  [/^\/admin\/tools/, { kind: "list", title: "Tools", description: true, actions: 1, columns: [{ label: "Name", w: 110 }, { label: "URL", w: 200 }, { label: "Used for", w: 160, role: "grow" }, { label: "Access", w: 64 }, { label: "Blueprints", w: 80 }], rows: 3 }],
  [/^\/admin\/code-search/, { kind: "read", title: "Code search", description: true, actions: 1, sections: 2 }],
  [/^\/admin\/environments/, { kind: "list", title: "Environments", actions: 1, columns: [{ label: "Name", w: 90 }, { label: "Image", w: 150 }, { label: "Description", w: 220, role: "grow" }, { label: "Allowed hosts", w: 100 }, { label: "Config files", w: 90 }, { label: "Access", w: 64 }, { label: "Warm pool", w: 90 }, { label: "Sandbox cost", w: 72 }], rows: 2 }],
  [/^\/admin\/integrations/, { kind: "read", title: "Integrations", description: true, sections: 3 }],
  [/^\/admin\/blueprints/, { kind: "read", title: "Blueprints", description: true, sections: 4 }],
  [/^\/admin\/reviewers\/[^/]+/, { kind: "detail", parent: "Reviewers", facts: ["Trust", "Live version", "Versions", "Evals"], tabs: ["Overview", "Versions", "Evals"] }],
  [/^\/admin\/reviewers/, { kind: "list", title: "Reviewers", description: true, tabs: REVIEWER_TABS, columns: [{ label: "Reviewer", w: 180, role: "grow" }, { label: "Trust", w: 72, pill: true }, { label: "Live version", w: 56 }, { label: "Versions", w: 32 }, { label: "Evals", w: 48 }], rows: 5 }],
  [/^\/admin\/evals\/.+/, { kind: "detail", parent: "Eval sets", facts: ["Cases", "Last run", "Score"] }],
  [/^\/admin\/evals/, { kind: "list", title: "Reviewers", description: true, tabs: REVIEWER_TABS, tab: 1, actions: 1, columns: [{ label: "Eval set", w: 180, role: "grow" }, { label: "Cases", w: 40 }, { label: "Last run", w: 72 }, { label: "Score", w: 48, role: "num" }], rows: 4 }],
  [/^\/admin\/insights/, { kind: "read", title: "Insights", description: true, sections: 4 }],
  [/^\/admin\/usage/, { kind: "list", title: "Usage", description: true, actions: 2, columns: [{ label: "Workspace", w: 140, role: "grow" }, { label: "Runs", w: 28, role: "num" }, { label: "PRs", w: 28, role: "num" }, { label: "Tokens", w: 56, role: "num" }, { label: "Model spend", w: 48, role: "num" }, { label: "Sandbox", w: 48, role: "num" }, { label: "Total", w: 48, role: "num" }], rows: 4 }],
  [/^\/admin\/policies/, { kind: "read", title: "Policies", description: true, sections: 4 }],
  [/^\/admin\/audit\/[^/]+/, { kind: "detail", parent: "Audit log", facts: ["Actor", "Target", "Source", "Time"] }],
  [/^\/admin\/audit/, { kind: "list", title: "Audit log", description: true, columns: [{ label: "Event", w: 260, role: "grow" }, { label: "Actor", w: 110 }, { label: "Target", w: 140 }, { label: "Source", w: 56 }, { label: "Time", w: 88, role: "num", fixed: true }], rows: 10 }],
  [/^\/admin\/people\/members\/[^/]+/, { kind: "detail", parent: "People", facts: ["Email", "Role", "Teams", "Last active"] }],
  [/^\/admin\/people\/teams\/[^/]+/, { kind: "detail", parent: "Teams", facts: ["Members", "Workspaces"] }],
  [/^\/admin\/people\/units\/[^/]+/, { kind: "detail", parent: "Business units", facts: ["Cost centre", "Owns"], tabs: ["Teams", "Admins", "Sharing"] }],
  [/^\/admin\/people\/service-accounts\/[^/]+/, { kind: "detail", parent: "Service accounts", facts: ["Access", "Tokens"] }],
  [/^\/admin\/people\/roles\/new/, { kind: "form", parent: "Roles", title: "New role", fields: 3 }],
  [/^\/admin\/people\/roles\/compare/, { kind: "read", parent: "Roles", title: "Compare roles", sections: 1 }],
  [/^\/admin\/people\/roles\/[^/]+/, { kind: "detail", parent: "Roles", facts: ["Members", "Based on"] }],
  [/^\/admin\/people\/teams/, { kind: "list", title: "People", description: true, tabs: PEOPLE_TABS, tab: 1, actions: 1, columns: [{ label: "Team", w: 140, role: "grow" }, { label: "Members", w: 32 }, { label: "Workspaces", w: 120 }], rows: 3 }],
  [/^\/admin\/people\/units/, { kind: "list", title: "People", description: true, tabs: PEOPLE_TABS, tab: 2, actions: 1, columns: [{ label: "Name", w: 140 }, { label: "Cost centre", w: 72 }, { label: "Admins", w: 120 }, { label: "Teams", w: 160, role: "grow" }], rows: 3 }],
  [/^\/admin\/people\/service-accounts/, { kind: "list", title: "People", description: true, tabs: PEOPLE_TABS, tab: 3, actions: 1, columns: [{ label: "Name", w: 140 }, { label: "Owner team", w: 100 }, { label: "Access", w: 200, role: "grow" }, { label: "Tokens", w: 32, role: "num" }, { label: "Last used", w: 56, role: "when" }, { label: "Status", w: 56 }], rows: 3 }],
  [/^\/admin\/people\/roles/, { kind: "list", title: "People", description: true, tabs: PEOPLE_TABS, tab: 4, actions: 1, columns: [{ label: "Role", w: 120 }, { label: "Description", w: 320, role: "grow" }, { label: "Members", w: 32, role: "num" }], rows: 4 }],
  [/^\/admin\/people/, { kind: "list", title: "People", tabs: PEOPLE_TABS, actions: 1, columns: [{ label: "Name", w: 120 }, { label: "Email", w: 180, role: "grow" }, { label: "Role", w: 64 }, { label: "Teams", w: 80 }, { label: "Sign-in method", w: 88 }, { label: "Last active", w: 56, role: "when" }], rows: 6 }],
  [/^\/admin\/security/, { kind: "read", title: "Security", description: true, actions: 1, sections: 4 }],
];

function specFor(path: string): Spec {
  for (const [re, spec] of ROUTES) if (re.test(path)) return spec;
  return { kind: "list", title: "", columns: [{ label: "", w: 220, role: "grow" }, { label: "", w: 120 }, { label: "", w: 88 }, { label: "", w: 56, role: "when" }] };
}

/** A settings or reading page: one section is a title, a description line and a short list. */
function ReadSection({ i }: { i: number }) {
  return (
    <section className="section" aria-hidden>
      <div className="section-head">
        <Bone w={[140, 180, 120, 160][i % 4]} h={12} />
      </div>
      <Bone w="62%" style={{ marginBottom: 16 }} />
      <SkeletonList rows={2} icon={false} time={false} dense />
    </section>
  );
}

export function RouteSkeleton() {
  const path = usePathname();
  const { abbrs } = useHostTerms();
  const spec = specFor(path);

  if (spec.kind === "list") {
    return (
      <div className="page" aria-busy="true">
        <LoadingStatus>Loading{spec.title ? ` ${spec.title}` : ""}</LoadingStatus>
        <SkeletonBar title={spec.title || undefined} actions={spec.actions} />
        {spec.tabs && <SkeletonTabs labels={spec.tabs} current={spec.tab} />}
        {spec.description && (
          <div className="page-intro" aria-hidden>
            <Bone w={420} style={{ margin: "5px 0" }} />
          </div>
        )}
        <SkeletonTable columns={spec.columns.map((c) => (c.label === "PRs" ? { ...c, label: abbrs } : c))} rows={spec.rows} header={spec.columns.some((c) => c.label)} />
      </div>
    );
  }

  if (spec.kind === "detail") {
    return (
      <div className="page" aria-busy="true">
        <LoadingStatus>Loading</LoadingStatus>
        <SkeletonBar parent={spec.parent} title={spec.title} />
        <SkeletonTitle />
        {spec.facts && <SkeletonSummary items={spec.facts.map((label) => ({ label }))} />}
        {spec.tabs && <SkeletonTabs labels={spec.tabs} />}
        <SkeletonList rows={5} icon={false} />
      </div>
    );
  }

  if (spec.kind === "form") {
    return (
      <div className="page page-form" aria-busy="true">
        <LoadingStatus>Loading {spec.title}</LoadingStatus>
        <SkeletonBar parent={spec.parent} title={spec.title} />
        <div className="page-intro">
          <h1 className="page-title">{spec.title}</h1>
          <Bone w="80%" style={{ marginTop: 12 }} />
        </div>
        <div className="stack" aria-hidden>
          {Array.from({ length: spec.fields ?? 3 }, (_, i) => (
            <div key={i} className="skeleton-lines" style={{ gap: 8 }}>
              <Bone w={88} />
              <Bone h={32} className="skeleton-control" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="page page-read" aria-busy="true">
      <LoadingStatus>Loading {spec.title}</LoadingStatus>
      <SkeletonBar parent={spec.parent} title={spec.title} actions={spec.actions} />
      {spec.parent ? (
        <div className="page-intro">
          <h1 className="page-title">{spec.title}</h1>
          {spec.description && <Bone w={380} style={{ marginTop: 12 }} />}
        </div>
      ) : spec.description ? (
        <div className="page-intro" aria-hidden>
          <Bone w={420} style={{ margin: "5px 0" }} />
        </div>
      ) : null}
      {spec.title === "Search" && <Bone h={36} className="skeleton-control" />}
      {spec.steps && (
        <>
          <div className="row" style={{ gap: 12, margin: "8px 0 20px" }} aria-hidden>
            <Bone w={200} h={6} round />
            <Bone w={150} />
          </div>
          <SkeletonList rows={spec.steps} time={false} />
        </>
      )}
      {Array.from({ length: spec.sections ?? 2 }, (_, i) => (
        <ReadSection key={i} i={i} />
      ))}
    </div>
  );
}
