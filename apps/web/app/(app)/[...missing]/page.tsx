import { notFound } from "next/navigation";

/** Any address that isn't a page: show "not found" inside the app, with the sidebar, instead of a bare 404. */
export default function Missing() {
  notFound();
}
