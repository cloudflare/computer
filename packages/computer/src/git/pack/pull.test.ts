// Streaming fetch and pull into an existing clone, in Node: real
// isomorphic-git, a real filesystem and thin packs from real Git.
//
// A clone of the first commits, then new commits upstream that edit a
// text file and a "large" binary file (a small `largeObjectSize` makes
// kilobytes large). The fetch asks for a thin pack, so the new versions
// arrive as deltas of the versions the clone already has, and each
// result is checked with Git itself and with isomorphic-git.

import * as fs from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import git from "isomorphic-git";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { listFiles, noise, run, uploadPack } from "../../../tests/utilities/git-upload-pack";
import { promiseFiles } from "../../../tests/utilities/promise-files";
import { cloneWith, type IsomorphicGitClient } from "../clone";
import { fetchWith, type IsomorphicGitNetworkClient, pullWith } from "../network";
import type { PackFiles } from "./files";

const LARGE = 16 * 1024;
const files = promiseFiles(fs.promises);
const author = { name: "Test", email: "test@example.test" };

function commit(dir: string, edit: number): void {
  const lines = Array.from({ length: 300 }, (_, line) => `line ${line}`);
  for (let at = 0; at <= edit; at++) lines[at * 20] = `edit ${at}`;
  fs.writeFileSync(join(dir, "notes.txt"), `${lines.join("\n")}\n`);
  const binary = noise("asset", 64 * 1024);
  for (let at = 0; at <= edit; at++) noise(`edit ${at}`, 256).copy(binary, at * 4096);
  fs.writeFileSync(join(dir, "data.bin"), binary);
  run(dir, "add", "-A");
  run(dir, "commit", "-q", "-m", `edit ${edit}`);
}

function packs(dir: string): string[] {
  return fs
    .readdirSync(join(dir, ".git/objects/pack"))
    .filter((name) => name.endsWith(".pack"))
    .map((name) => join(dir, ".git/objects/pack", name));
}

