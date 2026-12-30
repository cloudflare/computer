// `storePack` against packs Git made, checked with Git.
//
// The clone tests (./clone.test.ts) cover the packs `upload-pack`
// sends a clone: deltas that name their base by offset. These cover
// what they don't: deltas that name their base by object ID, a small
// object rebuilt from a large one, and packs that can't be stored.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { promiseFiles } from "../../../tests/utilities/promise-files";
import { largeBlobsOnDisk, LocalObjects } from "./local";
import { type LargeBlob, storePack } from "./store";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: tmpdir(),
};

function git(cwd: string, args: string[], input?: string | Buffer): Buffer {
  return execFileSync("git", args, { cwd, env: ENV, input, maxBuffer: 1 << 26 });
}

function noise(seed: string, size: number): Buffer {
  const out = Buffer.alloc(size);
  let block = createHash("sha256").update(seed).digest();
  for (let at = 0; at < size; at += block.length) {
    block.copy(out, at);
    block = createHash("sha256").update(block).digest();
  }
  return out;
}

describe("storePack", () => {
  let root: string;
  let source: string;
  const files = promiseFiles(fs.promises);

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "computer-store-pack-"));
    source = join(root, "source");
    fs.mkdirSync(source);
    git(source, ["init", "-q", "-b", "main"]);
    // A 48 KiB file, then the same file cut to its first 8 KiB, so the
    // small version is likely a delta of the large one, then a version
    // that grows again.
    const full = noise("big", 48 * 1024);
    for (const [message, bytes] of [
      ["full", full],
      ["cut", full.subarray(0, 8 * 1024)],
      ["grown", Buffer.concat([full, noise("more", 1024)])],
    ] as const) {
      fs.writeFileSync(join(source, "file.bin"), bytes);
      fs.writeFileSync(join(source, "notes.txt"), `${message}\n`.repeat(100));
      git(source, ["add", "-A"]);
      git(source, ["commit", "-q", "-m", message]);
    }
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** A fresh repository to store `pack` in, with the pack at a temporary path. */
  function target(name: string, pack: Buffer): { gitdir: string; path: string } {
    const dir = join(root, name);
    git(root, ["init", "-q", "--bare", dir]);
    const path = join(dir, "objects/pack/tmp_pack_received");
    fs.writeFileSync(path, pack);
    return { gitdir: dir, path };
  }

  function objects(gitdir: string): string {
    const list = git(gitdir, ["cat-file", "--batch-all-objects", "--batch-check"]).toString();
    return list.split("\n").sort().join("\n");
  }

  function refDeltaPack(): Buffer {
    const revs = git(source, ["rev-list", "--objects", "--all"]);
    return git(source, ["pack-objects", "--stdout", "--window=50", "--depth=50"], revs);
  }

  it("indexes deltas that name their base by object ID, as Git does", async () => {
    const { gitdir, path } = target("by-name", refDeltaPack());

    const { packs, large } = await storePack({ files, gitdir, path });

    expect(large.size).toBe(0);
    expect(packs).toHaveLength(1);
    const theirs = join(root, "by-name.idx");
    git(root, ["index-pack", "-o", theirs, packs[0]]);
    expect(fs.readFileSync(packs[0].replace(/\.pack$/, ".idx"))).toEqual(fs.readFileSync(theirs));
    expect(objects(gitdir)).toBe(objects(join(source, ".git")));
  });

  it("splits out large blobs, whatever the deltas between them", async () => {
    const { gitdir, path } = target("split", refDeltaPack());

    const { packs, large } = await storePack({ files, gitdir, path, largeObjectSize: 16 * 1024 });

    // The 48 KiB and 49 KiB versions are large; the 8 KiB one isn't.
    expect([...large.values()].map((blob) => blob.size).sort()).toEqual([48 * 1024, 49 * 1024]);
    // One bounded pack, and one large-object pack holding both versions.
    expect(packs).toHaveLength(2);
    for (const pack of packs) git(gitdir, ["verify-pack", pack.replace(/\.pack$/, ".idx")]);
    expect(git(gitdir, ["fsck", "--full", "--no-dangling"]).toString()).toBe("");
    expect(objects(gitdir)).toBe(objects(join(source, ".git")));
    expect(
      fs.readdirSync(join(gitdir, "objects/pack")).filter((name) => name.startsWith("tmp")),
    ).toEqual([]);
  });

  it("rebuilds large objects in pieces while keeping only a little in memory", async () => {
    const { gitdir, path } = target("tiny-cache", refDeltaPack());

    await storePack({ files, gitdir, path, largeObjectSize: 1024, cacheBytes: 2048 });

    expect(git(gitdir, ["fsck", "--full", "--no-dangling"]).toString()).toBe("");
    expect(objects(gitdir)).toBe(objects(join(source, ".git")));
  });

  /**
   * A repository whose history edits a text file and a binary file four
   * times, and a thin pack of its last commit: its blobs are deltas of
   * the versions before, which the pack leaves out.
   */
  function thinFixture(): { edits: string; thin: Buffer; head: string } {
    const edits = join(root, "edits");
    if (!fs.existsSync(edits)) {
      fs.mkdirSync(edits);
      git(edits, ["init", "-q", "-b", "main"]);
      const lines = Array.from({ length: 400 }, (_, line) => `line ${line}`);
      const binary = noise("thin", 64 * 1024);
      for (const edit of [0, 1, 2, 3]) {
        lines[100 * edit] = `edit ${edit}`;
        fs.writeFileSync(join(edits, "lines.txt"), lines.join("\n"));
        noise(`edit ${edit}`, 256).copy(binary, edit * 8192);
        fs.writeFileSync(join(edits, "data.bin"), binary);
        git(edits, ["add", "-A"]);
        git(edits, ["commit", "-q", "-m", `edit ${edit}`]);
      }
      git(edits, ["branch", "base", "HEAD~1"]);
      // Deltas against deltas, for a base that is itself a delta.
      git(edits, ["repack", "-a", "-d", "-q", "--depth=50", "--window=50"]);
    }
    const thin = git(edits, ["pack-objects", "--stdout", "--thin", "--revs"], "HEAD\n^HEAD~1\n");
    const head = git(edits, ["rev-parse", "HEAD"]).toString().trim();
    return { edits, thin, head };
  }

  /** A repository holding the fixture's history up to HEAD~1, loose or packed. */
  function haves(name: string, edits: string, packed: boolean): string {
    const dir = join(root, name);
    git(root, ["init", "-q", "--bare", dir]);
    git(dir, [
      "-c",
      `fetch.unpackLimit=${packed ? 1 : 1000}`,
      "fetch",
      "-q",
      edits,
      "base:refs/heads/main",
    ]);
    return dir;
  }

  for (const packed of [false, true]) {
    for (const largeObjectSize of [undefined, 1024]) {
      const where = packed ? "a pack" : "loose objects";
      const how = largeObjectSize ? "streaming the large ones" : "in memory";
      it(`fills in a thin pack from ${where}, ${how}, as index-pack --fix-thin does`, async () => {
        const { edits, thin, head } = thinFixture();
        const gitdir = haves(`thin-${packed}-${largeObjectSize}`, edits, packed);
        // The thin pack really is thin: Git won't index it as it is.
        expect(thin.length).toBeGreaterThan(0);
        const path = join(gitdir, "objects/pack/tmp_pack_received");
        fs.writeFileSync(path, thin);
        expect(() => git(root, ["index-pack", "-o", join(root, "thin.idx"), path])).toThrow(
          /Command failed/,
        );

        const { packs } = await storePack({ files, gitdir, path, largeObjectSize });

        // Every pack is complete on its own: Git verifies each alone.
        for (const pack of packs) git(gitdir, ["verify-pack", pack.replace(/\.pack$/, ".idx")]);
        git(gitdir, ["update-ref", "refs/heads/main", head]);
        expect(git(gitdir, ["fsck", "--full", "--strict", "--no-dangling"]).toString()).toBe("");
        expect(objects(gitdir)).toBe(objects(join(edits, ".git")));
        expect(
          fs.readdirSync(join(gitdir, "objects/pack")).filter((name) => name.startsWith("tmp")),
        ).toEqual([]);
      });
    }
  }

  it("refuses a thin pack whose bases the repository doesn't hold", async () => {
    const { thin } = thinFixture();
    const { gitdir, path } = target("thin-empty", thin);

    await expect(storePack({ files, gitdir, path })).rejects.toThrow(
      /neither it nor the repository holds/,
    );
  });

  it("refuses a pack that claims more objects than it can hold, before sizing anything by it", async () => {
    const header = Buffer.from("5041434b00000002ffffffff", "hex");
    const body = Buffer.concat([header, Buffer.alloc(40)]);
    const { gitdir, path } = target("huge-count", body);

    await expect(storePack({ files, gitdir, path })).rejects.toThrow(/claims more objects/);
  });

  it("removes what it wrote when writing fails part way", async () => {
    const { gitdir, path } = target("fails", refDeltaPack());
    let writes = 0;
    const failing = {
      ...files,
      async write(file: string, bytes: Uint8Array, position: number): Promise<void> {
        // Fail once a pack is in place.
        if (file.endsWith(".idx") && ++writes > 1) throw new Error("disk full");
        return files.write(file, bytes, position);
      },
    };

    await expect(
      storePack({ files: failing, gitdir, path, largeObjectSize: 1024, packSize: 4096 }),
    ).rejects.toThrow("disk full");
    expect(fs.readdirSync(join(gitdir, "objects/pack"))).toEqual(["tmp_pack_received"]);
  });

  it("keeps the packs it already had when storing the same objects again fails", async () => {
    const { gitdir, path } = target("kept", refDeltaPack());
    const options = { files, gitdir, path, largeObjectSize: 1024, packSize: 4096 };
    const { packs } = await storePack(options);
    expect(packs.length).toBeGreaterThan(1);
    // Count the writes a second store makes, to fail on its last one.
    fs.writeFileSync(path, refDeltaPack());
    let total = 0;
    await storePack({
      ...options,
      files: {
        ...files,
        async write(file: string, bytes: Uint8Array, position: number): Promise<void> {
          if (file.includes("/tmp_pack_") && !file.endsWith("received")) total++;
          return files.write(file, bytes, position);
        },
      },
    });
    fs.writeFileSync(path, refDeltaPack());
    let writes = 0;
    const failing = {
      ...files,
      async write(file: string, bytes: Uint8Array, position: number): Promise<void> {
        if (file.includes("/tmp_pack_") && !file.endsWith("received") && ++writes >= total) {
          throw new Error("disk full");
        }
        return files.write(file, bytes, position);
      },
    };

    await expect(storePack({ ...options, files: failing })).rejects.toThrow("disk full");
    for (const pack of packs) {
      expect(fs.existsSync(pack)).toBe(true);
      expect(fs.statSync(pack.replace(/\.pack$/, ".idx")).size).toBeGreaterThan(0);
    }
    expect(git(gitdir, ["cat-file", "--batch-all-objects", "--batch-check"]).toString()).toBe(
      git(join(source, ".git"), ["cat-file", "--batch-all-objects", "--batch-check"]).toString(),
    );
  });

  for (const [what, matches] of [
    ["an index", (file: string) => file.endsWith(".idx")],
    ["a scratch copy", (file: string) => file.includes("/tmp_object_")],
  ] as const) {
    it(`leaves no pack or scratch file behind when writing ${what} fails`, async () => {
      const { gitdir, path } = target(`fails-${what.split(" ").pop()}`, refDeltaPack());
      const failing = {
        ...files,
        async write(file: string, bytes: Uint8Array, position: number): Promise<void> {
          if (matches(file)) throw new Error("disk full");
          return files.write(file, bytes, position);
        },
      };

      await expect(
        storePack({ files: failing, gitdir, path, largeObjectSize: 1024, packSize: 4096 }),
      ).rejects.toThrow("disk full");
      expect(fs.readdirSync(join(gitdir, "objects/pack"))).toEqual(["tmp_pack_received"]);
    });
  }

  it("keeps few scratch copies along a long chain of large deltas", async () => {
    const chain = join(root, "chain");
    fs.mkdirSync(chain);
    git(chain, ["init", "-q", "-b", "main"]);
    const binary = noise("chain", 64 * 1024);
    for (let edit = 0; edit < 8; edit++) {
      noise(`chain ${edit}`, 256).copy(binary, edit * 4096);
      fs.writeFileSync(join(chain, "data.bin"), binary);
      git(chain, ["add", "-A"]);
      git(chain, ["commit", "-q", "-m", `edit ${edit}`]);
    }
    const revs = git(chain, ["rev-list", "--objects", "--all"]);
    const pack = git(chain, ["pack-objects", "--stdout", "--window=50", "--depth=50"], revs);
    const { gitdir, path } = target("chain-store", pack);
    const live = new Set<string>();
    let peak = 0;
    let made = 0;
    const counting = {
      ...files,
      async create(file: string, mode?: number): Promise<void> {
        await files.create(file, mode);
        if (file.includes("/tmp_object_")) {
          live.add(file);
          made++;
          peak = Math.max(peak, live.size);
        }
      },
      async remove(file: string): Promise<void> {
        live.delete(file);
        return files.remove(file);
      },
    };

    const { large } = await storePack({ files: counting, gitdir, path, largeObjectSize: 1024 });

    expect(large.size).toBe(8);
    // Each large base is copied out once, and only while its deltas are rebuilt.
    expect(made).toBeLessThanOrEqual(7);
    expect(peak).toBeLessThanOrEqual(2);
    expect(git(gitdir, ["fsck", "--full", "--no-dangling"]).toString()).toBe("");
  });

  it("rewrites an index an interrupted store left incomplete", async () => {
    const { gitdir, path } = target("interrupted", refDeltaPack());
    const options = { files, gitdir, path, largeObjectSize: 1024, packSize: 4096 };
    const { packs } = await storePack(options);
    const idx = packs[0].replace(/\.pack$/, ".idx");
    const whole = fs.readFileSync(idx);
    fs.writeFileSync(idx, whole.subarray(0, 100));
    fs.writeFileSync(path, refDeltaPack());

    await storePack(options);

    expect(fs.readFileSync(idx)).toEqual(whole);
    expect(git(gitdir, ["fsck", "--full", "--no-dangling"]).toString()).toBe("");
  });

  it("indexes entries over a mebibyte as Git does", async () => {
    const big = join(root, "big");
    fs.mkdirSync(big);
    git(big, ["init", "-q", "-b", "main"]);
    const binary = noise("big", 3 * 1024 * 1024);
    fs.writeFileSync(join(big, "data.bin"), binary);
    git(big, ["add", "-A"]);
    git(big, ["commit", "-q", "-m", "one"]);
    // A large delta: 1.25 MiB replaced, so the delta itself holds over a
    // mebibyte of new bytes, and is still under half the blob, as Git
    // requires to keep it.
    noise("big again", 1280 * 1024).copy(binary, 1024 * 1024);
    fs.writeFileSync(join(big, "data.bin"), binary);
    git(big, ["commit", "-q", "-am", "two"]);
    const revs = git(big, ["rev-list", "--objects", "--all"]);
    const pack = git(big, ["pack-objects", "--stdout", "--window=10", "--depth=10"], revs);
    const { gitdir, path } = target("big-store", pack);

    // Large enough that both versions stay in the received pack as they came.
    const { packs } = await storePack({
      files,
      gitdir,
      path,
      largeObjectSize: 64 * 1024 * 1024,
      packSize: 64 * 1024 * 1024,
    });

    expect(packs).toHaveLength(1);
    const ours = fs.readFileSync(packs[0].replace(/\.pack$/, ".idx"));
    const copy = join(root, "big-copy.pack");
    fs.copyFileSync(packs[0], copy);
    git(root, ["index-pack", "-o", join(root, "big-copy.idx"), copy]);
    expect(ours).toEqual(fs.readFileSync(join(root, "big-copy.idx")));
    expect(
      git(gitdir, ["verify-pack", "-v", packs[0].replace(/\.pack$/, ".idx")]).toString(),
    ).toMatch(/chain length = 1: 1 object/);
    expect(git(gitdir, ["fsck", "--full", "--strict", "--no-dangling"]).toString()).toBe("");
  });

  /** Eight versions of a 64 KiB file, each a small edit of the one before. */
  function versionsPack(): Buffer {
    const versions = join(root, "versions");
    if (!fs.existsSync(versions)) {
      fs.mkdirSync(versions);
      git(versions, ["init", "-q", "-b", "main"]);
      const binary = noise("versions", 64 * 1024);
      for (let edit = 0; edit < 8; edit++) {
        noise(`version ${edit}`, 256).copy(binary, edit * 4096);
        fs.writeFileSync(join(versions, "data.bin"), binary);
        git(versions, ["add", "-A"]);
        git(versions, ["commit", "-q", "-m", `version ${edit}`]);
      }
    }
    const revs = git(versions, ["rev-list", "--objects", "--all"]);
    return git(versions, ["pack-objects", "--stdout", "--window=50", "--depth=50"], revs);
  }

  async function checkLarge(gitdir: string, large: Map<string, LargeBlob>): Promise<void> {
    const objects = new LocalObjects({ files, gitdir, largeObjectSize: 1024 });
    for (const [oid, blob] of large) {
      const hash = createHash("sha1").update(`blob ${blob.size}\0`);
      await objects.stream(blob.pack, blob.offset, (bytes) => {
        hash.update(bytes);
      });
      expect(hash.digest("hex")).toBe(oid);
    }
  }

  it("stores the versions of a large file in about the bytes they arrived in", async () => {
    const pack = versionsPack();
    const { gitdir, path } = target("versions-store", pack);

    const { packs, large } = await storePack({ files, gitdir, path, largeObjectSize: 1024 });

    expect(large.size).toBe(8);
    const stored = packs.reduce((sum, file) => sum + fs.statSync(file).size, 0);
    // Stored whole, the versions would take 8 * 64 KiB.
    expect(stored).toBeLessThan(pack.byteLength * 1.1);
    const largePacks = new Set([...large.values()].map((blob) => blob.pack));
    expect(largePacks.size).toBe(1);
    for (const file of packs) {
      git(gitdir, ["verify-pack", file.replace(/\.pack$/, ".idx")]);
    }
    expect(git(gitdir, ["fsck", "--full", "--strict", "--no-dangling"]).toString()).toBe("");
    await checkLarge(gitdir, large);
    expect(await largeBlobsOnDisk(files, gitdir, 1024)).toEqual(large);
  });

  it("starts another large-object pack once its deltas take as much as its whole blob", async () => {
    const diverging = join(root, "diverging");
    fs.mkdirSync(diverging);
    git(diverging, ["init", "-q", "-b", "main"]);
    const binary = noise("diverging", 64 * 1024);
    for (let edit = 0; edit < 8; edit++) {
      noise(`diverging ${edit}`, 24 * 1024).copy(binary, (edit % 2) * 32 * 1024);
      fs.writeFileSync(join(diverging, "data.bin"), binary);
      git(diverging, ["add", "-A"]);
      git(diverging, ["commit", "-q", "-m", `edit ${edit}`]);
    }
    const revs = git(diverging, ["rev-list", "--objects", "--all"]);
    const pack = git(diverging, ["pack-objects", "--stdout", "--window=50", "--depth=50"], revs);
    const { gitdir, path } = target("diverging-store", pack);

    const { packs, large } = await storePack({
      files,
      gitdir,
      path,
      largeObjectSize: 1024,
      packSize: 1024,
    });

    const largePacks = new Set([...large.values()].map((blob) => blob.pack));
    expect(largePacks.size).toBeGreaterThan(1);
    expect(largePacks.size).toBeLessThan(8);
    for (const file of largePacks) {
      expect(fs.statSync(file).size).toBeLessThan(3 * 64 * 1024);
    }
    for (const file of packs) {
      git(gitdir, ["verify-pack", file.replace(/\.pack$/, ".idx")]);
    }
    expect(git(gitdir, ["fsck", "--full", "--strict", "--no-dangling"]).toString()).toBe("");
    await checkLarge(gitdir, large);
    expect(await largeBlobsOnDisk(files, gitdir, 1024)).toEqual(large);
  });

  it("refuses data that isn't a pack", async () => {
    const { gitdir, path } = target("not-a-pack", Buffer.from("PACX".padEnd(64, "\0")));

    await expect(storePack({ files, gitdir, path })).rejects.toThrow(/not a Git pack/);
  });
});
