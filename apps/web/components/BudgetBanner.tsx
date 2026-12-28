import { CircleAlert, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { currentUser } from "@/lib/auth";
import { budgetBanner } from "@/lib/policy";

/**
 * Shown on every page once a budget that covers you passes an alert level.
 * A status, not an alert: the block becomes an alert only when you try the blocked action.
 */
export async function BudgetBanner() {
  const banner = await budgetBanner(await currentUser());
  if (!banner) return null;
  const Icon = banner.blocked ? CircleAlert : TriangleAlert;
  return (
    <div className="banner" data-tone={banner.blocked ? "bad" : "warn"} role="status">
      <Icon size={18} />
      <div>
        <strong>{banner.blocked ? "Budget reached" : "Budget alert"}</strong>
        {banner.text}{" "}
        <Link href="/admin/usage" className="link">
          View usage
        </Link>
      </div>
    </div>
  );
}
