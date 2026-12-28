"use server";

import { deviceCodes } from "@gustwork/db";
import { and, eq, gt } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { audit } from "@/lib/audit";
import { authorize } from "@/lib/auth";
import { db } from "@/lib/db";
import { normalizeUserCode } from "@/lib/device";
import { accessLabel, scopesFor, tokenDays } from "@/lib/token-scopes";
import { type ActionResult, attempt } from "@/lib/result";

/*
 * Approving a login gives the CLI a token that acts as you, limited to the access you choose and
 * expiring after the days you choose. Anyone who can see workspaces may use the CLI; what it can
 * then do is still checked against your role on every request.
 */

async function decide(userCode: string, status: "approved" | "denied", choice: { scopes: string[]; tokenDays: number } | null = null) {
  const actor = await authorize("view_workspaces");
  const code = normalizeUserCode(userCode);
  if (!code) throw new Error("That code isn't valid. Codes look like BCDF-GHJK.");
  const updated = await db
    .update(deviceCodes)
    .set({ status, userId: actor.id, ...(choice ?? {}) })
    .where(and(eq(deviceCodes.userCode, code), eq(deviceCodes.status, "pending"), gt(deviceCodes.expiresAt, new Date())))
    .returning({ id: deviceCodes.id, clientName: deviceCodes.clientName });
  if (!updated.length) throw new Error("That code expired or was already used. Run gustwork login again.");
  // Approving hands out a token that acts as this person: record it. A refusal changes nothing.
  if (status === "approved" && choice)
    await audit(actor, { action: "cli.signed_in", target: { type: "device_code", id: updated[0]!.id, name: updated[0]!.clientName }, data: { access: accessLabel(choice.scopes), days: choice.tokenDays } });
  revalidatePath("/cli/authorize");
}

/** The form holds `access` (lib/token-scopes.ts, ACCESS_LEVELS) and `days`. */
export async function approveDevice(userCode: string, fd: FormData) {
  return attempt(async () => {
    await decide(userCode, "approved", { scopes: scopesFor(String(fd.get("access") ?? "")), tokenDays: tokenDays(String(fd.get("days") ?? "")) });
  });
}

export async function denyDevice(userCode: string) {
  return attempt(async () => {
    await decide(userCode, "denied");
  });
}
