import "server-only";
import type { ReadinessReport } from "@gustwork/core";
import { readinessReports } from "@gustwork/db";
import { desc, eq } from "drizzle-orm";
import { db } from "./db";

export interface StoredReadiness {
  report: ReadinessReport;
  createdAt: Date;
}

/** The newest readiness report for a workspace, or null before the worker has computed one. */
export async function latestReadiness(workspaceId: string): Promise<StoredReadiness | null> {
  const [row] = await db.select().from(readinessReports).where(eq(readinessReports.workspaceId, workspaceId)).orderBy(desc(readinessReports.createdAt)).limit(1);
  return row ? { report: row.report as unknown as ReadinessReport, createdAt: row.createdAt } : null;
}
