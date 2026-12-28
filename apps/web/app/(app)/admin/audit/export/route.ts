import { auditActionLabel, csvHeader, csvLine, jsonLine, ForbiddenError } from "@gustwork/core";
import type { NextRequest } from "next/server";
import { audit } from "@/lib/audit";
import { filtersToParams, parseAuditFilters } from "@/lib/audit-filters";
import { auditScopeFor, countAuditEvents, streamAuditEvents } from "@/lib/audit-query";
import { authorize, currentUser } from "@/lib/auth";

/**
 * GET /admin/audit/export?format=csv|jsonl&<filters>: every event matching the
 * audit log's filters, streamed in batches. The export is itself audited, and
 * excludes its own event (and anything newer) so the file is a consistent snapshot. A business
 * unit's admin without View audit log exports their units' events only, like the page shows.
 */
export async function GET(req: NextRequest) {
  const actor = await currentUser();
  const scope = await auditScopeFor(actor);
  if (!scope) {
    try {
      // Refuses, and records the refused attempt.
      await authorize("view_audit_log");
    } catch (e) {
      if (e instanceof ForbiddenError) return new Response(e.message, { status: 403 });
      throw e;
    }
    return new Response("No access.", { status: 403 });
  }
  const params = Object.fromEntries(req.nextUrl.searchParams.entries());
  const filters = { ...parseAuditFilters(params), page: 1 };
  const format = params.format === "jsonl" ? "jsonl" : "csv";
  const until = new Date();
  const count = await countAuditEvents(actor.organizationId, filters, until, scope);
  await audit(actor, {
    action: "audit.exported",
    data: { count, format, filters: Object.fromEntries(filtersToParams(filters)), action: filters.action ? auditActionLabel(filters.action) : undefined, ...(scope.kind === "units" ? { scope: "units", unitIds: scope.unitIds } : {}) },
  });

  const encoder = new TextEncoder();
  const rows = streamAuditEvents(actor.organizationId, filters, until, scope);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (format === "csv") controller.enqueue(encoder.encode(csvHeader()));
    },
    async pull(controller) {
      // Send up to 500 rows per chunk.
      let chunk = "";
      for (let i = 0; i < 500; i++) {
        const next = await rows.next();
        if (next.done) {
          if (chunk) controller.enqueue(encoder.encode(chunk));
          controller.close();
          return;
        }
        chunk += format === "csv" ? csvLine(next.value) : jsonLine(next.value);
      }
      controller.enqueue(encoder.encode(chunk));
    },
    async cancel() {
      await rows.return(undefined);
    },
  });

  const stamp = until.toISOString().slice(0, 10);
  return new Response(body, {
    headers: {
      "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
      "content-disposition": `attachment; filename="gustwork-audit-${stamp}.${format === "csv" ? "csv" : "jsonl"}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
