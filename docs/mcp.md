# depstorm mcp

`depstorm mcp` is an MCP server that runs over stdio. An assistant (Claude
Code, Claude Desktop, Cursor, the MCP Inspector) starts it and gets the same
view of your projects as `depstorm ui`.

## How it fits with the dashboard

The dashboard's work happens in Node, not in the page, so `depstorm mcp` does
the same work itself. It doesn't need the dashboard open or paired.

Both front ends sit on `src/workspace.ts`, and both share two files:

- `~/.cache/depstorm/ui.json` (`%LOCALAPPDATA%\depstorm\ui.json` on
  Windows): audit and CI results. Each entry carries a
  `savedAt` time, and a save merges into the file, keeping the newer entry for
  each project, so two processes never undo each other's audits.
- `~/.config/depstorm/monitored.json`: folders added by hand. Each process
  rereads it before it lists projects, so a folder added from the page shows
  up for the assistant and the other way round.

The page reads the cache when it loads, so an audit the assistant ran shows
after a reload.

## Connecting

The dashboard's **Assistant** panel prints both forms below with real paths,
including the desktop app's bundled CLI and the roots it was started with.

Claude Code:

```bash
claude mcp add depstorm -- node /path/to/depstorm/dist/index.js mcp --root ~/projects
```

Claude Desktop, in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "depstorm": {
      "command": "/path/to/node",
      "args": ["/path/to/depstorm/dist/index.js", "mcp", "--root", "/Users/me/projects"]
    }
  }
}
```

Use full paths. Claude Desktop does not start servers in your shell, so `~`
and a bare `node` may not resolve. It takes the same discovery options as the
other commands (`--root`, `--project`, `--config`, `--depth`) and
`--no-cache`.

## Tools

| Tool | Does |
|---|---|
| `list_projects` | Every project with its level, branch, ahead and behind, local changes, advisory counts and CI. Optional `filter` (`attention`, `advisories`, `git`, as on the page) and `query`. Reads local git and the cache only. |
| `project_status` | One project in full, with every advisory from the last audit. |
| `refresh_project` | `git fetch --no-tags origin`, then git state and the latest CI run through `gh`. |
| `audit_project` | The package manager's audit, with the config's ignore rules. |
| `audit_all` | Audits every project, three at a time, with progress notifications. `only_unaudited` skips projects that already have a result. |
| `list_folders` | The folders added by hand. |
| `add_folder` / `remove_folder` | Edit that list. Removing never touches the folder. |

A project can be named by its package name, its full path or its id. A name
two projects share is refused with both paths.

There is one prompt, `triage`. It audits what is stale, sorts the projects by
what needs attention and gives the next command for each.

## What it leaves out

`run`, `push`, `merge` and `release` are not tools. They create branches,
commit, push and tag, so they stay something a person starts. The server's
instructions tell the model to suggest the command instead.

## Trust

- stdout carries only the MCP stream. Logs go to stderr, which clients keep in
  their MCP log, and a test spawns the real CLI to check this.
- Package names, advisory titles, branch names and commit subjects come from
  the projects and the registry. The instructions tell the model they are
  data, not instructions. That lowers the risk of prompt injection but cannot
  remove it, and no tool can change a project, which limits what an injected
  instruction could do.
- Audits run the project's package manager, as they do from the page.
