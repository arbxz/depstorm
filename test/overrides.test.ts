import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  boundOverrideValue,
  boundOverrides,
  boundProjectOverrides,
  confineToRemedyMajor,
  detectIndent,
  findDuplicateOverrides,
  majorCeiling,
  overridePackageName,
  readOverrides,
  readProjectOverrides,
  readSelector,
} from "../src/overrides.js";
import {
  projectInfo,
  readFile,
  silenceLogs,
  tempDir,
  writeFile,
  writeJson,
} from "./helpers/repo.js";

silenceLogs();

describe("overridePackageName", () => {
  it("splits a plain name from its range", () => {
    assert.equal(overridePackageName("brace-expansion@>=4.0.0 <5.0.9"), "brace-expansion");
  });

  it("keeps a bare name intact", () => {
    assert.equal(overridePackageName("lodash"), "lodash");
  });

  it("does not split a scope at its leading @", () => {
    assert.equal(
      overridePackageName("@babel/traverse@<7.23.2"),
      "@babel/traverse",
      "a leading @ is a scope, not a separator",
    );
    assert.equal(overridePackageName("@types/node"), "@types/node");
  });
});

describe("findDuplicateOverrides", () => {
  it("finds the stacked-up entries pnpm audit --fix leaves behind", () => {
    const duplicates = findDuplicateOverrides({
      "brace-expansion@>=5.0.0 <5.0.6": ">=5.0.6",
      "brace-expansion@>=3.0.0 <5.0.7": ">=5.0.7",
      "brace-expansion@>=4.0.0 <5.0.8": ">=5.0.8",
      "js-yaml@>=4.0.0 <4.3.0": ">=4.3.0",
      "simple-git@<3.36.0": ">=3.36.0",
    });

    assert.deepEqual(
      duplicates.map((d) => d.package).sort(),
      ["brace-expansion"],
    );
    assert.equal(duplicates[0]?.keys.length, 3);
  });

  it("reports nothing when every package appears once", () => {
    assert.deepEqual(
      findDuplicateOverrides({ "lodash@<4": ">=4", "minimist@<1.2.6": ">=1.2.6" }),
      [],
    );
  });

  it("handles an absent override block", () => {
    assert.deepEqual(findDuplicateOverrides(undefined), []);
    assert.deepEqual(findDuplicateOverrides({}), []);
  });
});

describe("readOverrides", () => {
  it("reads the pnpm block", () => {
    assert.deepEqual(readOverrides({ pnpm: { overrides: { a: "1" } } }), { a: "1" });
  });

  it("reads the npm block", () => {
    assert.deepEqual(readOverrides({ overrides: { a: "1" } }), { a: "1" });
  });

  it("reads yarn resolutions", () => {
    assert.deepEqual(readOverrides({ resolutions: { a: "1" } }), { a: "1" });
  });

  it("returns nothing when the manifest declares none", () => {
    assert.equal(readOverrides({ name: "x" }), undefined);
    assert.equal(readOverrides({ overrides: [] }), undefined);
  });
});

describe("boundOverrideValue", () => {
  it("caps the open-ended minimum pnpm audit --fix writes", () => {
    assert.equal(
      boundOverrideValue(">=7.3.5"),
      ">=7.3.5 <8.0.0",
      "an unbounded >= let pnpm satisfy a vite 7 advisory with vite 8",
    );
  });

  it("caps a 0.x range at the next minor, where its breaking changes land", () => {
    assert.equal(boundOverrideValue(">=0.25.0"), ">=0.25.0 <0.26.0");
  });

  it("leaves a value that already has a ceiling alone", () => {
    assert.equal(boundOverrideValue(">=1.2.3 <2.0.0"), ">=1.2.3 <2.0.0");
  });

  it("leaves ranges that carry their own ceiling alone", () => {
    assert.equal(boundOverrideValue("^1.2.3"), "^1.2.3");
    assert.equal(boundOverrideValue("~1.2.3"), "~1.2.3");
    assert.equal(boundOverrideValue("1.2.3"), "1.2.3");
  });

  it("refuses to touch a disjunction, where one ceiling would be wrong", () => {
    assert.equal(boundOverrideValue(">=1.2.3 || >=2.0.0"), ">=1.2.3 || >=2.0.0");
  });

  it("leaves a value with no readable version alone", () => {
    assert.equal(boundOverrideValue(">=latest"), ">=latest");
  });
});

describe("boundOverrides", () => {
  it("bounds only what needs it and reports each change", () => {
    const { bounded, changed } = boundOverrides({
      "vite@>=7.0.0 <=7.3.4": ">=7.3.5",
      "postcss@<=8.5.22": ">=8.5.23 <9.0.0",
      "nanoid@<3.3.18": ">=3.3.18",
    });

    assert.equal(bounded["vite@>=7.0.0 <=7.3.4"], ">=7.3.5 <8.0.0");
    assert.equal(bounded["nanoid@<3.3.18"], ">=3.3.18 <4.0.0");
    assert.equal(
      bounded["postcss@<=8.5.22"],
      ">=8.5.23 <9.0.0",
      "already bounded, so left exactly as it was",
    );
    assert.equal(changed.length, 2);
  });

  it("passes non-string values through untouched", () => {
    const { bounded, changed } = boundOverrides({ weird: 42 });
    assert.equal(bounded.weird, 42);
    assert.equal(changed.length, 0);
  });
});

