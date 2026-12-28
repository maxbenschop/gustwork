import { notFound } from "next/navigation";
import { ownership } from "@/lib/units";

/** A unit that doesn't exist, or that the person doesn't belong to, is a 404 before the skeleton streams (HALL-143). */
export default async function UnitLayout({ children, params }: { children: React.ReactNode; params: Promise<{ unitId: string }> }) {
  const [{ unitId }, own] = await Promise.all([params, ownership("manage_members")]);
  if (!own.units.some((u) => u.id === unitId)) notFound();
  return children;
}
