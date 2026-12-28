import { samlSp, spMetadata } from "@gustwork/auth";
import { type NextRequest } from "next/server";
import { requestOrganization } from "@/lib/auth";
import { loadProvider } from "@/lib/identity-providers";
import { baseUrl } from "@/lib/sign-in";

/** Gustwork's SAML service provider metadata for one connection: its entity ID (this URL) and ACS URL. */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ providerId: string }> }) {
  const { providerId } = await params;
  const org = await requestOrganization();
  const provider = await loadProvider(providerId);
  if (!provider || provider.kind !== "saml" || provider.organizationId !== org?.id) return new Response("Not found", { status: 404 });
  return new Response(spMetadata(samlSp(await baseUrl(org), provider.id)), { headers: { "content-type": "application/samlmetadata+xml; charset=utf-8", "cache-control": "no-store" } });
}
