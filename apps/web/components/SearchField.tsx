"use client";

import { Search } from "lucide-react";
import Form from "next/form";
import { usePathname, useSearchParams } from "next/navigation";
import { Kbd } from "./Kbd";

/** The top bar's search. Keeps the query on the results page; Escape clears it, then leaves the field. */
export function SearchField({ inputRef }: { inputRef?: React.Ref<HTMLInputElement> }) {
  const params = useSearchParams();
  const path = usePathname();
  const q = path === "/search" ? (params.get("q") ?? "") : "";
  return <SearchForm key={q} q={q} inputRef={inputRef} />;
}

export function SearchForm({ q = "", inputRef }: { q?: string; inputRef?: React.Ref<HTMLInputElement> }) {
  return (
    <Form action="/search" className="search" role="search">
      <Search size={15} strokeWidth={2} aria-hidden />
      <input
        ref={inputRef}
        name="q"
        type="search"
        defaultValue={q}
        placeholder="Search sessions, plans and workspaces"
        aria-label="Search"
        aria-keyshortcuts="/"
        autoComplete="off"
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          const el = e.currentTarget;
          if (el.value) el.value = "";
          else el.blur();
          e.preventDefault();
        }}
      />
      <Kbd keys="/" className="search-kbd" decorative />
    </Form>
  );
}
