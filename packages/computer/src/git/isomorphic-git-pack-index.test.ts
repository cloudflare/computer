// The repository patches isomorphic-git through patch-package; see
// patches/ at the workspace root. The patch only applies to one exact
// version, so a dependency bump must fail here instead of silently
// shipping the unpatched code in the git entrypoint's bundle.
//
// deltified.pack and deltified.idx were written by `git pack-objects
// --window=50 --depth=50` for a four-commit repository; the pack holds
// three deltas. The patched indexer hashes undeltified objects during
// its first pass and inflates into exact-size buffers, so its index
// must still match git's byte for byte. The pack also holds objects
// smaller than node:zlib's minimum output chunk, which the package
// build inflates through the pako shim.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Volume, createFsFromVolume } from "memfs";
import { describe, expect, it } from "vitest";

type Git = typeof import("isomorphic-git");

const require = createRequire(import.meta.url);
const packageDir = dirname(require.resolve("isomorphic-git"));
const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string) => readFile(join(fixtures, name));

// index.cjs is required natively and loads real pako. index.js goes
// through Vite, where the config aliases pako to the node:zlib shim as
// the package build does.
const builds: [string, () => Promise<Git>][] = [
  ["index.cjs with pako", async () => require(join(packageDir, "index.cjs")) as Git],
  [
    "index.js with the pako shim",
    async () => (await import(/* @vite-ignore */ join(packageDir, "index.js"))) as Git,
  ],
];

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

describe.each(builds)("patched pack indexing in %s", (_name, load) => {
  it("writes git's own index and reads every blob back intact", async () => {
    const git = await load();
    const fs = createFsFromVolume(new Volume());
    await git.init({ fs, dir: "/repo" });
    await fs.promises.mkdir("/repo/.git/objects/pack", { recursive: true });
    await fs.promises.writeFile("/repo/.git/objects/pack/p.pack", await fixture("deltified.pack"));

    const { oids } = await git.indexPack({
      fs,
      dir: "/repo",
      filepath: ".git/objects/pack/p.pack",
    });
    const idx = await fs.promises.readFile("/repo/.git/objects/pack/p.idx");
    expect(Buffer.from(idx as Uint8Array).equals(await fixture("deltified.idx"))).toBe(true);

    let blobs = 0;
    for (const oid of oids) {
      const { type } = await git.readObject({ fs, dir: "/repo", oid, format: "content" });
      if (type !== "blob") continue;
      const { blob } = await git.readBlob({ fs, dir: "/repo", oid });
      const sha = createHash("sha1").update(`blob ${blob.byteLength}\0`).update(blob).digest("hex");
      expect(sha).toBe(oid);
      blobs++;
    }
    expect(blobs).toBeGreaterThan(0);
  });
});
