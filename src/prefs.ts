import fs from "node:fs/promises";
import path from "node:path";
import { defaultMonitoredPath } from "./monitored.js";
import { writeFileAtomic } from "./write-file.js";

/**
 * The dashboard's own settings. Kept on disk rather than in the page's
 * localStorage: the desktop app picks a free port each launch, and storage
 * is per origin, so anything kept there would be lost on the next start.
 */

export const THEMES = ["system", "light", "dark"] as const;
export type Theme = (typeof THEMES)[number];

export interface Prefs {
  theme: Theme;
}

export const DEFAULT_PREFS: Prefs = { theme: "system" };

/** Beside monitored.json, in depstorm's config folder */
export function defaultPrefsPath(): string {
  return path.join(path.dirname(defaultMonitoredPath()), "prefs.json");
}

export function isTheme(value: unknown): value is Theme {
  return typeof value === "string" && (THEMES as readonly string[]).includes(value);
}

export async function readPrefs(file: string | null): Promise<Prefs> {
  if (!file) return { ...DEFAULT_PREFS };
  try {
    const raw = JSON.parse(await fs.readFile(file, "utf-8")) as { theme?: unknown } | null;
    return { theme: isTheme(raw?.theme) ? raw.theme : DEFAULT_PREFS.theme };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export async function writePrefs(file: string | null, prefs: Prefs): Promise<void> {
  if (!file) return;
  await writeFileAtomic(file, JSON.stringify(prefs, null, 2) + "\n");
}
