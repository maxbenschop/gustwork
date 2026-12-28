import { notFound } from "next/navigation";
import { currentUser, denial } from "@/lib/auth";
import { providerOf } from "@/lib/identity";

/** A missing identity provider is a 404 before the skeleton streams (HALL-143); the page shows "no access" itself. */
export default async function ProviderLayout({ children, params }: { children: React.ReactNode; params: Promise<{ providerId: string }> }) {
  if (await denial("manage_members")) return children;
  const [{ providerId }, me] = await Promise.all([params, currentUser()]);
  if (!(await providerOf(me.organizationId, providerId))) notFound();
  return children;
}
