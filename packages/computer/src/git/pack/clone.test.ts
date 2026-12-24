// The streaming clone end to end in Node: real isomorphic-git, a real
// filesystem and packs from real Git.
//
// `git upload-pack` serves a repository with history, so the packs hold
// deltas of both kinds and of both small and large objects. Each clone
// is checked with Git itself (`fsck`, `verify-pack`, `status`) and with
// isomorphic-git, which is what reads the repository afterwards in a
// workspace. A small `largeObjectSize` makes kilobyte files "large", so
// splitting the pack and streaming large files out of it are covered
// without large fixtures. The workerd suite (tests/git-clone.test.ts)
// covers the memory a really large file takes.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import git from "isomorphic-git";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { listFiles, noise, run, uploadPack } from "../../../tests/utilities/git-upload-pack";
import { cloneWith, type IsomorphicGitClient } from "../clone";
import { isBounded, packCache } from "./cache";
import { promiseFiles } from "./files";

/**
 * A repository with five commits: a text file edited each time, a 64
 * KiB binary file edited each time (so later versions are deltas of
 * earlier ones), an executable, a symbolic link and nested directories.
 */
function makeRepository(dir: string): void {
  run(dir, "init", "-q", "-b", "main");
  fs.mkdirSync(join(dir, "src/nested"), { recursive: true });
  fs.mkdirSync(join(dir, "assets"), { recursive: true });
  for (let commit = 0; commit < 5; commit++) {
    const lines = Array.from(
      { length: 200 },
      (_, line) => `line ${line} of commit ${line < commit * 10 ? commit : 0}`,
    );
    fs.writeFileSync(join(dir, "src/nested/notes.txt"), `${lines.join("\n")}\n`);
    const binary = noise("asset", 64 * 1024);
    noise(`edit ${commit}`, 512).copy(binary, commit * 4096);
    fs.writeFileSync(join(dir, "assets/data.bin"), binary);
    fs.writeFileSync(join(dir, "assets/other.bin"), noise(`other ${commit % 2}`, 40 * 1024));
    run(dir, "add", "-A");
    run(dir, "commit", "-q", "-m", `commit ${commit}`);
    if (commit === 0) {
      fs.writeFileSync(join(dir, "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
      fs.symlinkSync("src/nested/notes.txt", join(dir, "link"));
      fs.writeFileSync(join(dir, "README.md"), "# Test\n");
    }
  }
  // Pack everything, so upload-pack reuses deltas instead of making new ones.
  run(dir, "repack", "-a", "-d", "-q", "--depth=50", "--window=50");
}

describe("cloneWith, streaming the pack to disk", () => {
  let root: string;
  let source: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "computer-pack-clone-"));
    source = join(root, "source");
    fs.mkdirSync(source);
    makeRepository(source);
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function clone(
    name: string,
    options: {
      largeObjectSize?: number;
      packSize?: number;
      paths?: string[];
      depth?: number;
    } = {},
  ) {
    const dir = join(root, name);
    fs.mkdirSync(dir);
    const http = uploadPack(source);
    await cloneWith({
      git: git as unknown as IsomorphicGitClient,
      fs,
      http,
      files: promiseFiles(fs.promises),
      url: "https://example.test/source.git",
      dir,
      cache: {},
      ...options,
    });
    return { dir, http };
  }

  function packs(dir: string): string[] {
    return fs
      .readdirSync(join(dir, ".git/objects/pack"))
      .filter((name) => name.endsWith(".pack"))
      .map((name) => join(dir, ".git/objects/pack", name));
  }

  it("keeps the received pack and writes the index Git would", async () => {
    const { dir } = await clone("plain");

    const [pack, ...others] = packs(dir);
    expect(others).toEqual([]);
    const ours = await readFile(pack.replace(/\.pack$/, ".idx"));
    const theirs = join(root, "theirs.idx");
    run(root, "index-pack", "-o", theirs, pack);
    expect(Buffer.compare(ours, await readFile(theirs))).toBe(0);
    // Nothing is left behind but the pack and its index.
    expect(fs.readdirSync(join(dir, ".git/objects/pack")).sort()).toEqual(
      [pack, pack.replace(/\.pack$/, ".idx")].map((path) => path.split("/").pop()).sort(),
    );
  });

  it("checks out the same tree as Git, with modes and links", async () => {
    const { dir } = await clone("tree");

    expect(await listFiles(dir)).toEqual(await listFiles(source));
    expect(fs.readlinkSync(join(dir, "link"))).toBe("src/nested/notes.txt");
    expect((await stat(join(dir, "run.sh"))).mode & 0o111).toBe(0o111);
    for (const path of await listFiles(source)) {
      if (path === "link") continue;
      expect(await readFile(join(dir, path))).toEqual(await readFile(join(source, path)));
      expect((await stat(join(dir, path))).mode & 0o111).toBe(
        (await stat(join(source, path))).mode & 0o111,
      );
    }
    expect(run(dir, "status", "--porcelain")).toBe("");
  });

  it("moves large blobs to packs of their own and streams them out", async () => {
    const { dir } = await clone("large", { largeObjectSize: 16 * 1024 });

    // One main pack plus one per version of each large file.
    const all = packs(dir);
    expect(all.length).toBeGreaterThan(5);
    for (const pack of all) run(dir, "verify-pack", pack.replace(/\.pack$/, ".idx"));
    expect(run(dir, "fsck", "--full", "--no-dangling")).toBe("");
    expect(run(dir, "status", "--porcelain")).toBe("");
    expect(run(dir, "rev-list", "--count", "HEAD").trim()).toBe("5");
    for (const path of await listFiles(source)) {
      if (fs.lstatSync(join(source, path)).isSymbolicLink()) continue;
      expect(await readFile(join(dir, path))).toEqual(await readFile(join(source, path)));
    }
    // No temporary or scratch files are left behind.
    expect(
      fs.readdirSync(join(dir, ".git/objects/pack")).filter((name) => name.startsWith("tmp")),
    ).toEqual([]);

    // isomorphic-git sees a clean working tree and the whole history,
    // and can read every version of the large file.
    const matrix = await git.statusMatrix({ fs, dir, cache: {} });
    expect(
      matrix.filter(([, head, workdir, stage]) => head !== 1 || workdir !== 1 || stage !== 1),
    ).toEqual([]);
    const log = await git.log({ fs, dir, cache: {} });
    expect(log).toHaveLength(5);
    for (const { oid } of log) {
      const { blob } = await git.readBlob({ fs, dir, oid, filepath: "assets/data.bin", cache: {} });
      expect(blob.byteLength).toBe(64 * 1024);
    }
  });

  it("splits the rest into packs of a bounded size", async () => {
    // The history holds about 450 KiB of objects, and the 64 KiB file's
    // versions are a chain of deltas that won't fit in one pack.
    const packSize = 100 * 1024;
    const { dir } = await clone("capped", { packSize });

    // Each pack holds no more than packSize bytes of objects, unless it
    // holds just one, and none is thin.
    const shared = packs(dir)
      .map((pack) =>
        run(dir, "verify-pack", "-v", pack.replace(/\.pack$/, ".idx"))
          .split("\n")
          .filter((line) => /^[0-9a-f]{40} (commit|tree|blob|tag) /.test(line))
          .map((line) => Number(line.split(/\s+/)[2])),
      )
      .filter((sizes) => sizes.length > 1)
      .map((sizes) => sizes.reduce((sum, size) => sum + size, 0));
    expect(shared.length).toBeGreaterThan(1);
    expect(Math.max(...shared)).toBeLessThanOrEqual(packSize);
    expect(run(dir, "fsck", "--full", "--no-dangling", "--strict")).toBe("");
    expect(run(dir, "status", "--porcelain")).toBe("");
    for (const path of await listFiles(source)) {
      if (fs.lstatSync(join(source, path)).isSymbolicLink()) continue;
      expect(await readFile(join(dir, path))).toEqual(await readFile(join(source, path)));
    }

    // isomorphic-git reads every version of every file through a cache
    // that keeps one pack loaded beyond its budget of none.
    const cache = packCache(0);
    const log = await git.log({ fs, dir, cache });
    expect(log).toHaveLength(5);
    for (const { oid } of log) {
      for (const filepath of ["src/nested/notes.txt", "assets/data.bin", "assets/other.bin"]) {
        const { blob } = await git.readBlob({ fs, dir, oid, filepath, cache });
        const expected = execFileSync("git", ["cat-file", "blob", `${oid}:${filepath}`], {
          cwd: source,
        });
        expect(Buffer.compare(Buffer.from(blob), expected)).toBe(0);
      }
    }
    expect(isBounded(cache)).toBe(true);
    const loaded = Object.getOwnPropertySymbols(cache)
      .map((key) => (cache as Record<symbol, unknown>)[key])
      .filter((value): value is Map<string, unknown> => value instanceof Map)
      .flatMap((map) => [...map.values()]);
    const indexes = await Promise.all(loaded);
    expect(
      indexes.filter((index) => (index as { pack?: unknown }).pack).length,
    ).toBeLessThanOrEqual(1);
  });

  it("overwrites nothing when the checkout fails", async () => {
    const dir = join(root, "occupied");
    fs.mkdirSync(join(dir, "assets"), { recursive: true });
    fs.writeFileSync(join(dir, "assets/data.bin"), "mine\n");
    // A file where the tree has a directory, so the checkout fails.
    fs.writeFileSync(join(dir, "src"), "in the way\n");

    await expect(
      cloneWith({
        git: git as unknown as IsomorphicGitClient,
        fs,
        http: uploadPack(source),
        files: promiseFiles(fs.promises),
        url: "https://example.test/source.git",
        dir,
        cache: {},
        largeObjectSize: 16 * 1024,
      }),
    ).rejects.toThrow(/./);
    expect(fs.readFileSync(join(dir, "assets/data.bin"), "utf8")).toBe("mine\n");
  });

  it("indexes a matching large file already there without reading it whole", async () => {
    const dir = join(root, "matching");
    fs.mkdirSync(join(dir, "assets"), { recursive: true });
    fs.copyFileSync(join(source, "assets/data.bin"), join(dir, "assets/data.bin"));
    const guarded = {
      ...fs,
      promises: {
        ...fs.promises,
        readFile: (async (path: string, options?: unknown) => {
          if (String(path).endsWith("assets/data.bin")) throw new Error("read whole");
          return fs.promises.readFile(path, options as undefined);
        }) as typeof fs.promises.readFile,
      },
    };

    await cloneWith({
      git: git as unknown as IsomorphicGitClient,
      fs: guarded,
      http: uploadPack(source),
      files: promiseFiles(fs.promises),
      url: "https://example.test/source.git",
      dir,
      cache: {},
      largeObjectSize: 16 * 1024,
    });

    expect(run(dir, "status", "--porcelain")).toBe("");
  });

  it("leaves a large file it can't write in pieces to isomorphic-git", async () => {
    const dir = join(root, "passthrough");
    const passthrough = (path: string) => path.includes("/passthrough/assets");
    const unsupported = () =>
      Object.assign(new Error("not supported in a passthrough mount"), { code: "ENOTSUP" });
    const plain = promiseFiles(fs.promises);
    const files = {
      ...plain,
      async create(path: string, mode?: number): Promise<void> {
        if (passthrough(path)) throw unsupported();
        return plain.create(path, mode);
      },
      async mkdir(path: string): Promise<void> {
        if (passthrough(path)) throw unsupported();
        return plain.mkdir(path);
      },
    };

    await cloneWith({
      git: git as unknown as IsomorphicGitClient,
      fs,
      http: uploadPack(source),
      files,
      url: "https://example.test/source.git",
      dir,
      cache: {},
      largeObjectSize: 16 * 1024,
    });

    expect(await readFile(join(dir, "assets/data.bin"))).toEqual(
      await readFile(join(source, "assets/data.bin")),
    );
    expect(run(dir, "status", "--porcelain")).toBe("");
  });

  it("streams only the large blobs the checkout's paths cover", async () => {
    const { dir } = await clone("subset", {
      largeObjectSize: 16 * 1024,
      paths: ["assets/data.bin", "README.md"],
    });

    expect(await listFiles(dir)).toEqual(["README.md", "assets/data.bin"]);
    expect(await readFile(join(dir, "assets/data.bin"))).toEqual(
      await readFile(join(source, "assets/data.bin")),
    );
    expect(run(dir, "fsck", "--full", "--no-dangling")).toBe("");
  });

  it("makes a shallow clone with large blobs", async () => {
    const { dir } = await clone("shallow", { largeObjectSize: 16 * 1024, depth: 1 });

    expect(run(dir, "rev-list", "--count", "HEAD").trim()).toBe("1");
    expect(fs.readFileSync(join(dir, ".git/shallow"), "utf8").trim()).toBe(
      run(source, "rev-parse", "HEAD").trim(),
    );
    expect(run(dir, "status", "--porcelain")).toBe("");
    expect(await readFile(join(dir, "assets/data.bin"))).toEqual(
      await readFile(join(source, "assets/data.bin")),
    );
  });
});
