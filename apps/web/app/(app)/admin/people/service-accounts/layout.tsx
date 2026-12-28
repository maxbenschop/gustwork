import { notFound } from "next/navigation";
import { denial } from "@/lib/auth";

/** Service accounts are for organization admins (Manage members); for anyone else they don't exist: a 404, before the skeleton streams (HALL-143). */
export default async function ServiceAccountsLayout({ children }: { children: React.ReactNode }) {
  if (await denial("manage_members")) notFound();
  return children;
}
