import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface Config {
  url?: string;
  token?: string;
  user?: { name?: string; email?: string };
}

export const configPath = (env: NodeJS.ProcessEnv = process.env) => join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "gustwork", "config.json");

export async function readConfig(env: NodeJS.ProcessEnv = process.env): Promise<Config> {
  let file: Config = {};
  try {
    file = JSON.parse(await readFile(configPath(env), "utf8")) as Config;
  } catch {
    // No config yet.
  }
  // GUSTWORK_URL and GUSTWORK_TOKEN win, for scripts and CI.
  return { ...file, url: env.GUSTWORK_URL || file.url, token: env.GUSTWORK_TOKEN || file.token };
}

/** Only the owner can read the file: it holds a token that acts as you. */
export async function writeConfig(config: Config, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const path = configPath(env);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

export async function clearToken(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const current = await readConfig({ ...env, GUSTWORK_TOKEN: "" });
  if (!current.url) return rm(configPath(env), { force: true });
  await writeConfig({ url: current.url }, env);
}
