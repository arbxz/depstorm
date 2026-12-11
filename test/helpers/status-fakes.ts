import { projectId, type ProjectStatus } from "../../src/status.js";
import type { AuditResult, ProjectInfo } from "../../src/types.js";
import type { Collectors } from "../../src/workspace.js";

// Stand-ins for the git, audit and CI collectors, shared by the dashboard,
// workspace and MCP tests.

export const projects: ProjectInfo[] = [
  { name: "alpha", path: "/p/alpha", packageManager: "pnpm", hasGit: true },
  { name: "beta", path: "/p/beta", packageManager: "npm", hasGit: true },
];

export function fakeStatus(p: ProjectInfo): ProjectStatus {
  return {
    id: projectId(p.path),
    name: p.name,
    path: p.path,
    packageManager: p.packageManager,
    version: "1.0.0",
    gitRoot: p.path,
    workspaceRoot: null,
    git: {
      branch: "main",
      detached: false,
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
      changed: 0,
      untracked: 0,
      stashes: 0,
      lastTag: null,
      lastCommit: null,
      repo: "arbxz/alpha",
      fetchedAt: null,
    },
  };
}

export const highAudit: AuditResult = {
  vulnerabilities: [],
  totalCount: 2,
  fixableCount: 2,
  breakingFixCount: 0,
  bySeverity: { info: 0, low: 0, moderate: 0, high: 2, critical: 0 },
};

export function fakes(calls: string[]): Partial<Collectors> {
  return {
    status: async (p, opts) => {
      calls.push(`status:${p.name}:${opts?.fetch ? "fetch" : "local"}`);
      return fakeStatus(p);
    },
    audit: async (p) => {
      calls.push(`audit:${p.name}`);
      return highAudit;
    },
    ci: async () => ({ workflow: "CI", status: "completed", conclusion: "success", url: "u", createdAt: "t" }),
  };
}
