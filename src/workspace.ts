import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { discoverProjects } from "./discover.js";
import {
  defaultMonitoredPath,
  expandFolder,
  readMonitored,
  writeMonitored,
} from "./monitored.js";
import { mapWithLimit, Semaphore } from "./semaphore.js";
import {
  attentionLevel,
  auditProject,
  collectCi,
  collectProjectStatus,
  projectId,
  type Level,
  type ProjectStatus,
} from "./status.js";
import type { DepstormConfig, ProjectInfo } from "./types.js";
import { writeFileAtomic } from "./write-file.js";

/**
 * The projects `depstorm ui` and `depstorm mcp` look at, with what is known
 * about each: git state, the last audit and the last CI run. Both front ends
 * use it, and both share the results cache and the monitored list on disk,
 * so an audit run from an assistant shows up on the dashboard and the other
 * way round. Nothing here changes a project; the heaviest action is an audit.
 */

/** Where audit results are kept between runs, per platform. */
export function defaultCachePath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const base =
    env.XDG_CACHE_HOME ||
    (platform === "win32" && env.LOCALAPPDATA ? env.LOCALAPPDATA : path.join(home, ".cache"));
  return path.join(base, "depstorm", "ui.json");
}

/** One project's entry in the results cache */
export interface Cached {
  audit?: ProjectStatus["audit"];
  auditedAt?: string;
  ci?: ProjectStatus["ci"];
  /** When a process last wrote this entry; the newer entry wins a merge */
  savedAt?: string;
}

export interface Collectors {
  status: typeof collectProjectStatus;
  audit: typeof auditProject;
  ci: typeof collectCi;
  discover: (folder: string, config: DepstormConfig) => Promise<ProjectInfo[]>;
}

export interface WorkspaceOptions {
  projects: ProjectInfo[];
  config: DepstormConfig;
  /** Where audit and CI results are kept between runs; null keeps them in memory */
  cachePath?: string | null;
  /** Folders added by hand; null keeps them in memory */
  monitoredPath?: string | null;
  /** Replaces the real collectors in tests */
  collect?: Partial<Collectors>;
}

export type Decorated = ProjectStatus & { level: Level; addedFrom: string | null };

/** A request the workspace refuses, with the HTTP status that fits it */
export class WorkspaceError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

export class Workspace {
  monitored: string[] = [];
  readonly config: DepstormConfig;
  private readonly collect: Collectors;
  private readonly cachePath: string | null;
  private readonly monitoredPath: string | null;
  private readonly byId = new Map<string, ProjectInfo>();
  /** null: found under the configured roots; otherwise the folder it was added from */
  private readonly source = new Map<string, string | null>();
  private readonly state = new Map<string, ProjectStatus>();
  private readonly savedAt = new Map<string, string>();
  private readonly audits = new Semaphore(3);
  private syncing: Promise<void> = Promise.resolve();

  private constructor(opts: WorkspaceOptions) {
    this.config = opts.config;
    this.cachePath = opts.cachePath === undefined ? defaultCachePath() : opts.cachePath;
    this.monitoredPath =
      opts.monitoredPath === undefined ? defaultMonitoredPath() : opts.monitoredPath;
    this.collect = {
      status: collectProjectStatus,
      audit: auditProject,
      ci: collectCi,
      discover: (folder, config) => discoverProjects([folder], config),
    };
    for (const [key, fn] of Object.entries(opts.collect ?? {})) {
      if (fn) (this.collect as unknown as Record<string, unknown>)[key] = fn;
    }
    for (const p of opts.projects) {
      this.byId.set(projectId(p.path), p);
      this.source.set(projectId(p.path), null);
    }
  }

  /**
   * Git state for every project plus whatever an earlier session audited.
   * Network work waits until someone asks for it.
   */
  static async open(opts: WorkspaceOptions): Promise<Workspace> {
    const ws = new Workspace(opts);
    ws.monitored = await readMonitored(ws.monitoredPath);
    for (const folder of ws.monitored) await ws.adopt(folder);
    await ws.load([...ws.byId.values()]);
    return ws;
  }

  decorate(s: ProjectStatus): Decorated {
    return { ...s, level: attentionLevel(s), addedFrom: this.source.get(s.id) ?? null };
  }

