import { Lock } from "lucide-react";

/** Shown instead of a page the current person's role doesn't allow. */
export function NoAccess({ reason }: { reason: string }) {
  return (
    <div className="page">
      <div className="empty" role="status">
        <Lock size={20} />
        <strong>You don't have access to this page</strong>
        <p>{reason}</p>
      </div>
    </div>
  );
}
