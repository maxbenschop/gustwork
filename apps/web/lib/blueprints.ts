import { loadBlueprints, type Blueprint } from "@gustwork/core";
import { blueprintsDir } from "./repo-dirs";

/** The blueprints the worker runs, read from the same directory. */
export async function allBlueprints(): Promise<Blueprint[]> {
  return [...(await loadBlueprints(blueprintsDir())).values()];
}
