import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMap, parse, parseDocument, type Document } from "yaml";
import type { ProjectInfo } from "./types.js";

/**
 * Where a project keeps its dependency overrides, and how to rewrite them
 * without disturbing anything else in the file.
 *
 * pnpm 10 moved its settings to pnpm-workspace.yaml. `pnpm audit --fix` there
 * writes overrides into that file (creating it when a project has none) unless
 * package.json already holds `pnpm.overrides`, and it rewrites the whole file
 * without its comments or blank lines. Checked with pnpm 10.10 on 2026-12-10;
 * pnpm's current docs place overrides only in pnpm-workspace.yaml.
 */

export const PNPM_WORKSPACE = "pnpm-workspace.yaml";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The manifest's own indentation, so rewriting it does not reformat the file.
 *
 * A whole-file reindent turns a two-line security fix into a diff nobody can
 * review, and in a repository using tabs it fights the formatter on every
 * subsequent commit.
 */
export function detectIndent(raw: string): string | number {
  const m = /\n([ \t]+)"/.exec(raw);
  if (!m) return 2;
  const indent = m[1];
  return indent.startsWith("\t") ? "\t" : indent.length;
}

/** JSON.parse that accepts the byte-order mark some Windows editors write. */
export function parseJson(raw: string): unknown {
  return JSON.parse(raw.replace(/^﻿/, ""));
}

/**
 * Serialise `value` the way `raw` was written: same indentation, line endings,
 * byte-order mark and final newline. A manifest checked out with CRLF endings
 * used to come back as LF, a whole-file diff for a one-line change.
 */
export function formatJson(raw: string, value: unknown): string {
  const bom = raw.startsWith("﻿") ? "﻿" : "";
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const finalNewline = /\n$/.test(raw) ? eol : "";
  const body = JSON.stringify(value, null, detectIndent(raw));
  return bom + (eol === "\n" ? body : body.replace(/\n/g, eol)) + finalNewline;
}

/**
 * Apply to `doc` only the differences between `was` and `now`, entry by entry,
 * so every node that did not change keeps its comments and layout.
 */
function syncInto(doc: Document, at: unknown[], was: unknown, now: unknown): void {
  if (isRecord(was) && isRecord(now)) {
    for (const key of Object.keys(was)) {
      if (!(key in now)) doc.deleteIn([...at, key]);
    }
    for (const key of Object.keys(now)) syncInto(doc, [...at, key], was[key], now[key]);
    return;
  }
  if (!isDeepStrictEqual(was, now)) doc.setIn(at, now);
}

/**
 * Carry what a tool wrote to a YAML file back into the file as it was before,
 * keeping its comments and layout everywhere the content did not change.
 *
 * Returns `after` untouched when either side cannot be read as a mapping: the
 * tool's own output is then the only version known to be valid.
 */
export function keepYamlComments(before: string, after: string): string {
  if (before === after) return after;
  const doc = parseDocument(before);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return after;
  let next: unknown;
  try {
    next = parse(after);
  } catch {
    return after;
  }
  if (!isRecord(next)) return after;
  syncInto(doc, [], doc.toJS(), next);
  return doc.toString();
}

export interface OverrideLocation {
  /** The file the overrides live in, absolute */
  file: string;
  /** The block as the file holds it now; undefined when there is none yet */
  overrides: Json | undefined;
  /** Replace the block, leaving the rest of the file as it was */
  write(next: Json): Promise<void>;
  /** Put the file back exactly as it was read */
  restore(): Promise<void>;
}

async function readOrNull(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf-8");
  } catch {
    return null;
  }
}

/** Where a manifest keeps its override block, in the order readOverrides looks. */
type JsonSlot = { container: Json; key: string };

function findJsonSlot(pkg: Json): JsonSlot | null {
  const candidates: JsonSlot[] = [
    ...(isRecord(pkg.pnpm) ? [{ container: pkg.pnpm, key: "overrides" }] : []),
    { container: pkg, key: "overrides" },
    { container: pkg, key: "resolutions" },
  ];
  return candidates.find((slot) => isRecord(slot.container[slot.key])) ?? null;
}

/** The slot the package manager itself reads, for the managers that have one. */
function createJsonSlot(pkg: Json, project: ProjectInfo): JsonSlot | null {
  if (project.packageManager === "npm") return { container: pkg, key: "overrides" };
  if (project.packageManager !== "pnpm") return null;
  if (pkg.pnpm === undefined) pkg.pnpm = {};
  return isRecord(pkg.pnpm) ? { container: pkg.pnpm, key: "overrides" } : null;
}

function yamlLocation(file: string, raw: string): OverrideLocation | null {
  const doc = parseDocument(raw);
  if (doc.errors.length > 0) return null;
  const all: unknown = doc.toJS();
  if (all !== null && all !== undefined && !isRecord(all)) return null;
  const current = isRecord(all) ? all.overrides : undefined;
  if (current !== undefined && !isRecord(current)) return null;
  return {
    file,
    overrides: current,
    async write(next) {
      const edit = parseDocument(raw);
      if (isRecord(current)) syncInto(edit, ["overrides"], current, next);
      else edit.setIn(["overrides"], next);
      await fs.writeFile(file, edit.toString());
    },
    async restore() {
      await fs.writeFile(file, raw);
    },
  };
}

/**
 * Find a project's override block.
 *
 * pnpm reads pnpm-workspace.yaml unless package.json declares
 * `pnpm.overrides`, which is also where `pnpm audit --fix` writes. With
 * `create`, a project that has no block yet gets one where its package
 * manager will read it. Null when the manifest cannot be read or the block
 * has a shape this cannot edit safely.
 */
export async function locateOverrides(
  project: ProjectInfo,
  options: { create?: boolean } = {},
): Promise<OverrideLocation | null> {
  const manifest = path.join(project.path, "package.json");
  const raw = await readOrNull(manifest);
  if (raw === null) return null;
  let pkg: Json;
  try {
    const parsed = parseJson(raw);
    if (!isRecord(parsed)) return null;
    pkg = parsed;
  } catch {
    return null;
  }

  const pnpmInManifest = isRecord(pkg.pnpm) && isRecord(pkg.pnpm.overrides);
  if (project.packageManager === "pnpm" && !pnpmInManifest) {
    const workspace = path.join(project.path, PNPM_WORKSPACE);
    const yamlRaw = await readOrNull(workspace);
    if (yamlRaw !== null) return yamlLocation(workspace, yamlRaw);
  }

  // Creating follows the package manager (npm reads "overrides", never
  // "resolutions"); reading takes whichever block the manifest has.
  const slot = options.create ? createJsonSlot(pkg, project) : findJsonSlot(pkg);
  if (!slot) return null;
  const { container, key } = slot;
  const existing = container[key];
  if (existing !== undefined && !isRecord(existing)) return null;

  return {
    file: manifest,
    overrides: existing,
    async write(next) {
      container[key] = next;
      await fs.writeFile(manifest, formatJson(raw, pkg));
    },
    async restore() {
      await fs.writeFile(manifest, raw);
    },
  };
}
