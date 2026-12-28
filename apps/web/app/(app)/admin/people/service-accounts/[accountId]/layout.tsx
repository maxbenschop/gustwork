import { serviceAccounts } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { isUuid } from "@/lib/access";
import { db } from "@/lib/db";

/** A missing service account is a 404 before the skeleton streams (HALL-143). ../layout.tsx has checked who may look. */
export default async function ServiceAccountLayout({ children, params }: { children: React.ReactNode; params: Promise<{ accountId: string }> }) {
  const { accountId } = await params;
  const [account] = isUuid(accountId) ? await db.select({ id: serviceAccounts.id }).from(serviceAccounts).where(eq(serviceAccounts.id, accountId)) : [];
  if (!account) notFound();
  return children;
}
