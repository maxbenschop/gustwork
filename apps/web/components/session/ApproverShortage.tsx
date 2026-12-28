import Link from "next/link";

/** Nobody can approve the plan version (`approverShortage` in @gustwork/core), and where to fix it. */
export interface Shortage {
  reason: string;
  /** Null when the person reading can't fix it: they are told to ask an admin. */
  fix: { href: string; label: string } | null;
}

export function ApproverShortage({ shortage }: { shortage: Shortage }) {
  return (
    <>
      {shortage.reason}{" "}
      {shortage.fix ? (
        <Link href={shortage.fix.href} className="link">
          {shortage.fix.label}
        </Link>
      ) : (
        "Ask an admin to fix this."
      )}
    </>
  );
}
