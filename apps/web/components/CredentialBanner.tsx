import { can, CREDENTIAL_ALERT_DAYS, currentExpiryAlert, daysLeft, expiryMessage } from "@gustwork/core";
import { CircleAlert, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { currentUser } from "@/lib/auth";
import { codeHostCredentialExpiry } from "@/lib/code-host";
import { DismissibleBanner } from "./DismissibleBanner";

/**
 * Tells owners, on every page, when the code host's access token or secret expires within 30 days
 * (gustwork#209). Each browser can dismiss it until the next alert level (14, then 3 days); once
 * it has run out it stays.
 */
export async function CredentialBanner() {
  const me = await currentUser();
  if (!can(me, "manage_github")) return null;
  const expiry = await codeHostCredentialExpiry().catch(() => null);
  if (!expiry) return null;
  const days = daysLeft(expiry.expiresOn);
  if (days > CREDENTIAL_ALERT_DAYS[0]) return null;
  const body = (
    <>
      {days < 0 ? <CircleAlert size={18} aria-hidden /> : <TriangleAlert size={18} aria-hidden />}
      <div>
        <strong>{days < 0 ? `${expiry.name} credential expired` : `${expiry.name} credential expiring`}</strong>
        {expiryMessage(expiry)}{" "}
        {expiry.source === "database" && (
          <Link href="/admin/setup#github" className="link">
            Reconnect {expiry.name}
          </Link>
        )}
      </div>
    </>
  );
  if (days < 0)
    return (
      <div className="banner" data-tone="bad" role="alert">
        {body}
      </div>
    );
  return (
    <DismissibleBanner storageKey={`gustwork.dismissed.credential-expiry.${expiry.host}.${expiry.expiresOn}.${currentExpiryAlert(days)}`} tone="warn">
      {body}
    </DismissibleBanner>
  );
}
