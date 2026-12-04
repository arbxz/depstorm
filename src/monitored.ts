import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Folders the user added to `depstorm ui` by hand, on top of the configured
 * roots. Kept apart from the results cache: this is a choice the user made,
 * not something to throw away with stale audits.
 */

export function defaultMonitoredPath(): string {
  const base =
    process.env.XDG_CONFIG_HOME ||
    (process.platform === "win32" && process.env.APPDATA
      ? process.env.APPDATA
      : path.join(os.homedir(), ".config"));
  return path.join(base, "depstorm", "monitored.json");
}

/**
 * Turn what the user typed into an absolute folder path. `~` is the home
 * folder; a relative path is refused, since the server's working directory
 * means nothing to the person typing.
 */
export function expandFolder(input: string, home = os.homedir()): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Enter a folder path.");
  if (trimmed.includes("\0")) throw new Error("That path is not valid.");
  let expanded = trimmed;
  if (trimmed === "~") expanded = home;
  else if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    expanded = path.join(home, trimmed.slice(2));
  }
  if (!path.isAbsolute(expanded)) {
    throw new Error("Use a full path, such as ~/projects/my-app or /Users/me/my-app.");
  }
  return path.resolve(expanded);
}

export async function readMonitored(file: string | null): Promise<string[]> {
  if (!file) return [];
  try {
    const raw: unknown = JSON.parse(await fs.readFile(file, "utf-8"));
    const list = (raw as { folders?: unknown })?.folders;
    return Array.isArray(list)
      ? [...new Set(list.filter((f): f is string => typeof f === "string" && path.isAbsolute(f)))]
      : [];
  } catch {
    return [];
  }
}

export async function writeMonitored(file: string | null, folders: string[]): Promise<void> {
  if (!file) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ folders }, null, 2) + "\n", { mode: 0o600 });
}