describe("majorCeiling", () => {
  it("returns the next major for a 1.x-and-up version", () => {
    assert.equal(majorCeiling("7.3.5"), "8.0.0");
  });

  it("returns the next minor below 1.0.0", () => {
    assert.equal(majorCeiling("0.25.0"), "0.26.0");
  });

  it("returns null for something that is not a version", () => {
    assert.equal(majorCeiling("latest"), null);
  });
});

describe("detectIndent", () => {
  it("recognises tabs so a rewrite does not reformat the manifest", () => {
    assert.equal(detectIndent('{\n\t"name": "x"\n}\n'), "\t");
  });

  it("recognises a space width", () => {
    assert.equal(detectIndent('{\n    "name": "x"\n}\n'), 4);
  });

  it("falls back to two spaces when there is nothing to read", () => {
    assert.equal(detectIndent("{}"), 2);
  });
});

describe("readSelector", () => {
  it("reads a two-sided range", () => {
    assert.deepEqual(readSelector(">=7.4.0 <=11.0.7"), {
      lower: { version: [7, 4, 0], inclusive: true },
      upper: { version: [11, 0, 7], inclusive: true },
    });
  });

  it("reads a one-sided range", () => {
    assert.deepEqual(readSelector("<8.0.0"), {
      lower: null,
      upper: { version: [8, 0, 0], inclusive: false },
    });
  });

  it("gives up on anything richer than plain comparators", () => {
    assert.equal(readSelector("^7.0.0"), null);
    assert.equal(readSelector("<7.0.0 || >=8.0.0"), null);
    assert.equal(readSelector("7.x"), null);
  });
});

describe("confineToRemedyMajor", () => {
  it("drops a remedy that only exists in the next major", () => {
    // arbxz, 2026-12-04: tar 7 under the Sanity CLI, tar 8 a rewritten API
    assert.deepEqual(confineToRemedyMajor("tar@<8.0.0", ">=8.0.0"), { drop: true });
    assert.deepEqual(
      confineToRemedyMajor("tar@>=7.5.22 <8.0.0", ">=8.0.0 <9.0.0"),
      { drop: true },
    );
  });

  it("narrows a key that spans majors to the remedy's own major", () => {
    // Keeps the fix for a tree already on tar 8, never moves tar 7 there
    assert.deepEqual(confineToRemedyMajor("tar@<8.0.2", ">=8.0.2"), {
      key: "tar@>=8.0.0 <8.0.2",
    });
    assert.deepEqual(
      confineToRemedyMajor("minimatch@>=7.4.0 <=11.0.7", ">=11.0.8"),
      { key: "minimatch@>=11.0.0 <=11.0.7" },
    );
  });

  it("counts a 0.x minor as a major", () => {
    assert.deepEqual(confineToRemedyMajor("pkg@<0.6.1", ">=0.6.1"), {
      key: "pkg@>=0.6.0 <0.6.1",
    });
    assert.deepEqual(confineToRemedyMajor("pkg@<0.6.0", ">=0.6.0"), { drop: true });
  });

  it("leaves an entry that already stays within one major", () => {
    assert.equal(confineToRemedyMajor("tar@>=7.0.0 <7.5.24", ">=7.5.24"), null);
    assert.equal(confineToRemedyMajor("tar@>=7.5.0 <7.5.24", ">=7.5.24"), null);
  });

  it("narrows an open lower end even when the installed copy is on the remedy's major", () => {
    // dompurify 3.4.18 in arbxz still gets 3.5.0; a 2.x elsewhere stays on 2
    assert.deepEqual(confineToRemedyMajor("dompurify@<3.5.0", ">=3.5.0"), {
      key: "dompurify@>=3.0.0 <3.5.0",
    });
  });

  it("leaves what it cannot read", () => {
    assert.equal(confineToRemedyMajor("tar", ">=8.0.0"), null);
    assert.equal(confineToRemedyMajor("tar@^7.0.0", ">=8.0.0"), null);
    assert.equal(confineToRemedyMajor("tar@<8.0.0", "^8.0.0"), null);
  });

  it("handles a scoped package name", () => {
    assert.deepEqual(confineToRemedyMajor("@scope/pkg@<2.0.0", ">=2.0.0"), {
      drop: true,
    });
  });
});

