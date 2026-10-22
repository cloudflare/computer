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
      expect(source).not.toContain("entryBuffers = await Promise.all(entryBuffers)");
      expect(source).toContain("const deltaOffsets = []");
      expect(source).not.toContain("const offsetToObject = {}");
      expect(source).toContain("const oid = shasumObject(type, data)");
      expect(source).toContain("const inflator = packedObjectInflator(length)");
      expect(source).toContain("new pako.Inflate({ chunkSize: Math.max(length + 1, 64) })");
      expect(source).toContain("object = inflatePackedObject(buffer, length)");
      expect(source).not.toContain("object = Buffer.from(await inflate(buffer))");
      expect(source).toContain("new Uint8Array(object.buffer, 0, object.byteLength)");
      expect(source).toContain("p.offsetCache = {}");
      expect(source).toContain("collectedPackfile.buffer");
      expect(source).not.toContain("Buffer.from(await collect(response.packfile))");
      expect(source).toContain("streamed = await fs.supportsAppendAndRename(streamedFullpath)");
      expect(source).toContain("if (!streamed) await fs.rm(streamedFullpath)");
      expect(source).toContain(
        "target._supportsEfficientAppend = fs.supportsEfficientAppend.bind(fs)",
      );
      expect(source).toContain("await fs.write(streamedFullpath, new Uint8Array(0))");
      expect(source).toContain(
        "forAwait(response.packfile, chunk => fs.append(streamedFullpath, chunk))",
      );
      expect(source).toContain("await fs.write(fullpath, packfile)");
      expect(source).toContain("if (streamed) await fs.rm(streamedFullpath)");
      expect(source).toContain("await fs.rename(streamedFullpath, fullpath)");
      expect(source).toContain("progressPromise = forAwait(response.progress, () => {})");
      expect(source).toContain("cache[IndexCache].map.delete(");
      expect(source).toContain("await packfile.writeAndWait(line.slice(1))");
      expect(source).toContain("if (this._queue.length < 16) return");
      expect(source).toContain("const [updatedPath, updatedOid, stats] = await updateWorkingDir(");
      expect(source).not.toContain("const updateWorkingDirResults = await batchAllSettled(");
    }
  });
});
