import Link from "next/link";

const TABS = [
  { href: "/admin/reviewers", label: "Reviewers", key: "reviewers" },
  { href: "/admin/evals", label: "Eval sets", key: "sets" },
] as const;

export function ReviewerTabs({ current }: { current: (typeof TABS)[number]["key"] }) {
  return (
    <nav className="tabs" aria-label="Reviewers">
      {TABS.map((t) => (
        <Link key={t.key} href={t.href} className="tab" aria-current={t.key === current ? "page" : undefined}>
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