  /**
   * Every project, after picking up what another depstorm process changed
   * on disk: folders added or removed, audits it ran.
   */
  async list(): Promise<Decorated[]> {
    await this.sync();
    return [...this.state.values()].map((s) => this.decorate(s));
  }

  get(id: string): Decorated | null {
    const s = this.state.get(id);
    return s ? this.decorate(s) : null;
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  /**
   * A project by id, path or package name. A name two projects share is
   * refused with both paths, so the caller can say which it meant.
   */
  find(query: string): Decorated {
    const q = query.trim();
    if (!q) throw new WorkspaceError(400, "Name a project: its name, path or id.");
    const direct = this.get(q);
    if (direct) return direct;
    let asPath: string | null = null;
    try {
      asPath = expandFolder(q);
    } catch {
      // Not a path; try it as a name.
    }
    const all = [...this.state.values()];
    if (asPath) {
      const hit = all.find((s) => s.path === asPath);
      if (hit) return this.decorate(hit);
    }
    const named = all.filter((s) => s.name === q);
    if (named.length === 1) return this.decorate(named[0]);
    if (named.length > 1) {
      throw new WorkspaceError(
        409,
        `${named.length} projects are called ${q}: ${named.map((s) => s.path).join(", ")}. Use the path.`,
      );
    }
    throw new WorkspaceError(404, `No project called ${q}. list_projects shows every name and path.`);
  }

  /** Fetch from origin, read git state again and ask GitHub for the latest CI run. */
  async refresh(id: string): Promise<Decorated> {
    const project = this.byId.get(id);
    if (!project) throw new WorkspaceError(404, "Unknown project");
    const fresh = await this.collect.status(project, { fetch: true });
    const g = fresh.git;
    const ci = g?.repo && g.branch ? await this.collect.ci(g.repo, g.branch) : null;
    const current = this.state.get(id);
    const next: ProjectStatus = {
      ...fresh,
      audit: current?.audit,
      auditedAt: current?.auditedAt,
      // undefined means gh could not answer: keep the last known run
      ci: ci === undefined ? current?.ci : ci,
    };
    return this.store(id, next);
  }

  /** Run the package manager's audit, three at a time across all callers. */
  async audit(id: string): Promise<Decorated> {
    const project = this.byId.get(id);
    if (!project) throw new WorkspaceError(404, "Unknown project");
    const audit = await this.audits.run(() => this.collect.audit(project, this.config));
    const current = this.state.get(id) ?? (await this.collect.status(project));
    return this.store(id, { ...current, audit, auditedAt: new Date().toISOString() });
  }

  async addFolder(input: string): Promise<{
    folder: string;
    monitored: string[];
    added: Decorated[];
    alreadyListed: number;
  }> {
    const folder = this.expand(input);
    const stat = await fs.stat(folder).catch(() => null);
    if (!stat?.isDirectory()) throw new WorkspaceError(400, `No folder at ${folder}.`);
    await this.sync();
    if (this.monitored.includes(folder)) {
      throw new WorkspaceError(409, "That folder is already monitored.");
    }
    const found = await this.collect.discover(folder, this.config);
    if (found.length === 0) {
      throw new WorkspaceError(
        400,
        `No package.json in ${folder} or the ${this.config.scanDepth} levels below it.`,
      );
    }
    const added = await this.load(this.claim(found, folder));
    this.monitored = [...this.monitored, folder];
    await writeMonitored(this.monitoredPath, this.monitored);
    return {
      folder,
      monitored: this.monitored,
      added: added.map((s) => this.decorate(s)),
      alreadyListed: found.length - added.length,
    };
  }

  async removeFolder(input: string): Promise<{ monitored: string[]; removed: string[] }> {
    const folder = this.expand(input);
    await this.sync();
    if (!this.monitored.includes(folder)) {
      throw new WorkspaceError(404, "That folder is not on the monitored list.");
    }
    this.monitored = this.monitored.filter((f) => f !== folder);
    await writeMonitored(this.monitoredPath, this.monitored);
    return { monitored: this.monitored, removed: this.forget(folder) };
  }

  private expand(input: string): string {
    try {
      return expandFolder(input);
    } catch (err) {
      throw new WorkspaceError(400, (err as Error).message);
    }
  }

  /** Read git state for `projects` and give each the results cached for it. */
  private async load(projects: ProjectInfo[]): Promise<ProjectStatus[]> {
    const cache = await this.readCache();
    const loaded = await mapWithLimit(projects, 8, async (p) => {
      const s = await this.collect.status(p);
      const prev = cache[s.path];
      if (prev?.savedAt) this.savedAt.set(s.path, prev.savedAt);
      return { ...s, audit: prev?.audit, auditedAt: prev?.auditedAt, ci: prev?.ci };
    });
    for (const s of loaded) this.state.set(s.id, s);
    return loaded;
  }

  /** Projects in `found` not already listed, now listed as added from `folder` */
  private claim(found: ProjectInfo[], folder: string): ProjectInfo[] {
    const fresh = found.filter((p) => !this.byId.has(projectId(p.path)));
    for (const p of fresh) {
      this.byId.set(projectId(p.path), p);
      this.source.set(projectId(p.path), folder);
    }
    return fresh;
  }

  /** List what `folder` holds, from the monitored list at startup or a sync */
  private async adopt(folder: string): Promise<ProjectInfo[]> {
    const found = await this.collect.discover(folder, this.config).catch(() => []);
    return this.claim(found, folder);
  }

  private forget(folder: string): string[] {
    const removed: string[] = [];
    for (const [id, from] of this.source) {
      if (from !== folder) continue;
      this.source.delete(id);
      this.byId.delete(id);
      this.state.delete(id);
      removed.push(id);
    }
    return removed;
  }

  private async store(id: string, next: ProjectStatus): Promise<Decorated> {
    // Removed from the monitored list while this ran: keep it removed.
    if (this.byId.has(id)) {
      this.state.set(id, next);
      this.savedAt.set(next.path, new Date().toISOString());
      await this.saveCache();
    }
    return this.decorate(next);
  }

  /** One sync at a time, so two callers never discover the same folder twice. */
  private sync(): Promise<void> {
    this.syncing = this.syncing.then(() => this.syncNow()).catch(() => {});
    return this.syncing;
  }

  private async syncNow(): Promise<void> {
    if (this.monitoredPath) {
      const onDisk = await readMonitored(this.monitoredPath);
      for (const folder of this.monitored) {
        if (!onDisk.includes(folder)) this.forget(folder);
      }
      for (const folder of onDisk) {
        if (this.monitored.includes(folder)) continue;
        await this.load(await this.adopt(folder));
      }
      this.monitored = onDisk;
    }
    const cache = await this.readCache();
    for (const [id, s] of this.state) {
      const theirs = cache[s.path];
      if (!theirs?.savedAt) continue;
      const ours = this.savedAt.get(s.path);
      if (ours && ours >= theirs.savedAt) continue;
      this.state.set(id, { ...s, audit: theirs.audit, auditedAt: theirs.auditedAt, ci: theirs.ci });
      this.savedAt.set(s.path, theirs.savedAt);
    }
  }

  private async readCache(): Promise<Record<string, Cached>> {
    return readCache(this.cachePath);
  }

  /**
   * Merge into the file rather than overwrite it: another depstorm process
   * may have saved results for projects this one never touched.
   */
  private async saveCache(): Promise<void> {
    if (!this.cachePath) return;
    const out = await this.readCache();
    for (const s of this.state.values()) {
      if (!s.audit && s.ci === undefined) continue;
      const ours = this.savedAt.get(s.path);
      const theirs = out[s.path]?.savedAt;
      if (theirs && (!ours || theirs > ours)) continue;
      out[s.path] = { audit: s.audit, auditedAt: s.auditedAt, ci: s.ci, savedAt: ours };
    }
    await writeFileAtomic(this.cachePath, JSON.stringify(out));
  }
}

export async function readCache(cachePath: string | null): Promise<Record<string, Cached>> {
  if (!cachePath) return {};
  try {
    const raw: unknown = JSON.parse(await fs.readFile(cachePath, "utf-8"));
    return raw && typeof raw === "object" ? (raw as Record<string, Cached>) : {};
  } catch {
    return {};
  }
}
