import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { expandFolder, readMonitored, writeMonitored } from "../src/monitored.js";
import { cleanupTempDirs, tempDir } from "./helpers/repo.js";

after(cleanupTempDirs);

describe("expandFolder", () => {
  const home = path.resolve("/home/me");

  it("expands ~ to the home folder", () => {
    assert.equal(expandFolder("~", home), home);
    assert.equal(expandFolder("~/projects/app", home), path.join(home, "projects/app"));
  });

  it("normalises an absolute path", () => {
    const abs = path.resolve("/srv/apps/../apps/web/");
    assert.equal(expandFolder(` ${abs} `, home), path.resolve("/srv/apps/web"));
  });

  it("refuses relative paths, empty input and NUL bytes", () => {
    assert.throws(() => expandFolder("projects/app", home), /full path/);
    assert.throws(() => expandFolder("   ", home), /Enter a folder/);
    assert.throws(() => expandFolder("/tmp/a\0b", home), /not valid/);
  });
});

describe("readMonitored / writeMonitored", () => {
  it("round-trips the list with owner-only permissions", async () => {
    const file = path.join(tempDir(), "nested", "monitored.json");
    const folders = [path.resolve("/a"), path.resolve("/b")];
    await writeMonitored(file, folders);
    assert.deepEqual(await readMonitored(file), folders);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
  });

  it("treats a missing or broken file as an empty list", async () => {
    const dir = tempDir();
    assert.deepEqual(await readMonitored(path.join(dir, "none.json")), []);
    fs.writeFileSync(path.join(dir, "bad.json"), "{ nope");
    assert.deepEqual(await readMonitored(path.join(dir, "bad.json")), []);
  });

  it("drops relative paths, non-strings and duplicates from a hand-edited file", async () => {
    const file = path.join(tempDir(), "monitored.json");
    const abs = path.resolve("/a");
    fs.writeFileSync(file, JSON.stringify({ folders: [abs, "rel/path", 3, abs] }));
    assert.deepEqual(await readMonitored(file), [abs]);
  });

  it("does nothing when kept in memory only", async () => {
    await writeMonitored(null, ["/x"]);
    assert.deepEqual(await readMonitored(null), []);
  });
});
