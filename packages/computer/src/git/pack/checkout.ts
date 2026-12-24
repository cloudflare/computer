// Check out the large blobs a clone or a pull fetched by streaming,
// before isomorphic-git checks out the rest.
//
// isomorphic-git's checkout reads each blob whole and writes it with one
// call, so a large file costs its size in memory, several times over.
// `checkoutLargeBlobs` writes the large blobs a clone stored in packs of
// their own (see ./store.ts) straight from the pack to the working tree,
// inflating a piece at a time, and adds them to `.git/index` with the
// file's stats. isomorphic-git's checkout then finds each one already
// in place, its index entry matching the file and the commit, and
// leaves it alone.
//
// A pull's working tree may hold changes of its own. Given `before`,
// HEAD as the pull found it, a large file is written only where the
// working tree matches the index, and the index entry is `before`'s
// unless HEAD already was the target. Anything else is left for
// isomorphic-git's checkout, which refuses to overwrite a change.
//
// When HEAD already is the target, as when a pull is retried after its
// merge moved HEAD but its checkout was refused or cut short, every
// large file in the tree is checked against the index, so those the
// checkout didn't reach are still streamed.

import { createHash } from "node:crypto";

import { FileReader, FileWriter, type PackFiles } from "./files";
import { inflateStreaming } from "./inflate";
import type { LargeBlob } from "./store";

/**
 * How many files isomorphic-git's checkout writes at once, after the
 * large ones. Left to itself it reads every file it checks out at once,
 * and holds them all until each is written, so a checkout of a hundred
 * megabytes of small files holds a hundred megabytes.
 */
export const CHECKOUT_BATCH = 8;

/** The isomorphic-git functions this needs. */
export interface TreeReader {
  resolveRef(args: { fs: object; dir: string; ref: string }): Promise<string>;
  readTree(args: {
    fs: object;
    dir: string;
    oid: string;
    cache?: object;
  }): Promise<{ oid: string; tree: { mode: string; path: string; oid: string; type: string }[] }>;
}

/** The stats `lstat` gives, as far as the index needs them. */
interface Stats {
  ctimeMs?: number;
  mtimeMs?: number;
  ctime?: Date;
  mtime?: Date;
  dev: number;
  ino: number;
  mode: number;
  uid: number;
  gid: number;
  size: number;
  isFile?(): boolean;
  isDirectory?(): boolean;
}

function isFile(stats: Stats): boolean {
  return stats.isFile ? stats.isFile() : (stats.mode & 0o170000) === 0o100000;
}

function isDirectory(stats: Stats): boolean {
  return stats.isDirectory ? stats.isDirectory() : (stats.mode & 0o170000) === 0o040000;
}

export interface CheckoutLargeBlobsOptions {
  git: TreeReader;
  /** isomorphic-git's FsClient, for `lstat` and reading the index. */
  fs: { promises: object };
  files: PackFiles;
  dir: string;
  gitdir: string;
  ref: string;
  /** The checkout's paths, as isomorphic-git's `filepaths`. */
  paths?: string[];
  large: Map<string, LargeBlob>;
  cache?: object;
  /**
   * The commit the working tree was checked out from, for a pull. Files
   * that differ from it, in the working tree or the index, are left alone.
   */
  before?: string;
}

// isomorphic-git's test for whether a checkout's `filepaths` cover a path.
function worthWalking(filepath: string, root: string): boolean {
  if (filepath === "." || root == null || root.length === 0 || root === ".") return true;
  return root.length >= filepath.length ? root.startsWith(filepath) : filepath.startsWith(root);
}

function join(dir: string, path: string): string {
  return dir === "/" || dir === "" ? `/${path}` : `${dir.replace(/\/+$/, "")}/${path}`;
}

interface Found {
  path: string;
  oid: string;
  mode: string;
}

