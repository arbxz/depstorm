import consola from "consola";
import { createRequire } from "node:module";
import path from "node:path";
import {
  actionInit,
  actionScan,
  defaultFixBranch,
  findProjectsWithBranch,
  listProjects,
  runMerge,
  runPush,
  runRelease,
} from "./actions.js";
import { applyExitCode, EXIT_OPERATIONAL_FAILURE } from "./exit-code.js";
import {
  buildConfig,
  getProjects,
  parseDepth,
  parseMinReleaseAge,
  parsePositiveInt,
} from "./options.js";
import { runPipeline } from "./pipeline.js";
import { confirm, promptBranchSelection } from "./prompt.js";
import { scheduleTask } from "./scheduler.js";
import { SEVERITIES } from "./types.js";

const require = createRequire(import.meta.url);
const { version = "0.0.0" } = require("../package.json") as { version?: string };

/**
 * The flag-driven front end. Every command here does its work through
 * actions.ts or pipeline.ts, the same code the interactive wizard drives.
 */
// ── CLI mode (with args) ───────────────────────────────────────────────
export async function cliMode() {
  const { Command, Option } = await import("commander");
  const program = new Command();

  program
    .name("depstorm")
    .description(
      "Audit, fix, and verify npm/pnpm/yarn projects for security vulnerabilities",
    )
    .version(version);

  const discoveryOptions = (cmd: InstanceType<typeof Command>) =>
    cmd
      .option("-r, --root <paths...>", "Root directories to scan")
      .option("-p, --project <paths...>", "Specific project paths")
      .option("-c, --config <path>", "Path to config file")
      .option("-d, --depth <number>", "Max scan depth", parseDepth);

  discoveryOptions(program.command("run"))
    .description("Run audit → fix → verify pipeline")
    .option(
      "-s, --severity <level>",
      `Severity threshold (${SEVERITIES.join("|")})`,
    )
    .option("--no-fix", "Skip auto-fix")
    .option("--no-build", "Skip build verification")
    .option(
      "--no-research",
      "Skip looking up release notes and dependents for fixes that need a new major",
    )
    .option(
      "--no-baseline",
      "Skip the pre-fix build check (a build that was already failing will then revert the fix)",
    )
    .option(
      "--min-release-age <days>",
      "Refuse versions published fewer than this many days ago",
      parseMinReleaseAge,
    )
    .option(
      "--no-release-cooldown",
      "Install a version however recently it was published",
    )
    .option("--no-git", "Skip all git operations")
    .option("--push", "Push branches to origin")
    .option("--skip-push", "Never push, even if the config enables it")
    .option("--merge", "Merge fix branches into the source branch")
    .option("--skip-merge", "Never merge, even if the config enables it")
    .option(
      "--release",
      "Cut a patch release when a fix is merged and pushed to main/master (needs --merge --push)",
    )
    .option("--skip-release", "Never release, even if the config enables it")
    .option("--no-pull", "Do not fast-forward the current branch before fixing")
    .option("--auto-stash", "Stash a dirty working tree without asking")
    .option(
      "--allow-install-scripts",
      "Let dependency lifecycle scripts run during install",
    )
    .option("--dry-run", "Report what would happen without changing anything")
    .option(
      "--concurrency <number>",
      "Repositories to process at once (only when git operations are off)",
      parsePositiveInt,
    )
    .option(
      "--fail-on <level>",
      `Exit non-zero if vulnerabilities at or above this level remain (${SEVERITIES.join("|")})`,
    )
    .option(
      "--fail-on-quality <level>",
      `Exit non-zero if code quality issues at or above this level remain (${SEVERITIES.join("|")})`,
    )
    .option(
      "--ignore <packages...>",
      "Suppress advisories for these packages for this run only",
    )
    .option("--report <path>", "Report output path (extension added for you)")
    .option("--no-report", "Do not write report files, even if configured")
    .option("-b, --branch <name>", "Source branch to pull from")
    .option("-y, --yes", "Answer prompts with their defaults and never block")
    .option("--no-prompt", "Never prompt; use whatever the config already says")
    .action(async (opts) => {
      const config = await buildConfig(opts);
      const projects = await getProjects(config, opts);
      if (projects.length === 0) {
        consola.warn("No projects found.");
        return;
      }

      // Without this, `depstorm run` in a terminal stops on a branch-selection
      // menu partway through — surprising for a scripted-but-interactive run.
      const mayPrompt =
        opts.prompt !== false && !opts.yes && process.stdin.isTTY === true;

      if (!config.sourceBranch && config.gitBranch && mayPrompt) {
        await promptBranchSelection(projects, config);
      }

      const reports = await runPipeline(projects, config);
      applyExitCode(reports, config);
    });

  discoveryOptions(program.command("scan"))
    .description("Discover projects")
    .action(async (opts) => {
      const config = await buildConfig(opts);
      const projects = await getProjects(config, opts);
      if (projects.length === 0) {
        consola.warn("No projects found.");
        return;
      }
      actionScan(projects);
    });

  discoveryOptions(program.command("push"))
    .description("Push fix branches to origin")
    .option("--fix-branch <name>", "Fix branch name", defaultFixBranch())
    .option("-y, --yes", "Skip the confirmation prompt")
    .action(async (opts) => {
      const config = await buildConfig(opts);
      const projects = await getProjects(config, opts);
      const fixBranch = opts.fixBranch as string;
      const eligible = await findProjectsWithBranch(projects, fixBranch);

      if (eligible.length === 0) {
        consola.warn(`No projects have branch "${fixBranch}".`);
        return;
      }

      listProjects(eligible, fixBranch);

      if (
        !(await confirm(`Push ${eligible.length} project(s) to origin?`, {
          assumeYes: Boolean(opts.yes),
        }))
      ) {
        consola.info("Cancelled.");
        return;
      }

      const { failed } = await runPush(eligible, fixBranch);
      if (failed > 0) process.exitCode = EXIT_OPERATIONAL_FAILURE;
    });

  discoveryOptions(program.command("merge"))
    .description("Merge fix branches into a target branch")
    .option("--fix-branch <name>", "Fix branch name", defaultFixBranch())
    .option("-b, --branch <name>", "Target branch to merge into", "main")
    .option("--push", "Push the target branch after merging")
    .option("-y, --yes", "Skip the confirmation prompt")
    .action(async (opts) => {
      const config = await buildConfig(opts);
      const projects = await getProjects(config, opts);
      const fixBranch = opts.fixBranch as string;
      const targetBranch = opts.branch as string;
      const eligible = await findProjectsWithBranch(projects, fixBranch);

      if (eligible.length === 0) {
        consola.warn(`No projects have branch "${fixBranch}".`);
        return;
      }

      listProjects(eligible, fixBranch);

      const action = opts.push
        ? `Merge "${fixBranch}" into "${targetBranch}" and PUSH to origin`
        : `Merge "${fixBranch}" into "${targetBranch}" locally`;

      if (
        !(await confirm(`${action} for ${eligible.length} project(s)?`, {
          assumeYes: Boolean(opts.yes),
        }))
      ) {
        consola.info("Cancelled.");
        return;
      }

      const { failed } = await runMerge(
        eligible,
        fixBranch,
        targetBranch,
        Boolean(opts.push),
      );
      if (failed > 0) process.exitCode = EXIT_OPERATIONAL_FAILURE;
    });

  discoveryOptions(program.command("release"))
    .description(
      "Cut a patch release of each repository on a release branch with unreleased commits",
    )
    .option("--dry-run", "Show what would be released without changing anything")
    .option("-y, --yes", "Skip the confirmation prompt")
    .action(async (opts) => {
      const config = await buildConfig(opts);
      const projects = await getProjects(config, opts);
      const { failed } = await runRelease(projects, config, {
        dryRun: Boolean(opts.dryRun),
        assumeYes: Boolean(opts.yes),
      });
      if (failed > 0) process.exitCode = EXIT_OPERATIONAL_FAILURE;
    });

  discoveryOptions(program.command("schedule"))
    .description("Run on a cron schedule")
    .option("--cron <expression>", "Cron expression")
    .option("--timezone <name>", "IANA timezone for the schedule")
    .option("--run-now", "Run once immediately, then keep to the schedule")
    .action(async (opts) => {
      const config = await buildConfig(opts);
      const cronExpr = opts.cron ?? config.schedule ?? "0 9 * * 1";
      consola.info("Starting scheduled mode. Press Ctrl+C to stop.");
      scheduleTask(
        cronExpr,
        async () => {
          const projects = await getProjects(config, opts);
          if (projects.length > 0) await runPipeline(projects, config);
        },
        {
          timezone: opts.timezone as string | undefined,
          runImmediately: Boolean(opts.runNow),
        },
      );
      await new Promise(() => {});
    });

  discoveryOptions(program.command("ui"))
    .description(
      "Open a local, read-only dashboard of every project's dependencies and branches",
    )
    .option("--port <number>", "Port to listen on (127.0.0.1 only)", parsePositiveInt)
    .option("--no-open", "Do not open a browser")
    .option("--no-cache", "Do not keep audit results between runs")
    // For the desktop app: it holds our stdin open, and the OS closes it when
    // the app ends however it ends (quit, crash, kill), so the server never
    // outlives its window.
    .addOption(new Option("--exit-with-stdin").hideHelp())
    .action(async (opts) => {
      const config = await buildConfig(opts);
      const projects = await getProjects(config, opts);
      if (projects.length === 0) {
        consola.warn("No projects found.");
        return;
      }
      const { startUiServer } = await import("./ui-server.js");
      const server = await startUiServer({
        projects,
        config,
        port: (opts.port as number | undefined) ?? 4710,
        mcp: mcpLaunch(opts),
        ...(opts.cache === false ? { cachePath: null } : {}),
      });
      consola.success(`depstorm ui is running at ${server.url}`);
      if (opts.exitWithStdin) {
        const stop = () => void server.close().finally(() => process.exit(0));
        process.stdin.once("end", stop).once("close", stop).resume();
      } else {
        consola.info("Press Ctrl+C to stop.");
      }
      if (opts.open !== false) await openBrowser(server.url);
      await new Promise(() => {});
    });

  discoveryOptions(program.command("mcp"))
    .description(
      "Serve the dashboard's data to an assistant over MCP (stdio); read and audit only",
    )
    .option("--no-cache", "Do not keep audit results between runs")
    .action(async (opts) => {
      // stdout carries the MCP stream: anything for a person goes to stderr,
      // which clients keep in their MCP log.
      consola.options.stdout = process.stderr;
      const config = await buildConfig(opts);
      const projects = await getProjects(config, opts);
      const [{ Workspace }, { createMcpServer }, { StdioServerTransport }] = await Promise.all([
        import("./workspace.js"),
        import("./mcp-server.js"),
        import("@modelcontextprotocol/sdk/server/stdio.js"),
      ]);
      const ws = await Workspace.open({
        projects,
        config,
        ...(opts.cache === false ? { cachePath: null } : {}),
      });
      const server = createMcpServer(ws, version);
      const stop = () => void server.close().finally(() => process.exit(0));
      server.onclose = stop;
      process.stdin.once("close", stop);
      process.once("SIGINT", stop).once("SIGTERM", stop);
      await server.connect(new StdioServerTransport());
      consola.info(`depstorm mcp is ready with ${projects.length} projects.`);
    });

  program
    .command("init")
    .description("Create a config file")
    .action(actionInit);

  await program.parseAsync();
}

/**
 * How an MCP client should start `depstorm mcp` to see what this dashboard
 * sees: the same Node, the same CLI file, the same roots and config.
 */
export function mcpLaunch(
  opts: { root?: string[]; project?: string[]; config?: string; depth?: number },
  node = process.execPath,
  cli = process.argv[1],
): { command: string; args: string[] } {
  const args = [path.resolve(cli), "mcp"];
  for (const r of opts.root ?? []) args.push("--root", path.resolve(r));
  for (const p of opts.project ?? []) args.push("--project", path.resolve(p));
  if (opts.config) args.push("--config", path.resolve(opts.config));
  if (opts.depth !== undefined) args.push("--depth", String(opts.depth));
  return { command: node, args };
}

async function openBrowser(url: string): Promise<void> {
  const { execa } = await import("execa");
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    await execa(cmd, args, { detached: true, stdio: "ignore" });
  } catch {
    consola.info(`Open ${url} in your browser.`);
  }
}
