import { isHosted } from "@gustwork/db";
import { notFound } from "next/navigation";

/** Hosted has no System page (HALL-54): a 404 here, before the skeleton streams (HALL-143). */
export default function SystemLayout({ children }: { children: React.ReactNode }) {
  if (isHosted()) notFound();
  return children;
}