/** Find the large blobs in the commit's tree that the checkout covers. */
async function findLargeBlobs(
  options: CheckoutLargeBlobsOptions,
  commit: string,
): Promise<Found[]> {
  const { git, fs, dir, paths, large, cache, before } = options;
  const found: Found[] = [];
  // For a pull, only what differs from `before`: a subtree or file with
  // the same oid there was already checked out, and the checkout leaves
  // it as it is.
  const walk = async (oid: string, prefix: string, old: string | undefined): Promise<void> => {
    const { tree } = await git.readTree({ fs, dir, oid, cache });
    const previous = new Map<string, { oid: string; type: string; mode: string }>();
    if (old !== undefined) {
      for (const entry of (await git.readTree({ fs, dir, oid: old, cache })).tree) {
        previous.set(entry.path, entry);
      }
    }
    for (const entry of tree) {
      // A name isomorphic-git's checkout would refuse is left for it to refuse.
      if (!safeName(entry.path)) continue;
      const was = previous.get(entry.path);
      if (was && was.oid === entry.oid && was.mode === entry.mode) continue;
      const path = prefix === "" ? entry.path : `${prefix}/${entry.path}`;
      if (paths && !paths.some((base) => worthWalking(path, base))) continue;
      if (entry.type === "tree") {
        await walk(entry.oid, path, was?.type === "tree" ? was.oid : undefined);
      } else if (entry.type === "blob" && entry.mode !== "120000" && large.has(entry.oid)) {
        found.push({ path, oid: entry.oid, mode: entry.mode });
      }
    }
  };
  await walk(commit, "", before === commit ? undefined : before);
  return found;
}

/**
 * Whether a tree entry's name is one this may write: not empty, `.` or
 * `..`, no separator, and not `.git` in any case. A hostile repository
 * could otherwise aim a large file into `.git` or out of the checkout.
 */
