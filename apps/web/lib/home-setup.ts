import type { AnyPermission, SetupChecklist, SetupStepId } from "@gustwork/core";

/**
 * The "Set up Gustwork" card on Home (gustwork#342). Everyone sees only the steps they have the
 * permission for, and no card once nothing is left for them. People who manage members get the
 * organization's checklist (Admin → Setup); everyone else gets the short list below.
 */

export interface HomeSetupStep {
  id: "model" | "workspace" | "session" | "hand_off";
  label: string;
  done: boolean;
  /** Where the step is done. Null when it isn't a page: "workspace" opens a dialog, and "session" needs a workspace first. */
  href: string | null;
}

export interface HomeSetupFacts {
  models: number;
  workspaces: number;
  sessions: number;
  handedOff: number;
  /** The new session page of a workspace they can see, if there is one. */
  newSession: string | null;
}

/** The short list, or [] when there is nothing left for this person to do. */
export function homeSetupSteps(facts: HomeSetupFacts, may: { manageModels: boolean; manageWorkspaces: boolean; writePlans: boolean; handOff: boolean }): HomeSetupStep[] {
  const steps: (HomeSetupStep & { allowed: boolean })[] = [
    { id: "model", label: "Add a model provider", done: facts.models > 0, href: "/admin/models", allowed: may.manageModels },
    { id: "workspace", label: "Connect a repository", done: facts.workspaces > 0, href: null, allowed: may.manageWorkspaces },
    { id: "session", label: "Start a session and write a plan", done: facts.sessions > 0, href: facts.newSession, allowed: may.writePlans },
    { id: "hand_off", label: "Hand a plan off to an agent", done: facts.handedOff > 0, href: "/runs", allowed: may.handOff },
  ];
  const mine = steps.filter((s) => s.allowed).map(({ allowed: _, ...s }) => s);
  return mine.some((s) => !s.done) ? mine : [];
}

/**
 * The organization's checklist with only the steps this person may work on, counted over those: an
 * admin doesn't get the owner's steps. Null when none of theirs that count is left.
 */
export function ownSetup(checklist: SetupChecklist, permissions: Record<SetupStepId, AnyPermission>, may: (p: AnyPermission) => boolean): Pick<SetupChecklist, "steps" | "next" | "done" | "total"> | null {
  const steps = checklist.steps.filter((s) => may(permissions[s.id]));
  const counted = steps.filter((s) => !s.optional);
  if (counted.every((s) => s.state === "done" || s.state === "skipped")) return null;
  return {
    steps,
    next: steps.find((s) => s.state === "todo") ?? steps.find((s) => s.state === "waiting") ?? null,
    done: counted.filter((s) => s.state === "done").length,
    total: counted.length,
  };
}
