/** Remembers, on this computer, which destinations the person already agreed to send code to. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

function file(env: NodeJS.ProcessEnv): string {
  const base = process.platform === "win32" ? env.APPDATA : env.XDG_CONFIG_HOME;
  return join(base || join(homedir(), ".config"), "prunae", "destinations.json");
}

async function destinations(env: NodeJS.ProcessEnv): Promise<string[]> {
  try {
    const value: unknown = JSON.parse(await readFile(file(env), "utf8"));
    return Array.isArray(value) ? value.filter(item => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export async function hasAgreed(env: NodeJS.ProcessEnv, destination: string): Promise<boolean> {
  return (await destinations(env)).includes(destination);
}

/** A failure only means being asked again. */
export async function rememberAgreement(env: NodeJS.ProcessEnv, destination: string): Promise<void> {
  try {
    const known = await destinations(env);
    await mkdir(dirname(file(env)), { recursive: true });
    await writeFile(file(env), JSON.stringify([...new Set([...known, destination])]), { mode: 0o600 });
  } catch {
    // Asked again next time.
  }
}
