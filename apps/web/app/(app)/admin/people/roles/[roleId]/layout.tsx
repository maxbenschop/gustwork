import { notFound } from "next/navigation";
import { customRoles, denial } from "@/lib/auth";

/** A role that doesn't exist is a 404 before the skeleton streams (HALL-143); the page shows "no access" itself. */
export default async function RoleLayout({ children, params }: { children: React.ReactNode; params: Promise<{ roleId: string }> }) {
  if (await denial("manage_members")) return children;
  const [{ roleId }, custom] = await Promise.all([params, customRoles()]);
  if (!custom.some((r) => r.id === roleId)) notFound();
  return children;
}
