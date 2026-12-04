// What foreman last heard from pinboard, for when it can't hear anything: the
// license list the dispatcher fetches every poll, kept in a small file under
// HOME. The pinboard repair run (pinboard-repair.ts) picks its seat from it.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { SpawnLicense } from "./spawn-env.js";

export function lastKnownConfigPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return env.FOREMAN_LAST_KNOWN_CONFIG || join(home, ".foreman", "last-known-config.json");
}

export interface KnownLicense extends SpawnLicense {
  enabled: boolean;
}

export interface LastKnownConfig {
  licenses: KnownLicense[];
}

// Called with every license list the dispatcher fetches. Only the fields a
// spawn needs, never a token value (tokenEnvVar is a variable name). Written
// only when it changed, so a 60s poll does not rewrite the file each time.
export function saveLastKnownLicenses(
  licenses: readonly KnownLicense[],
  path: string = lastKnownConfigPath(),
  log: (message: string) => void = console.error,
): void {
  const config: LastKnownConfig = {
    licenses: licenses.map((l) => ({ id: l.id, name: l.name, tokenEnvVar: l.tokenEnvVar ?? null, enabled: l.enabled })),
  };
  const text = JSON.stringify(config, null, 2);
  try {
    if (existsSync(path) && readFileSync(path, "utf8") === text) return;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, text);
    renameSync(`${path}.tmp`, path);
  } catch (err) {
    log(`could not save the last known license list to ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function repairLicense(path: string): KnownLicense | null {
  try {
    const config = JSON.parse(readFileSync(path, "utf8")) as Partial<LastKnownConfig>;
    return (config.licenses ?? []).find((l) => l.enabled) ?? null;
  } catch {
    return null;
  }
}
