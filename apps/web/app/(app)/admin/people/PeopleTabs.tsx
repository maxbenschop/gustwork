import { check } from "@gustwork/core";
import Link from "next/link";
import { currentUser } from "@/lib/auth";
import { unitList } from "@/lib/units";

const TABS = [
  { href: "/admin/people", label: "Members", key: "members" },
  { href: "/admin/people/teams", label: "Teams", key: "teams" },
  { href: "/admin/people/units", label: "Business units", key: "units" },
  { href: "/admin/people/service-accounts", label: "Service accounts", key: "service-accounts", needs: "manage_members" },
  { href: "/admin/people/roles", label: "Roles", key: "roles" },
  { href: "/admin/people/sign-in", label: "Sign-in", key: "sign-in" },
] as const;

export async function PeopleTabs({ current }: { current: (typeof TABS)[number]["key"] }) {
  const [actor, units] = await Promise.all([currentUser(), unitList()]);
  // Business units mean nothing to a small team: the tab appears with the first unit (Teams offers
  // "Add a business unit"), and when someone opens the page by its URL (gustwork#198).
  const tabs = TABS.filter((t) => (!("needs" in t) || check(actor, t.needs).allowed) && (t.key !== "units" || units.length > 0 || current === "units"));
  return (
    <nav className="tabs" aria-label="People">
      {tabs.map((t) => (
        <Link key={t.key} href={t.href} className="tab" aria-current={t.key === current ? "page" : undefined}>
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
