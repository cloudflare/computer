// The repository patches isomorphic-git through patch-package; see
// patches/ at the workspace root. The patch only applies to one exact
// version, so a dependency bump must fail here instead of silently
// shipping the unpatched code in the git entrypoint's bundle.

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const packageDir = dirname(require.resolve("isomorphic-git"));

describe("isomorphic-git patch", () => {
  it("is applied to the exact supported dependency version", async () => {
    const packageJson = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
    const sources = await Promise.all(
      ["index.cjs", "index.js"].map((file) => readFile(join(packageDir, file), "utf8")),
    );

    expect(packageJson.version).toBe("1.40.8");
    for (const source of sources) {
      expect(source).toContain("static _entryToBuffer(entry)");
      expect(source).toContain("const deltaOffsets = []");
      expect(source).toContain("const MAX_INFLATE_CHUNK = 32 * 1024 * 1024");
      expect(source).toContain("const OFFSET_CACHE_BYTES = 8 * 1024 * 1024");
      expect(source).toContain("releasePackfiles(cache, packfilesBefore)");
      expect(source).toContain("await releaseIndex(cache, indexGitdir)");
      expect(source).toContain("if (key === start) break");
      expect(source).toContain("nonBlocking ? batchSize : 1");
      expect(source).toContain("if (!this._reading || this._queue.length < 16) return");
      expect(source).not.toContain("streamedFullpath");
    }
  });
});