export function safeName(name: string): boolean {
  // isomorphic-git's tree parser's rule, which follows Git's verify_path:
  // HFS+ ignorable characters and NTFS streams, trailing dots and spaces
  // and short names don't hide a `.git`.
  const hfs = name.replace(/[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g, "");
  const normalized = hfs
    .split(":")[0]
    .toLowerCase()
    .replace(/[. ]+$/, "");
  return !(
    name === "" ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    hfs === "." ||
    hfs === ".." ||
    normalized === ".git" ||
    /^\.?git~[1-9]$/.test(normalized)
  );
}

// isomorphic-git's normalizeMode, for files.
function fileMode(mode: number): number {
  return mode & 0o111 ? 0o100755 : 0o100644;
}

function seconds(ms: number | undefined, date: Date | undefined): [number, number] {
  const value = ms ?? date?.valueOf() ?? 0;
  const whole = Math.floor(value / 1000);
  return [whole, Math.floor((value - whole * 1000) * 1_000_000)];
}

const MAX_UINT32 = 2 ** 32;

/** One index entry, as isomorphic-git writes it. */
function indexEntry(path: string, oid: string, stats: Stats): Uint8Array {
  const name = new TextEncoder().encode(path);
  const length = Math.ceil((62 + name.byteLength + 1) / 8) * 8;
  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  const [ctime, ctimeNanos] = seconds(stats.ctimeMs, stats.ctime);
  const [mtime, mtimeNanos] = seconds(stats.mtimeMs, stats.mtime);
  const fields = [
    ctime,
    ctimeNanos,
    mtime,
    mtimeNanos,
    stats.dev,
    stats.ino,
    fileMode(stats.mode),
    stats.uid,
    stats.gid,
    stats.size > -1 ? stats.size : 0,
  ];
  for (const [at, value] of fields.entries()) view.setUint32(at * 4, value % MAX_UINT32);
  out.set(Buffer.from(oid, "hex"), 40);
  view.setUint16(60, Math.min(name.byteLength, 0xfff));
  out.set(name, 62);
  return out;
}

interface RawEntry {
  path: Uint8Array;
  bytes: Uint8Array;
}

/** The entries of an existing version 2 index, kept as raw bytes. */
function parseIndex(index: Uint8Array): RawEntry[] {
  const view = new DataView(index.buffer, index.byteOffset, index.byteLength);
  if (String.fromCharCode(...index.subarray(0, 4)) !== "DIRC" || view.getUint32(4) !== 2) {
    throw new Error("unsupported .git/index");
  }
  const count = view.getUint32(8);
  const entries: RawEntry[] = [];
  let at = 12;
  for (let i = 0; i < count; i++) {
    const nameEnd = index.indexOf(0, at + 62);
    const length = Math.ceil((nameEnd - at + 1) / 8) * 8;
    entries.push({ path: index.slice(at + 62, nameEnd), bytes: index.slice(at, at + length) });
    at += length;
  }
  return entries;
}

/** The object ID at `path` in `commit`'s tree, if there is one. */
async function pathOid(
  options: CheckoutLargeBlobsOptions,
  commit: string,
  path: string,
): Promise<string | undefined> {
  let oid = commit;
  const names = path.split("/");
  for (const [at, name] of names.entries()) {
    const { tree } = await options.git.readTree({
      fs: options.fs,
      dir: options.dir,
      oid,
      cache: options.cache,
    });
    const entry = tree.find((candidate) => candidate.path === name);
    if (entry === undefined) return undefined;
    // A file where a directory is now, or a link or submodule where the
    // file is now: not something this writes over.
    if (at < names.length - 1 ? entry.type !== "tree" : entry.type !== "blob") return CHANGED;
    oid = entry.oid;
  }
  return oid;
}

/** What `pathOid` answers when the path held something else than a file. */
const CHANGED = "changed";

async function lstatOrUndefined(
  fs: { lstat(path: string): Promise<Stats> },
  path: string,
): Promise<Stats | undefined> {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Whether every directory on the way to `path` is a directory, and `path` a file or nothing. */
async function plainPath(
  fs: { lstat(path: string): Promise<Stats> },
  dir: string,
  path: string,
): Promise<boolean> {
  const names = path.split("/");
  for (let at = 1; at <= names.length; at++) {
    const stats = await lstatOrUndefined(fs, join(dir, names.slice(0, at).join("/")));
    if (stats === undefined) return true;
    if (at < names.length ? !isDirectory(stats) : !isFile(stats)) return false;
  }
  return true;
}

/**
 * Whether a pull may write `path`: the working tree matches the index
 * there, and the index entry is `before`'s. When HEAD already is the
 * target (`retry`), `before` says nothing about the index: the entry
 * only has to match the working tree.
 */
async function untouched(
  options: CheckoutLargeBlobsOptions & { before: string },
  fs: { lstat(path: string): Promise<Stats> },
  entries: Map<string, Uint8Array>,
  path: string,
  retry: boolean,
): Promise<boolean> {
  const previous = retry ? undefined : await pathOid(options, options.before, path);
  const entry = entries.get(path);
  const stats = await lstatOrUndefined(fs, join(options.dir, path));
  if (stats === undefined) return previous === undefined && entry === undefined;
  if (entry === undefined || !isFile(stats)) return false;
  if (!retry && (previous === undefined || previous === CHANGED)) return false;
  const view = new DataView(entry.buffer, entry.byteOffset, entry.byteLength);
  const [mtime] = seconds(stats.mtimeMs, stats.mtime);
  return (
    (retry || Buffer.from(entry.subarray(40, 60)).toString("hex") === previous) &&
    view.getUint32(36) === stats.size % MAX_UINT32 &&
    view.getUint32(8) === mtime % MAX_UINT32
  );
}

/** Whether the file at `path` holds the blob `oid`, read a piece at a time. */
async function holdsBlob(
  files: PackFiles,
  path: string,
  size: number,
  oid: string,
): Promise<boolean> {
  try {
    if ((await files.size(path)) !== size) return false;
    const reader = new FileReader(files, path, size);
    const hash = createHash("sha1").update(`blob ${size}\0`);
    const step = 1024 * 1024;
    for (let at = 0; at < size; at += step) {
      hash.update(await reader.read(at, Math.min(step, size - at)));
    }
    return hash.digest("hex") === oid;
  } catch {
    return false;
  }
}

/** Write the large blobs the checkout covers, and index them. Returns their paths. */
export async function checkoutLargeBlobs(options: CheckoutLargeBlobsOptions): Promise<string[]> {
  const { git, files, dir, gitdir, large, before } = options;
  const fs = options.fs.promises as {
    lstat(path: string): Promise<Stats>;
    readFile(path: string): Promise<Uint8Array>;
  };
  const commit = await git.resolveRef({ fs: options.fs, dir, ref: options.ref });
  const found = await findLargeBlobs(options, commit);
  if (found.length === 0) return [];

  const indexPath = `${gitdir}/index`;
  let entries: RawEntry[] = [];
  try {
    entries = parseIndex(await fs.readFile(indexPath));
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
  }
  const byPath = new Map(
    entries.map((entry) => [new TextDecoder().decode(entry.path), entry.bytes] as const),
  );

  const added: RawEntry[] = [];
  const writtenPaths: string[] = [];
  for (const { path, oid, mode } of found) {
    const blob = large.get(oid);
    if (blob === undefined) continue;
    if (before !== undefined) {
      if (!(await untouched({ ...options, before }, fs, byPath, path, before === commit))) {
        continue;
      }
      // Already checked out, as it is when the file didn't change.
      const entry = byPath.get(path);
      if (entry && Buffer.from(entry.subarray(40, 60)).toString("hex") === oid) continue;
    }
    // Never write through a link: leave the path to isomorphic-git's
    // checkout if it, or a directory on the way to it, isn't a plain
    // file or directory.
    if (!(await plainPath(fs, dir, path))) continue;
    const target = join(dir, path);
    // A clone writes only where nothing is yet, so a checkout that fails
    // later has overwritten nothing. A file already there with the blob's
    // content is indexed as it is, or isomorphic-git's checkout would
    // read it whole to compare.
    if (before === undefined) {
      const existing = await lstatOrUndefined(fs, target);
      if (existing) {
        if (isFile(existing) && (await holdsBlob(files, target, blob.size, oid))) {
          added.push({
            path: new TextEncoder().encode(path),
            bytes: indexEntry(path, oid, existing),
          });
        }
        continue;
      }
    }
    const parent = target.slice(0, target.lastIndexOf("/"));
    let writer: FileWriter;
    try {
      if (parent !== "") await files.mkdir(parent);
      writer = await FileWriter.create(files, target, mode === "100755" ? 0o755 : 0o644);
    } catch (error) {
      // A passthrough mount in the working tree can't be written a piece
      // at a time: leave the file to isomorphic-git's checkout, as before.
      if ((error as { code?: string }).code === "ENOTSUP") continue;
      throw error;
    }
    const pack = new FileReader(files, blob.pack, await files.size(blob.pack));
    // The blob's entry header starts at 12; its compressed data after it.
    const header = await pack.read(12, 16);
    let at = 0;
    while (header[at] & 0x80) at++;
    const hash = createHash("sha1").update(`blob ${blob.size}\0`);
    await inflateStreaming(pack, 12 + at + 1, async (bytes) => {
      hash.update(bytes);
      await writer.write(bytes);
    });
    await writer.close();
    if (hash.digest("hex") !== oid) throw new Error(`stored blob ${oid} is corrupt`);
    const stats = await fs.lstat(target);
    added.push({ path: new TextEncoder().encode(path), bytes: indexEntry(path, oid, stats) });
    writtenPaths.push(path);
  }
  if (added.length === 0) return [];

  // Read the index again: it may have changed while the files streamed.
  try {
    entries = parseIndex(await fs.readFile(indexPath));
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
    entries = [];
  }
  const replaced = new Set(added.map((entry) => Buffer.from(entry.path).toString("latin1")));
  entries = entries.filter((entry) => !replaced.has(Buffer.from(entry.path).toString("latin1")));
  entries.push(...added);
  entries.sort((a, b) => Buffer.compare(a.path, b.path));
  const header = new Uint8Array(12);
  header.set([0x44, 0x49, 0x52, 0x43, 0, 0, 0, 2]);
  new DataView(header.buffer).setUint32(8, entries.length);
  const body = Buffer.concat([header, ...entries.map((entry) => entry.bytes)]);
  const index = Buffer.concat([body, createHash("sha1").update(body).digest()]);
  const writer = await FileWriter.create(files, indexPath);
  await writer.write(index);
  await writer.close();
  return writtenPaths;
}
