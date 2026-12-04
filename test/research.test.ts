import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  extractNotes,
  findImports,
  headingVersion,
  parseGitHubRepo,
  parseMajorOnlyEntry,
  researchMajorUpgrades,
  researchTargets,
  researchUpgrade,
  scanInstalled,
  type ResearchIO,
} from "../src/research.js";
import type { ProjectReport, Vulnerability } from "../src/types.js";
import { emptySeverityMap } from "../src/types.js";
import {
  cleanupTempDirs,
  projectInfo,
  silenceLogs,
  tempDir,
  writeFile,
  writeJson,
} from "./helpers/repo.js";

silenceLogs();
after(cleanupTempDirs);

// tar's own changelog shape, trimmed: the 8.0 section opens with breaking changes
const TAR_CHANGELOG = `# Changelog

## 8.1

- Add the \`bigint\` option of \`create()\`.

## 8.0

A new API. See "Migration from version 7" in the README.

### Breaking changes

- Drop support for node <22
- Remove callbacks and Node.js streams. Each command returns a
  promise.

### Fixes

- Something unrelated

## 7.5

- Fix a symlink escape
`;

function vuln(over: Partial<Vulnerability>): Vulnerability {
  return {
    name: "tar",
    severity: "high",
    title: "node-tar: symlink escape",
    url: "https://github.com/advisories/GHSA-test",
    range: "<8.0.0",
    fixAvailable: true,
    fixIsBreaking: false,
    ...over,
  };
}

function report(dir: string, over: Partial<ProjectReport> = {}): ProjectReport {
  return {
    project: projectInfo(dir, { packageManager: "pnpm" }),
    audit: {
      vulnerabilities: [vuln({})],
      totalCount: 1,
      fixableCount: 1,
      breakingFixCount: 0,
      bySeverity: emptySeverityMap(),
    },
    reverted: false,
    timestamp: new Date(0).toISOString(),
    ...over,
  } as ProjectReport;
}

/** An arbxz-shaped tree: tar 7 under a CLI that pipes its output as a stream */
function sanityTree(): string {
  const dir = tempDir();
  writeJson(dir, "package.json", { name: "site", dependencies: { "@sanity/cli": "^8.33.0" } });
  const store = "node_modules/.pnpm";
  writeJson(dir, `${store}/tar@7.5.24/node_modules/tar/package.json`, {
    name: "tar",
    version: "7.5.24",
  });
  writeJson(dir, `${store}/@sanity+cli@8.33.0/node_modules/@sanity/cli/package.json`, {
    name: "@sanity/cli",
    version: "8.33.0",
    dependencies: { tar: "^7.5.23" },
  });
  writeFile(
    dir,
    `${store}/@sanity+cli@8.33.0/node_modules/@sanity/cli/dist/actions/deploy/deployStudio.js`,
    "import { dirname } from 'node:path';\nimport { c as createTar } from 'tar';\nexport const x = 1;\n",
  );
  writeFile(
    dir,
    `${store}/@sanity+cli@8.33.0/node_modules/@sanity/cli/dist/actions/deploy/deployStudio.js.map`,
    '{"sources":["import {x} from \'tar\'"]}',
  );
  return dir;
}

function fakeIO(answers: {
  views?: Record<string, unknown>;
  pages?: Record<string, string>;
}): ResearchIO & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    npmView(spec, fields) {
      asked.push(`view ${spec} ${fields.join(",")}`);
      return Promise.resolve(answers.views?.[`${spec} ${fields[0]}`] ?? null);
    },
    fetchText(url) {
      asked.push(`get ${url}`);
      return Promise.resolve(answers.pages?.[url] ?? null);
    },
  };
}

const TAR_IO = {
  views: {
    "tar repository.url": "git+https://github.com/isaacs/node-tar.git",
    "@sanity/cli version": {
      version: "8.37.2",
      dependencies: { tar: "^7.5.23" },
    },
  },
  pages: {
    "https://raw.githubusercontent.com/isaacs/node-tar/HEAD/CHANGELOG.md": TAR_CHANGELOG,
  },
};

describe("parseMajorOnlyEntry", () => {
  it("reads the package and the remedy's floor", () => {
    assert.deepEqual(parseMajorOnlyEntry('tar@<8.0.0: ">=8.0.0"'), {
      name: "tar",
      needed: "8.0.0",
    });
    assert.deepEqual(parseMajorOnlyEntry('@scope/pkg@>=1.0.0 <2.0.0: ">=2.1.0 <3.0.0"'), {
      name: "@scope/pkg",
      needed: "2.1.0",
    });
    assert.equal(parseMajorOnlyEntry("nonsense"), null);
  });
});

