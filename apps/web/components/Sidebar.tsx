"use client";

import { Bell, Bot, Boxes, Building2, ChartColumn, Check, ChevronRight, ChevronsUpDown, Container, Database, FileSearch, FolderGit2, GitPullRequest, HeartPulse, House, Inbox, Keyboard, ListChecks, PlaySquare, Plug, Scale, ScanSearch, ScrollText, Search, ShieldCheck, SlidersHorizontal, SquarePen, TrendingUp, UserRound, Users, Wrench, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { actAs } from "@/app/(app)/admin/people/actions";
import { signOut } from "@/app/(auth)/actions";
import { type AdminPage, type AdminPageKey, adminNav, advancedHolds, onAdminPage } from "@/lib/admin-nav";
import { ariaKeyShortcuts, openShortcuts } from "@/lib/shortcuts";
import { ActionForm } from "./forms";
import { Kbd } from "./Kbd";
import { Lockup, LogoMark } from "./Logo";

export interface SidebarAccount {
  orgName: string;
  userId: string;
  userName: string;
  roleName: string;
  /** Shows Admin > Audit log; hidden from people without "View audit log". */
  canViewAuditLog: boolean;
  canViewSystem: boolean;
  /** Hosted Gustwork: shows Settings > Organization (support access, export, deletion). */
  hosted: boolean;
  /** Everyone you can switch to; null when switching is off (production). */
  people: { id: string; name: string; roleName: string }[] | null;
}

export interface SidebarWorkspace {
  id: string;
  name: string;
  /** The newest few sessions. */
  sessions: { id: string; title: string }[];
  /** How many sessions the workspace has in all. */
  sessionCount: number;
}

export interface SidebarData {
  workspaces: SidebarWorkspace[];
  account: SidebarAccount;
  /** What decides the Admin group's two lists (lib/admin-nav.ts). */
  admin: { setupDone: boolean; used: AdminPageKey[] };
  /** Inbox items waiting on you. */
  needsYou: number;
  /** Agent pull requests waiting on your review. */
  reviews: number;
  canManageWorkspaces: boolean;
}

const ICON = { size: 15, strokeWidth: 2 } as const;
const EXPANDED_KEY = "gustwork.sidebar.expanded";
const ADMIN_KEY = "gustwork.sidebar.admin";
const ADVANCED_KEY = "gustwork.sidebar.admin.advanced";
const ADMIN_ICONS: Record<AdminPageKey, typeof Bot> = {
  setup: ListChecks,
  models: Bot,
  people: Users,
  usage: ChartColumn,
  environments: Container,
  integrations: Plug,
  security: ShieldCheck,
  tools: Wrench,
  "code-search": FileSearch,
  blueprints: Boxes,
  reviewers: ScanSearch,
  insights: TrendingUp,
  audit: ScrollText,
  policies: Scale,
  data: Database,
};

function readExpanded(): Record<string, boolean> {
  try {
    const v = JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/**
 * Navigation on the app frame: account switcher, search, primary links, a workspace tree, settings.
 * On phones it is a drawer that the top bar's menu button opens (see Shell).
 */
export function Sidebar({ data, id, open, onClose, onSearch }: { data: SidebarData; id: string; open: boolean; onClose: () => void; onSearch: () => void }) {
  const { workspaces, account, needsYou, reviews } = data;
  const path = usePathname();
  const is = (href: string, exact = false) => (exact ? path === href : path === href || path.startsWith(`${href}/`));
  const cur = (href: string, exact = false) => (is(href, exact) ? ("page" as const) : undefined);

  // Which workspaces are expanded: the current one by default, then whatever this browser chose.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  useEffect(() => setExpanded(readExpanded()), []);
  const toggle = (wsId: string, now: boolean) => {
    const next = { ...expanded, [wsId]: !now };
    setExpanded(next);
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify(next));
    } catch {}
  };

  // The Admin group is open unless this browser closed it. Arriving on an admin page opens it, so the
  // current page is in view; the chevron always works, on admin pages too.
  const onAdmin = is("/admin");
  const [adminClosed, setAdminClosed] = useState(false);
  useEffect(() => {
    try {
      setAdminClosed(!onAdmin && localStorage.getItem(ADMIN_KEY) === "closed");
    } catch {}
  }, [onAdmin]);
  const adminOpen = !adminClosed;
  const toggleAdmin = () => {
    setAdminClosed(adminOpen);
    try {
      localStorage.setItem(ADMIN_KEY, adminOpen ? "closed" : "open");
    } catch {}
  };

  // Under Admin, "Advanced" holds the pages a small team doesn't need yet. Closed unless this browser
  // opened it; arriving on one of its pages opens it, as with the Admin group itself. Leaving such a
  // page does not close it again: the list would jump under the pointer. It stays as it is until the
  // person closes it or the app loads afresh.
  const { main, advanced } = adminNav({ ...data.admin, canViewAuditLog: account.canViewAuditLog });
  const onAdvanced = advancedHolds(advanced, path);
  const [advancedOpen, setAdvancedOpen] = useState(onAdvanced);
  useEffect(() => {
    try {
      if (localStorage.getItem(ADVANCED_KEY) === "open") setAdvancedOpen(true);
    } catch {}
  }, []);
  useEffect(() => {
    if (onAdvanced) setAdvancedOpen(true);
  }, [onAdvanced]);
  const toggleAdvanced = () => {
    setAdvancedOpen(!advancedOpen);
    try {
      localStorage.setItem(ADVANCED_KEY, advancedOpen ? "closed" : "open");
    } catch {}
  };
  const adminLink = (p: AdminPage) => {
    const Icon = ADMIN_ICONS[p.key];
    return (
      <Link key={p.key} href={p.href} className="nav-item" aria-current={onAdminPage(p, path) ? "page" : undefined}>
        <Icon {...ICON} /> {p.label}
      </Link>
    );
  };

  return (
    <aside
      className="sidebar"
      id={id}
      aria-label="Sidebar"
      data-open={open || undefined}
      // Following a link closes the drawer on phones, even when it points at the current page.
      onClick={(e) => {
        if (open && (e.target as HTMLElement).closest("a")) onClose();
      }}
    >
      <div className="sidebar-top">
        <AccountMenu account={account} />
        {open && (
          <button type="button" className="btn btn-ghost btn-icon drawer-close" aria-label="Close navigation" onClick={onClose}>
            <X size={16} />
          </button>
        )}
      </div>

      <nav className="nav" aria-label="Primary">
        <button type="button" className="nav-item nav-search" onClick={onSearch} aria-keyshortcuts={ariaKeyShortcuts("mod+k|/")}>
          <Search {...ICON} /> Search
          <Kbd keys="mod+k" decorative />
        </button>
        <Link href="/" className="nav-item" aria-current={cur("/", true)}>
          <House {...ICON} /> Home
        </Link>
        <Link href="/inbox" className="nav-item" aria-current={cur("/inbox")} aria-label={needsYou ? `Inbox, ${needsYou} ${needsYou === 1 ? "needs" : "need"} you` : "Inbox"}>
          <Inbox {...ICON} /> <span className="grow">Inbox</span>
          {needsYou > 0 && (
            <span className="nav-count" aria-hidden="true">
              {needsYou > 99 ? "99+" : needsYou}
            </span>
          )}
        </Link>
        <Link href="/runs" className="nav-item" aria-current={cur("/runs")}>
          <PlaySquare {...ICON} /> Runs
        </Link>
        <Link href="/reviews" className="nav-item" aria-current={cur("/reviews")} aria-label={reviews ? `Reviews, ${reviews} waiting on you` : "Reviews"}>
          <GitPullRequest {...ICON} /> <span className="grow">Reviews</span>
          {reviews > 0 && (
            <span className="nav-count" aria-hidden="true">
              {reviews > 99 ? "99+" : reviews}
            </span>
          )}
        </Link>
      </nav>

      <nav className="nav nav-ws" aria-labelledby="nav-ws-heading">
        <div className="nav-heading" id="nav-ws-heading">
          Workspaces
        </div>
        {workspaces.map((w) => (
          <WorkspaceItem key={w.id} w={w} path={path} open={expanded[w.id] ?? is(`/w/${w.id}`)} onToggle={toggle} />
        ))}
        {workspaces.length === 0 && <p className="nav-note">No workspaces yet.</p>}
      </nav>

      <nav className="nav" aria-labelledby="nav-account-heading">
        <div className="nav-heading" id="nav-account-heading">
          Account
        </div>
        <Link href="/account/notifications" className="nav-item" aria-current={cur("/account/notifications")}>
          <Bell {...ICON} /> Notifications
        </Link>
        <Link href="/account" className="nav-item" aria-current={cur("/account", true)}>
          <UserRound {...ICON} /> Your account
        </Link>
        {account.hosted && (
          <Link href="/admin/organization" className="nav-item" aria-current={cur("/admin/organization")}>
            <Building2 {...ICON} /> Organization
          </Link>
        )}
        {account.canViewSystem && (
          <Link href="/admin/system" className="nav-item" aria-current={cur("/admin/system")}>
            <HeartPulse {...ICON} /> System
          </Link>
        )}
      </nav>

      <nav className="nav" aria-labelledby="nav-admin-heading">
        <button type="button" className="nav-heading nav-heading-btn" id="nav-admin-heading" aria-expanded={adminOpen} aria-controls="nav-admin-list" onClick={toggleAdmin}>
          Admin
          <ChevronRight size={12} className="chev" data-open={adminOpen || undefined} />
        </button>
        <div className="subnav-flat" id="nav-admin-list" hidden={!adminOpen}>
          {main.map(adminLink)}
          {advanced.length > 0 && (
            <>
              <button type="button" className="nav-item nav-advanced" aria-expanded={advancedOpen} aria-controls="nav-advanced-list" onClick={toggleAdvanced}>
                <SlidersHorizontal {...ICON} /> Advanced
                <ChevronRight size={12} className="chev" data-open={advancedOpen || undefined} />
              </button>
              <div className="subnav-flat" id="nav-advanced-list" role="group" aria-label="Advanced" hidden={!advancedOpen}>
                {advanced.map(adminLink)}
              </div>
            </>
          )}
        </div>
      </nav>

      <div className="sidebar-foot">
        <Lockup height={18} title="Gustwork" /> 0.1
        <button type="button" className="btn btn-ghost btn-icon sidebar-help" aria-label="Keyboard shortcuts" aria-keyshortcuts="Shift+?" title="Keyboard shortcuts (?)" onClick={openShortcuts}>
          <Keyboard size={15} />
        </button>
      </div>
    </aside>
  );
}

/** A workspace: the link to the workspace itself, then a disclosure button for its sessions. */
function WorkspaceItem({ w, path, open, onToggle }: { w: SidebarWorkspace; path: string; open: boolean; onToggle: (id: string, now: boolean) => void }) {
  const listId = useId();
  const base = `/w/${w.id}`;
  const inside = path === base || path.startsWith(`${base}/`);
  return (
    <div>
      <div className="nav-row">
        <Link href={base} className={`nav-item${inside ? " active" : ""}`} aria-current={path === base ? "page" : undefined}>
          <FolderGit2 {...ICON} />
          <span className="truncate">{w.name}</span>
        </Link>
        <button type="button" className="nav-disclosure" aria-expanded={open} aria-controls={listId} aria-label={`Sessions in ${w.name}`} onClick={() => onToggle(w.id, open)}>
          <ChevronRight size={14} className="chev" data-open={open || undefined} />
        </button>
      </div>
      <div className="subnav" id={listId} hidden={!open}>
        <Link href={`${base}/new`} className="nav-item" aria-current={path === `${base}/new` ? "page" : undefined}>
          <span className="row" style={{ gap: 6 }}>
            <SquarePen size={13} strokeWidth={2} /> New session
          </span>
        </Link>
        {w.sessions.map((s) => (
          <Link key={s.id} href={`${base}/s/${s.id}`} className="nav-item" aria-current={path.startsWith(`${base}/s/${s.id}`) ? "page" : undefined}>
            <span className="truncate">{s.title}</span>
          </Link>
        ))}
        {w.sessionCount > w.sessions.length && (
          <Link href={base} className="nav-item nav-more">
            View all {w.sessionCount} sessions
          </Link>
        )}
      </div>
    </div>
  );
}

/** Org name with your role underneath; the menu links to your access and, in development, switches person. */
function AccountMenu({ account }: { account: SidebarAccount }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  return (
    <div className="account-wrap" ref={ref}>
      <button type="button" className="account" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="account-tile">
          <LogoMark size={14} />
        </span>
        <span className="grow" style={{ minWidth: 0 }}>
          <span className="account-name truncate" style={{ display: "block" }}>
            {account.orgName}
          </span>
          <span className="account-sub truncate" style={{ display: "block" }}>
            {account.roleName}
          </span>
        </span>
        <ChevronsUpDown size={14} className="muted" />
      </button>
      {open && (
        // Only links close the menu on click. Closing on a form's button would unmount the form mid-click,
        // and the browser cancels a submit from a disconnected form, so those close in onSuccess instead.
        <div className="menu" role="menu" onClick={(e) => (e.target as HTMLElement).closest("a") && setOpen(false)}>
          <div className="menu-label">Signed in as {account.userName}</div>
          <Link href="/account" className="menu-item" role="menuitem">
            Your account
          </Link>
          <Link href="/account/notifications" className="menu-item" role="menuitem">
            Notification settings
          </Link>
          <Link href={`/admin/people/members/${account.userId}`} className="menu-item" role="menuitem">
            Your access
          </Link>
          <ActionForm action={signOut} onSuccess={() => setOpen(false)}>
            <button className="menu-item" role="menuitem">
              Sign out
            </button>
          </ActionForm>
          {account.people && account.people.length > 1 && (
            <>
              <div className="menu-label">View Gustwork as (development only)</div>
              {account.people.map((p) => (
                <ActionForm key={p.id} action={actAs.bind(null, p.id)} onSuccess={() => setOpen(false)}>
                  <button className="menu-item" role="menuitemradio" aria-checked={p.id === account.userId}>
                    <span className="grow truncate">{p.name}</span>
                    <span className="faint">{p.roleName}</span>
                    {p.id === account.userId && <Check size={14} />}
                  </button>
                </ActionForm>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
