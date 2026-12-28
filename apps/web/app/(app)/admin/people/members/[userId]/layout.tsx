import { users } from "@gustwork/db";
import { and, eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { isUuid } from "@/lib/access";
import { organization } from "@/lib/auth";
import { db } from "@/lib/db";

/** Someone who isn't in the organization (removed people are) is a 404 before the skeleton streams (HALL-143). */
export default async function MemberLayout({ children, params }: { children: React.ReactNode; params: Promise<{ userId: string }> }) {
  const [{ userId }, org] = await Promise.all([params, organization()]);
  const [person] = isUuid(userId) ? await db.select({ id: users.id }).from(users).where(and(eq(users.id, userId), eq(users.organizationId, org.id))) : [];
  if (!person) notFound();
  return children;
}
