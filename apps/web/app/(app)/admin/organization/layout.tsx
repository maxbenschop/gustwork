import { isHosted } from "@gustwork/db";
import { notFound } from "next/navigation";

/** Only hosted has an Organization page: a 404 here, before the skeleton streams (HALL-143). */
export default function OrganizationLayout({ children }: { children: React.ReactNode }) {
  if (!isHosted()) notFound();
  return children;
}
