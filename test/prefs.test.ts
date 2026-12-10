import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readPrefs, writePrefs } from "../src/prefs.js";
import { cleanupTempDirs, tempDir, writeFile } from "./helpers/repo.js";

after(cleanupTempDirs);

describe("prefs", () => {
  it("defaults to the system theme with no file, or a broken one", async () => {
    assert.deepEqual(await readPrefs(null), { theme: "system" });
    assert.deepEqual(await readPrefs(path.join(tempDir(), "none.json")), { theme: "system" });
    const dir = tempDir();
    writeFile(dir, "prefs.json", "{not json");
    assert.deepEqual(await readPrefs(path.join(dir, "prefs.json")), { theme: "system" });
  });

  it("ignores a theme it does not know", async () => {
    const dir = tempDir();
    writeFile(dir, "prefs.json", '{"theme":"sepia"}');
    assert.deepEqual(await readPrefs(path.join(dir, "prefs.json")), { theme: "system" });
  });

  it("round-trips, creating the folder", async () => {
    const file = path.join(tempDir(), "nested", "prefs.json");
    await writePrefs(file, { theme: "dark" });
    assert.deepEqual(await readPrefs(file), { theme: "dark" });
  });
});
