"use client";

import { codeHostLinks, codeHostTerms, type CodeHostKind, type CodeHostLinks, type CodeHostTerms } from "@gustwork/core/code-host";
import { createContext, useContext, useMemo } from "react";

const Context = createContext<{ kind: CodeHostKind; web: string }>({ kind: "github", web: "" });

/**
 * Tells client components which code host this install uses, so they say "merge request"
 * on GitLab and link to the right place. Server components ask `lib/code-host.ts` instead.
 */
export function HostTermsProvider({ kind, web, children }: { kind: CodeHostKind; web: string; children: React.ReactNode }) {
  const value = useMemo(() => ({ kind, web }), [kind, web]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** The host's words: `useHostTerms().change` is "pull request" or "merge request". */
export function useHostTerms(): CodeHostTerms {
  return codeHostTerms(useContext(Context).kind);
}

/** Web addresses on the install's code host. */
export function useHostLinks(): CodeHostLinks {
  const { kind, web } = useContext(Context);
  return useMemo(() => codeHostLinks(kind, web), [kind, web]);
}