describe("researchTargets", () => {
  it("collects dropped overrides and breaking advisories, one per package", () => {
    const r = report("/tmp/x", {
      fix: {
        applied: true,
        fixedCount: 1,
        remainingCount: 19,
        remainingBySeverity: emptySeverityMap(),
        verified: true,
        majorOnlyOverrides: ['tar@<8.0.0: ">=8.0.0"', 'tar@>=7.5.0 <8.0.0: ">=8.0.2"'],
      },
    });
    r.audit.vulnerabilities.push(
      vuln({ name: "minimatch", range: "<11.0.1", fixIsBreaking: true }),
      vuln({ name: "glob", range: "<=10.4.4", fixIsBreaking: true }),
      vuln({ name: "ws", range: "<8.23.0", fixIsBreaking: true, inheritedFrom: ["x"] }),
    );

    const targets = researchTargets(r);

    assert.deepEqual(
      targets.map((t) => [t.name, t.needed, t.advisories.length]),
      [
        ["tar", "8.0.2", 1],
        ["minimatch", "11.0.1", 1],
      ],
    );
  });
});

describe("researchTargets' needed version", () => {
  it("is the release that clears every advisory, not only the dropped one", () => {
    // arbxz, 2026-12-04: the dropped entries asked for tar 8.0.0, but one
    // advisory is only fixed in 8.0.2, which is what Sanity's ^8.0.2 accepts
    const r = report("/tmp/x", {
      fix: {
        applied: true,
        fixedCount: 0,
        remainingCount: 2,
        remainingBySeverity: emptySeverityMap(),
        verified: true,
        majorOnlyOverrides: ['tar@<8.0.0: ">=8.0.0"'],
      },
    });
    r.audit.vulnerabilities.push(vuln({ range: "<8.0.2" }), vuln({ range: ">=7.0.0 <7.5.24" }));

    assert.equal(researchTargets(r)[0].needed, "8.0.2");
  });
});

describe("findImports", () => {
  it("finds every way code loads a package, subpaths included", () => {
    const source = [
      "import { c as createTar } from 'tar';",
      'const t = require("tar");',
      "const lazy = await import(`tar/extract`);",
      'import "tar";',
      'import { pack } from "tar-stream";',
      "// tar is mentioned here but not loaded",
    ].join("\n");

    assert.deepEqual(
      findImports(source, "tar").map((h) => h.line),
      [1, 2, 3, 4],
    );
  });

  it("handles a scoped name", () => {
    assert.equal(findImports('import x from "@scope/pkg/sub";', "@scope/pkg").length, 1);
  });
});

describe("headingVersion and parseGitHubRepo", () => {
  it("reads versions out of changelog headings and tags", () => {
    assert.equal(headingVersion("8.0"), "8.0.0");
    assert.equal(headingVersion("v8.0.2 (2026-11-28)"), "8.0.2");
    assert.equal(headingVersion("[3.5.0] - 2026-11-20"), "3.5.0");
    assert.equal(headingVersion("tar@8.1.0"), "8.1.0");
    assert.equal(headingVersion("Unreleased"), null);
  });

  it("reads GitHub repository URLs in the registry's forms", () => {
    const want = { owner: "isaacs", repo: "node-tar" };
    assert.deepEqual(parseGitHubRepo("git+https://github.com/isaacs/node-tar.git"), want);
    assert.deepEqual(parseGitHubRepo("git@github.com:isaacs/node-tar.git"), want);
    assert.deepEqual(parseGitHubRepo("https://github.com/isaacs/node-tar/tree/main/x"), want);
    assert.equal(parseGitHubRepo("https://gitlab.com/a/b"), null);
  });
});

describe("extractNotes", () => {
  it("keeps the crossed versions and prefers their breaking changes", () => {
    const notes = extractNotes(TAR_CHANGELOG, "7.5.24", "8.0.2");
    assert.deepEqual(notes, [
      "### Breaking changes",
      "- Drop support for node <22",
      "- Remove callbacks and Node.js streams. Each command returns a",
      "  promise.",
    ]);
  });

  it("returns the whole section when none of it is marked breaking", () => {
    const notes = extractNotes(TAR_CHANGELOG, "8.0.0", "8.1.0");
    assert.deepEqual(notes, ["## 8.1", "- Add the `bigint` option of `create()`."]);
  });

  it("returns nothing when no heading falls in the range", () => {
    assert.deepEqual(extractNotes(TAR_CHANGELOG, "9.0.0", "9.1.0"), []);
  });
});