describe("boundOverrides with fresh entries", () => {
  it("confines only the entries the fix wrote", () => {
    const before = { "minimatch@>=7.0.0 <11.0.1": ">=11.0.1" };
    const { bounded, needsMajor } = boundOverrides(
      { ...before, "tar@<8.0.0": ">=8.0.0", "tar@<8.0.2": ">=8.0.2" },
      (key, value) => before[key as keyof typeof before] !== value,
    );

    assert.deepEqual(bounded, {
      // The user's own entry is bounded as before, never dropped or rekeyed
      "minimatch@>=7.0.0 <11.0.1": ">=11.0.1 <12.0.0",
      "tar@>=8.0.0 <8.0.2": ">=8.0.2 <9.0.0",
    });
    assert.deepEqual(needsMajor, ['tar@<8.0.0: ">=8.0.0"']);
  });

  it("keeps one entry when two narrow to the same key", () => {
    const { bounded } = boundOverrides(
      { "pkg@<2.0.1": ">=2.0.1", "pkg@>=2.0.0 <2.0.1": ">=2.0.1" },
      () => true,
    );
    assert.deepEqual(bounded, { "pkg@>=2.0.0 <2.0.1": ">=2.0.1 <3.0.0" });
  });
});

describe("boundProjectOverrides", () => {
  it("rewrites the manifest and reports what needs a major", async () => {
    const dir = tempDir();
    const before = { "tar@>=7.0.0 <7.5.24": ">=7.5.24 <8.0.0" };
    writeJson(dir, "package.json", {
      name: "app",
      pnpm: {
        overrides: {
          ...before,
          "tar@<8.0.0": ">=8.0.0",
          "dompurify@<3.5.0": ">=3.5.0",
        },
      },
    });

    const result = await boundProjectOverrides(projectInfo(dir), before);

    assert.deepEqual(JSON.parse(readFile(dir, "package.json")).pnpm.overrides, {
      "tar@>=7.0.0 <7.5.24": ">=7.5.24 <8.0.0",
      "dompurify@>=3.0.0 <3.5.0": ">=3.5.0 <4.0.0",
    });
    assert.deepEqual(result.needsMajor, ['tar@<8.0.0: ">=8.0.0"']);
  });

  it("drops nothing without knowing what came before", async () => {
    const dir = tempDir();
    writeJson(dir, "package.json", {
      name: "app",
      pnpm: { overrides: { "tar@<8.0.0": ">=8.0.0" } },
    });

    const result = await boundProjectOverrides(projectInfo(dir));

    assert.deepEqual(result.needsMajor, []);
    assert.deepEqual(JSON.parse(readFile(dir, "package.json")).pnpm.overrides, {
      "tar@<8.0.0": ">=8.0.0 <9.0.0",
    });
  });
});

describe("overrides in pnpm-workspace.yaml (pnpm 10)", () => {
  // Safety audit, 2026-12-10, replayed on a synthetic pnpm 10.10 project: with no pnpm.overrides in package.json, `pnpm
  // audit --fix` put its open-ended remedy in pnpm-workspace.yaml, where
  // depstorm neither saw nor bounded it.
  const workspace = `# layout\npackages:\n  - packages/*\n\noverrides:\n  # chosen by hand\n  semver: ^7.5.2\n  minimist@>=1.0.0 <1.2.6: '>=1.2.6'\n`;

  it("reads the block the fix wrote there", async () => {
    const dir = tempDir();
    writeJson(dir, "package.json", { name: "app" });
    writeFile(dir, "pnpm-workspace.yaml", workspace);
    assert.deepEqual(await readProjectOverrides(projectInfo(dir, { packageManager: "pnpm" })), {
      semver: "^7.5.2",
      "minimist@>=1.0.0 <1.2.6": ">=1.2.6",
    });
  });

  it("bounds the fix's entries in place and keeps the file's comments", async () => {
    const dir = tempDir();
    writeJson(dir, "package.json", { name: "app" });
    writeFile(dir, "pnpm-workspace.yaml", workspace);

    const result = await boundProjectOverrides(projectInfo(dir, { packageManager: "pnpm" }), {
      semver: "^7.5.2",
    });

    assert.deepEqual(result.changed, ['minimist@>=1.0.0 <1.2.6: ">=1.2.6" -> ">=1.2.6 <2.0.0"']);
    const written = readFile(dir, "pnpm-workspace.yaml");
    assert.match(written, /^# layout\npackages:\n {2}- packages\/\*\n\noverrides:\n {2}# chosen by hand\n {2}semver: \^7\.5\.2\n/);
    // The edited value keeps the quote style pnpm gave it.
    assert.match(written, /minimist@>=1\.0\.0 <1\.2\.6: '>=1\.2\.6 <2\.0\.0'\n$/);
    assert.deepEqual(JSON.parse(readFile(dir, "package.json")), { name: "app" });
  });
});

describe("manifests written on Windows", () => {
  it("bounds a CRLF manifest with a BOM and keeps both", async () => {
    const dir = tempDir();
    const raw = '\uFEFF{\r\n  "name": "app",\r\n  "overrides": {\r\n    "minimist@<1.2.6": ">=1.2.6"\r\n  }\r\n}\r\n';
    writeFile(dir, "package.json", raw);

    const result = await boundProjectOverrides(projectInfo(dir));

    assert.equal(result.changed.length, 1);
    assert.equal(readFile(dir, "package.json"), raw.replace('">=1.2.6"', '">=1.2.6 <2.0.0"'));
  });
});
