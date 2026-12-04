// Packs the CLI into one file for the desktop app, beside the page it serves.
//
//   apps/desktop/src-tauri/runtime/
//     cli/index.mjs   the whole CLI, dependencies included
//     ui/             the dashboard page (UI_DIR resolves ../ui from cli/)
//     package.json    name and version only (cli.ts reads ../package.json)
//
// The app runs it with the user's own Node, which depstorm needs anyway to
// drive npm, pnpm and yarn.
import { build } from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, "apps/desktop/src-tauri/runtime");

await fs.rm(out, { recursive: true, force: true });
await build({
  entryPoints: [path.join(root, "src/index.ts")],
  outfile: path.join(out, "cli/index.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // Optional: sonar.ts imports them lazily and explains when they are missing.
  external: ["eslint", "eslint-plugin-sonarjs"],
  // CommonJS dependencies call require(); ESM has none, so give them one.
  banner: {
    js: 'import { createRequire as __depstormRequire } from "node:module"; globalThis.require ??= __depstormRequire(import.meta.url);',
  },
  legalComments: "linked",
  logLevel: "warning",
});

await fs.cp(path.join(root, "ui"), path.join(out, "ui"), { recursive: true });
const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf-8"));
await fs.writeFile(
  path.join(out, "package.json"),
  JSON.stringify({ name: pkg.name, version: pkg.version, type: "module" }, null, 2) + "\n",
);
console.log(`bundled depstorm ${pkg.version} into ${path.relative(root, out)}`);
