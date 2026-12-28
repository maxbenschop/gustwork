import { SearchX } from "lucide-react";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";

export const metadata = { title: "Not found" };

/** A missing or deleted workspace, session, run or page. */
export default function NotFound() {
  return (
    <div className="page">
      <PageHeader title="Not found" />
      <div className="empty empty-page" role="status">
        <SearchX size={20} />
        <strong>That page doesn't exist</strong>
        <p>It may have been deleted, or the link is wrong.</p>
        <div className="row">
          <Link href="/" className="btn btn-md btn-primary">
            Go to Home
          </Link>
          <Link href="/search" className="btn btn-md">
            Search
          </Link>
        </div>
      </div>
    </div>
  );
}