describe("fetch and pull, streaming a thin pack to disk", () => {
  let root: string;
  let source: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "computer-pack-pull-"));
    source = join(root, "source");
    fs.mkdirSync(source);
    run(source, "init", "-q", "-b", "main");
    for (const edit of [0, 1, 2]) commit(source, edit);
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Clone the source, then add two commits to a copy of it, upstream. */
  async function cloneThenAdvance(name: string): Promise<{ dir: string; upstream: string }> {
    const dir = join(root, name);
    fs.mkdirSync(dir);
    await cloneWith({
      git: git as unknown as IsomorphicGitClient,
      fs,
      http: uploadPack(source),
      files,
      url: "https://example.test/source.git",
      dir,
      cache: {},
      largeObjectSize: LARGE,
    });
    const upstream = join(root, `${name}-upstream`);
    run(root, "clone", "-q", source, upstream);
    for (const edit of [3, 4]) commit(upstream, edit);
    run(upstream, "repack", "-a", "-d", "-q");
    return { dir, upstream };
  }

  function check(dir: string): void {
    for (const pack of packs(dir)) run(dir, "verify-pack", pack.replace(/\.pack$/, ".idx"));
    expect(run(dir, "fsck", "--full", "--strict", "--no-dangling")).toBe("");
    expect(
      fs.readdirSync(join(dir, ".git/objects/pack")).filter((name) => name.startsWith("tmp")),
    ).toEqual([]);
  }

  /** `files`, noting where each rename puts a file. */
  function watching(): { watched: PackFiles; renamed: string[] } {
    const renamed: string[] = [];
    const watched = {
      ...files,
      async rename(from: string, to: string): Promise<void> {
        renamed.push(to);
        return files.rename(from, to);
      },
    };
    return { watched, renamed };
  }

  it("fetches a thin pack and stores it as complete packs", async () => {
    const { dir, upstream } = await cloneThenAdvance("fetch");
    const http = uploadPack(upstream);

    const result = await fetchWith({
      git: git as unknown as IsomorphicGitNetworkClient,
      fs,
      http,
      files,
      dir,
      remote: "origin",
      ref: "main",
      cache: {},
      largeObjectSize: LARGE,
    });

    expect(http.requests).toHaveLength(1);
    expect(http.requests[0]).toMatch(/^[0-9a-f]{4}want [0-9a-f]{40} .*\bthin-pack\b/);
    expect(http.requests[0]).toMatch(/have [0-9a-f]{40}/);
    expect(result.fetchHead).toBe(run(upstream, "rev-parse", "HEAD").trim());
    expect(run(dir, "rev-parse", "refs/remotes/origin/main").trim()).toBe(result.fetchHead);
    check(dir);
    // Every object upstream is here now.
    expect(run(dir, "rev-list", "--objects", "--count", "refs/remotes/origin/main").trim()).toBe(
      run(upstream, "rev-list", "--objects", "--count", "HEAD").trim(),
    );
  });

  it("pulls, streaming the large file it changed into the working tree", async () => {
    const { dir, upstream } = await cloneThenAdvance("pull");
    const http = uploadPack(upstream);
    const { watched, renamed } = watching();

    await pullWith({
      git: git as unknown as IsomorphicGitNetworkClient,
      fs,
      http,
      files: watched,
      dir,
      remote: "origin",
      ref: "main",
      author,
      cache: {},
      largeObjectSize: LARGE,
    });

    expect(http.requests[0]).toMatch(/\bthin-pack\b/);
    expect(renamed).toContain(join(dir, "data.bin"));
    expect(run(dir, "rev-parse", "HEAD").trim()).toBe(run(upstream, "rev-parse", "HEAD").trim());
    check(dir);
    expect(run(dir, "status", "--porcelain")).toBe("");
    expect(await listFiles(dir)).toEqual(await listFiles(upstream));
    for (const path of await listFiles(upstream)) {
      expect(await readFile(join(dir, path))).toEqual(await readFile(join(upstream, path)));
    }
    const blob = run(dir, "rev-parse", "HEAD:data.bin").trim();
    const holding = packs(dir)
      .map((pack) =>
        run(dir, "verify-pack", "-v", pack.replace(/\.pack$/, ".idx"))
          .split("\n")
          .filter((line) => /^[0-9a-f]{40} /.test(line)),
      )
      .filter((objects) => objects.some((line) => line.startsWith(blob)));
    expect(holding).toHaveLength(1);
    expect(holding[0].every((line) => / blob /.test(line))).toBe(true);
    const matrix = await git.statusMatrix({ fs, dir, cache: {} });
    expect(
      matrix.filter(([, head, workdir, stage]) => head !== 1 || workdir !== 1 || stage !== 1),
    ).toEqual([]);
  });

  it("leaves a large file changed in the working tree for isomorphic-git to refuse", async () => {
    const { dir, upstream } = await cloneThenAdvance("pull-dirty");
    await writeFile(join(dir, "data.bin"), "changed here\n");

    await expect(
      pullWith({
        git: git as unknown as IsomorphicGitNetworkClient,
        fs,
        http: uploadPack(upstream),
        files,
        dir,
        remote: "origin",
        ref: "main",
        author,
        cache: {},
        largeObjectSize: LARGE,
      }),
    ).rejects.toThrow(/conflict|overwritten|Checkout/i);
    expect(await readFile(join(dir, "data.bin"), "utf8")).toBe("changed here\n");
  });

  for (const moved of [false, true]) {
    it(`streams the large file when a pull is retried after a refused checkout${moved ? ", upstream having moved on" : ""}`, async () => {
      const { dir, upstream } = await cloneThenAdvance(`pull-retry-${moved}`);
      const { watched, renamed } = watching();
      const deps = {
        git: git as unknown as IsomorphicGitNetworkClient,
        fs,
        files: watched,
        dir,
        remote: "origin",
        ref: "main",
        author,
        cache: {},
        largeObjectSize: LARGE,
      };
      const notes = await readFile(join(dir, "notes.txt"), "utf8");
      await writeFile(join(dir, "notes.txt"), "edited here\n");
      await expect(pullWith({ ...deps, http: uploadPack(upstream) })).rejects.toThrow(
        /conflict|overwritten|Checkout/i,
      );
      expect(renamed).not.toContain(join(dir, "data.bin"));
      await writeFile(join(dir, "notes.txt"), notes);
      if (moved) {
        fs.writeFileSync(join(upstream, "other.txt"), "another change\n");
        run(upstream, "add", "-A");
        run(upstream, "commit", "-q", "-m", "elsewhere");
      }

      await pullWith({ ...deps, cache: {}, http: uploadPack(upstream) });

      expect(renamed).toContain(join(dir, "data.bin"));
      check(dir);
      expect(run(dir, "status", "--porcelain")).toBe("");
      expect(await listFiles(dir)).toEqual(await listFiles(upstream));
      expect(await readFile(join(dir, "data.bin"))).toEqual(
        await readFile(join(upstream, "data.bin")),
      );
    });
  }

  it("keeps the old file when streaming the new one fails, and a retry finishes it", async () => {
    const { dir, upstream } = await cloneThenAdvance("pull-interrupted");
    const old = await readFile(join(dir, "data.bin"));
    const failing = {
      ...files,
      async write(path: string, bytes: Uint8Array, position: number): Promise<void> {
        if (path.includes("/.data.bin.")) throw new Error("disk full");
        return files.write(path, bytes, position);
      },
    };
    const deps = {
      git: git as unknown as IsomorphicGitNetworkClient,
      fs,
      dir,
      remote: "origin",
      ref: "main",
      author,
      largeObjectSize: LARGE,
    };

    await expect(
      pullWith({ ...deps, files: failing, cache: {}, http: uploadPack(upstream) }),
    ).rejects.toThrow("disk full");
    expect(await readFile(join(dir, "data.bin"))).toEqual(old);
    expect(fs.readdirSync(dir).filter((name) => name.includes(".tmp"))).toEqual([]);

    await pullWith({ ...deps, files, cache: {}, http: uploadPack(upstream) });

    check(dir);
    expect(run(dir, "status", "--porcelain")).toBe("");
    expect(await readFile(join(dir, "data.bin"))).toEqual(
      await readFile(join(upstream, "data.bin")),
    );
  });

  it("pulls large files an earlier fetch brought", async () => {
    const { dir, upstream } = await cloneThenAdvance("fetch-then-pull");
    const { watched, renamed } = watching();
    const deps = {
      git: git as unknown as IsomorphicGitNetworkClient,
      fs,
      files: watched,
      dir,
      remote: "origin",
      ref: "main",
      cache: {},
      largeObjectSize: LARGE,
    };
    await fetchWith({ ...deps, http: uploadPack(upstream) });

    await pullWith({ ...deps, http: uploadPack(upstream), author });

    expect(renamed).toContain(join(dir, "data.bin"));
    check(dir);
    expect(run(dir, "status", "--porcelain")).toBe("");
    expect(await readFile(join(dir, "data.bin"))).toEqual(
      await readFile(join(upstream, "data.bin")),
    );
  });

  it("never writes a large file through a link the pull replaces", async () => {
    const outside = join(root, "outside.txt");
    await writeFile(outside, "keep me\n");
    const linked = join(root, "linked");
    fs.mkdirSync(linked);
    run(linked, "init", "-q", "-b", "main");
    fs.symlinkSync(outside, join(linked, "data.bin"));
    run(linked, "add", "-A");
    run(linked, "commit", "-q", "-m", "a link");
    const dir = join(root, "linked-clone");
    fs.mkdirSync(dir);
    await cloneWith({
      git: git as unknown as IsomorphicGitClient,
      fs,
      http: uploadPack(linked),
      files,
      url: "https://example.test/linked.git",
      dir,
      cache: {},
      largeObjectSize: LARGE,
    });
    expect(fs.lstatSync(join(dir, "data.bin")).isSymbolicLink()).toBe(true);
    // Upstream, the link becomes a large file.
    fs.unlinkSync(join(linked, "data.bin"));
    fs.writeFileSync(join(linked, "data.bin"), noise("replaces the link", 64 * 1024));
    run(linked, "add", "-A");
    run(linked, "commit", "-q", "-m", "a large file");

    await pullWith({
      git: git as unknown as IsomorphicGitNetworkClient,
      fs,
      http: uploadPack(linked),
      files,
      dir,
      remote: "origin",
      ref: "main",
      author,
      cache: {},
      largeObjectSize: LARGE,
    });

    expect(await readFile(outside, "utf8")).toBe("keep me\n");
    expect(fs.lstatSync(join(dir, "data.bin")).isFile()).toBe(true);
    expect(await readFile(join(dir, "data.bin"))).toEqual(await readFile(join(linked, "data.bin")));
  });

  it("streams a large file that a refused pull added, when the pull is retried", async () => {
    const { dir, upstream } = await cloneThenAdvance("pull-retry-added");
    fs.writeFileSync(join(upstream, "added.bin"), noise("added", 64 * 1024));
    run(upstream, "add", "-A");
    run(upstream, "commit", "-q", "-m", "a new large file");
    const { watched, renamed } = watching();
    const deps = {
      git: git as unknown as IsomorphicGitNetworkClient,
      fs,
      files: watched,
      dir,
      remote: "origin",
      ref: "main",
      author,
      largeObjectSize: LARGE,
    };
    const head = run(dir, "rev-parse", "HEAD").trim();
    const notes = await readFile(join(dir, "notes.txt"), "utf8");
    await writeFile(join(dir, "notes.txt"), "edited here\n");
    await expect(pullWith({ ...deps, cache: {}, http: uploadPack(upstream) })).rejects.toThrow(
      /conflict|overwritten|Checkout/i,
    );
    expect(run(dir, "rev-parse", "HEAD").trim()).toBe(head);
    expect(fs.existsSync(join(dir, "added.bin"))).toBe(false);
    await writeFile(join(dir, "notes.txt"), notes);

    await pullWith({ ...deps, cache: {}, http: uploadPack(upstream) });

    expect(renamed).toContain(join(dir, "added.bin"));
    check(dir);
    expect(run(dir, "status", "--porcelain")).toBe("");
    expect(await readFile(join(dir, "added.bin"))).toEqual(
      await readFile(join(upstream, "added.bin")),
    );
  });

  // isomorphic-git's own checkout can't yet replace a file with a
  // directory, even of small files, so the pull still fails there.
  it("leaves a large file in a directory that was a file to isomorphic-git, and the branch as it was", async () => {
    const changing = join(root, "changing");
    fs.mkdirSync(changing);
    run(changing, "init", "-q", "-b", "main");
    fs.writeFileSync(join(changing, "a"), "a file\n");
    run(changing, "add", "-A");
    run(changing, "commit", "-q", "-m", "a file");
    const dir = join(root, "changing-clone");
    fs.mkdirSync(dir);
    await cloneWith({
      git: git as unknown as IsomorphicGitClient,
      fs,
      http: uploadPack(changing),
      files,
      url: "https://example.test/changing.git",
      dir,
      cache: {},
      largeObjectSize: LARGE,
    });
    fs.unlinkSync(join(changing, "a"));
    fs.mkdirSync(join(changing, "a"));
    fs.writeFileSync(join(changing, "a/big.bin"), noise("in a directory", 64 * 1024));
    run(changing, "add", "-A");
    run(changing, "commit", "-q", "-m", "a directory");

    const head = run(dir, "rev-parse", "HEAD").trim();
    const { watched, renamed } = watching();

    const failure = await pullWith({
      git: git as unknown as IsomorphicGitNetworkClient,
      fs,
      http: uploadPack(changing),
      files: watched,
      dir,
      remote: "origin",
      ref: "main",
      author,
      cache: {},
      largeObjectSize: LARGE,
    }).catch((error: Error) => error);

    expect((failure as Error & { cause?: { caller?: string } }).cause?.caller).toBe("git.checkout");
    expect(renamed.filter((path) => !path.includes("/.git/"))).toEqual([]);
    expect(run(dir, "rev-parse", "HEAD").trim()).toBe(head);
    check(dir);
  });

  it("adds each pull's new version of a large file to the pack that holds the old one", async () => {
    const growing = join(root, "growing");
    run(root, "clone", "-q", source, growing);
    const dir = join(root, "growing-clone");
    fs.mkdirSync(dir);
    await cloneWith({
      git: git as unknown as IsomorphicGitClient,
      fs,
      http: uploadPack(growing),
      files,
      url: "https://example.test/growing.git",
      dir,
      cache: {},
      largeObjectSize: LARGE,
    });
    const largePacks = () =>
      packs(dir).filter((pack) =>
        run(dir, "verify-pack", "-v", pack.replace(/\.pack$/, ".idx"))
          .split("\n")
          .filter((line) => /^[0-9a-f]{40} /.test(line))
          .every((line) => / blob /.test(line)),
      );
    const before = largePacks();
    expect(before).toHaveLength(1);
    const wholeSize = fs.statSync(before[0]).size;

    for (const edit of [3, 4, 5, 6]) {
      commit(growing, edit);
      const { watched, renamed } = watching();
      await pullWith({
        git: git as unknown as IsomorphicGitNetworkClient,
        fs,
        http: uploadPack(growing),
        files: watched,
        dir,
        remote: "origin",
        ref: "main",
        author,
        cache: {},
        largeObjectSize: LARGE,
      });
      expect(renamed).toContain(join(dir, "data.bin"));
      check(dir);
      expect(run(dir, "status", "--porcelain")).toBe("");
      expect(await readFile(join(dir, "data.bin"))).toEqual(
        await readFile(join(growing, "data.bin")),
      );
    }

    const after = largePacks();
    expect(after).toHaveLength(1);
    expect(after[0]).not.toBe(before[0]);
    // Stored whole, each version would add 64 KiB.
    expect(fs.statSync(after[0]).size).toBeLessThan(wholeSize + 16 * 1024);
    const versions = run(dir, "verify-pack", "-v", after[0].replace(/\.pack$/, ".idx"))
      .split("\n")
      .filter((line) => / blob /.test(line));
    expect(versions).toHaveLength(7);
  });
});