describe("scanInstalled", () => {
  it("finds packages in a pnpm store once each, scoped ones too", async () => {
    const found = await scanInstalled(sanityTree());
    assert.deepEqual(
      found.map((p) => `${p.name}@${p.version}`).sort(),
      ["@sanity/cli@8.33.0", "tar@7.5.24"],
    );
  });

  it("walks a nested npm tree", async () => {
    const dir = tempDir();
    writeJson(dir, "node_modules/a/package.json", { name: "a", version: "1.0.0" });
    writeJson(dir, "node_modules/a/node_modules/b/package.json", {
      name: "b",
      version: "2.0.0",
      dependencies: { c: "^1" },
    });
    const found = await scanInstalled(dir);
    assert.deepEqual(found.map((p) => p.name).sort(), ["a", "b"]);
    assert.deepEqual(found.find((p) => p.name === "b")?.dependencies, { c: "^1" });
  });
});

describe("researchUpgrade", () => {
  it("retrieves the notes, the dependent, its call site and its latest release", async () => {
    const dir = sanityTree();
    const io = fakeIO(TAR_IO);

    const result = await researchUpgrade(
      { name: "tar", needed: "8.0.2", advisories: [] },
      dir,
      await scanInstalled(dir),
      {},
      io,
    );

    assert.deepEqual(result.installed, ["7.5.24"]);
    assert.equal(result.directDependency, false);
    assert.equal(result.releaseNotes?.source, "https://github.com/isaacs/node-tar/blob/HEAD/CHANGELOG.md");
    assert.match(result.releaseNotes?.excerpt.join("\n") ?? "", /Remove callbacks and Node\.js streams/);

    assert.equal(result.dependents.length, 1);
    const cli = result.dependents[0];
    assert.equal(cli.name, "@sanity/cli");
    assert.equal(cli.declares, "^7.5.23");
    // The source map mentions tar too; only shipped code counts
    assert.deepEqual(cli.callSites, [
      {
        file: path.join("dist", "actions", "deploy", "deployStudio.js"),
        line: 2,
        code: "import { c as createTar } from 'tar';",
      },
    ]);
    assert.deepEqual(cli.latest, { version: "8.37.2", declares: "^7.5.23", acceptsNeeded: false });

    assert.match(result.verdict, /No release of @sanity\/cli accepts tar 8\.0\.2 yet/);
    assert.match(result.verdict, /call/);
    assert.deepEqual(result.notRetrieved, []);
  });

  it("recommends upgrading a dependent whose latest release accepts the fix", async () => {
    const dir = sanityTree();
    const io = fakeIO({
      ...TAR_IO,
      views: {
        ...TAR_IO.views,
        "@sanity/cli version": { version: "9.0.0", dependencies: { tar: "^8.0.2" } },
      },
    });

    const result = await researchUpgrade(
      { name: "tar", needed: "8.0.2", advisories: [] },
      dir,
      await scanInstalled(dir),
      {},
      io,
    );

    assert.equal(result.verdict, "Upgrade @sanity/cli to 9.0.0, which accepts tar 8.0.2.");
  });

  it("says what it could not retrieve instead of guessing", async () => {
    const dir = sanityTree();
    const result = await researchUpgrade(
      { name: "tar", needed: "8.0.2", advisories: [] },
      dir,
      await scanInstalled(dir),
      {},
      fakeIO({}),
    );

    assert.equal(result.releaseNotes, undefined);
    assert.deepEqual(result.notRetrieved, [
      "latest @sanity/cli: the registry did not answer",
      "release notes: the registry names no repository for tar",
    ]);
    assert.match(result.verdict, /Could not look up the latest @sanity\/cli/);
  });

  it("points at package.json when nothing installed holds the package back", async () => {
    const dir = tempDir();
    writeJson(dir, "node_modules/tar/package.json", { name: "tar", version: "7.5.24" });
    const result = await researchUpgrade(
      { name: "tar", needed: "8.0.2", advisories: [] },
      dir,
      await scanInstalled(dir),
      { tar: "^7.5.0" },
      fakeIO(TAR_IO),
    );
    assert.equal(result.directDependency, true);
    assert.match(result.verdict, /raise it in package\.json/);
  });
});

describe("researchMajorUpgrades", () => {
  it("attaches research to the reports that need it and skips the rest", async () => {
    const dir = sanityTree();
    const needs = report(dir, {
      fix: {
        applied: true,
        fixedCount: 1,
        remainingCount: 1,
        remainingBySeverity: emptySeverityMap(),
        verified: true,
        majorOnlyOverrides: ['tar@<8.0.0: ">=8.0.0"'],
      },
    });
    const clean = report(dir);

    await researchMajorUpgrades([needs, clean], {}, fakeIO(TAR_IO));

    assert.equal(needs.majorUpgrades?.[0].package, "tar");
    assert.equal(clean.majorUpgrades, undefined);
  });
});
