import { DEFAULT_SANDBOX_CPUS, tooManySandboxCpus } from "@gustwork/core";
import { run } from "./exec";

/** The CPUs a sandbox asks for when nobody set a number: the default, or all the Docker host has when that is less. */
export async function defaultCpus(bin = "docker"): Promise<number> {
  const info = await run(bin, ["info", "--format", "{{.NCPU}}"]);
  // Docker may not say (a socket proxy that refuses `info`). If the default is too much then, `refusedCpus` explains it.
  const host = info.exitCode === 0 ? Number(info.stdout) : 0;
  return host > 0 ? Math.min(DEFAULT_SANDBOX_CPUS, host) : DEFAULT_SANDBOX_CPUS;
}

/**
 * What to say when Docker refused a sandbox because it asks for more CPUs than the host has, or
 * null for any other failure. Docker's own text ("range of CPUs is from 0.01 to 2.00, as there are
 * only 2 CPUs available") doesn't name the setting.
 */
export function refusedCpus(stderr: string, asked: number | undefined): string | null {
  const host = Number(/there are only (\d+) CPUs available/.exec(stderr)?.[1]);
  if (!asked || !(asked > host)) return null;
  const { problem, fix } = tooManySandboxCpus(asked, host);
  return `${problem} ${fix}`;
}
