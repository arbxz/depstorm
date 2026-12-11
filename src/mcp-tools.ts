/**
 * The tools `depstorm mcp` offers.
 *
 * None of them changes a project. The fix pipeline (run, push, merge,
 * release) is left out on purpose: it commits, pushes and tags, and that
 * should stay something a person starts from the CLI.
 */

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: false;
  };
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

const project = {
  type: "string",
  description: "The project's name, its full path (~ works) or its id, as list_projects gives them.",
};

const folder = {
  type: "string",
  description: "A full path to a folder; ~ is the home folder.",
};

export const TOOLS: ToolDef[] = [
  {
    name: "list_projects",
    title: "List projects",
    description:
      "Every project depstorm watches, with its level (danger, warn, ok, or unknown when never audited), branch, unpushed and unpulled commits, local changes, advisory counts from the last audit, and the latest CI run. Read from local git and depstorm's cache, so it is quick and may be out of date: refresh_project and audit_project bring a project up to date.",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          enum: ["all", "attention", "advisories", "git"],
          description:
            "attention: danger or warn. advisories: open advisories in the last audit. git: local changes or commits not pushed or pulled. Default all.",
        },
        query: { type: "string", description: "Only projects whose name, path or branch contains this." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "project_status",
    title: "Project status",
    description:
      "One project in full: git state, last tag and commit, CI, and every advisory from the last audit with its severity, affected range and whether a patched release exists or the fix needs a new major.",
    inputSchema: { type: "object", properties: { project }, required: ["project"], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "refresh_project",
    title: "Refresh git and CI",
    description:
      "Fetch from origin (never pulls, merges or touches the working tree), read the git state again, and ask GitHub for the latest CI run on the current branch.",
    inputSchema: { type: "object", properties: { project }, required: ["project"], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "audit_project",
    title: "Audit a project",
    description:
      "Run the project's package manager audit against the registry, with the ignore rules from depstorm's config. Takes from a few seconds to a minute. The result is saved, so the dashboard shows it too.",
    inputSchema: { type: "object", properties: { project }, required: ["project"], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "audit_all",
    title: "Audit every project",
    description:
      "Audit every project, three at a time, and return the summary list_projects gives. Can take several minutes with many projects; progress is reported as it goes.",
    inputSchema: {
      type: "object",
      properties: {
        only_unaudited: { type: "boolean", description: "Skip projects that already have an audit result." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "list_folders",
    title: "List added folders",
    description: "Folders added by hand to depstorm's watch list, on top of the roots in its config.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "add_folder",
    title: "Watch a folder",
    description:
      "Add a folder to depstorm's watch list: a project, or a folder holding several, found the way the configured roots are. The dashboard shows them too.",
    inputSchema: { type: "object", properties: { path: folder }, required: ["path"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "remove_folder",
    title: "Stop watching a folder",
    description:
      "Take a folder off the watch list. Only the list changes; the folder and its projects are left alone.",
    inputSchema: { type: "object", properties: { path: folder }, required: ["path"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
];
