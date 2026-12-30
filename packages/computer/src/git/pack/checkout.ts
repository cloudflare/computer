// Check out the large blobs a clone or a pull fetched by streaming,
// before isomorphic-git checks out the rest.
//
// isomorphic-git's checkout reads each blob whole and writes it with one
// call, so a large file costs its size in memory, several times over.
// `checkoutLargeBlobs` streams the large blobs (see ./store.ts) from
// their packs to the working tree, through a temporary file renamed
// into place, and adds them to `.git/index` with the file's stats.
// isomorphic-git's checkout then finds each one already in place, its
// index entry matching the file and the commit, and leaves it alone.
//
// For a pull, the large files to write are those that differ between
// `before` and the target, each only where the working file matches its
// index entry. The pull has already run isomorphic-git's checkout as a
// dry run, which refuses to overwrite a change.

import { createHash } from "node:crypto";

import { FileWriter, type PackFiles } from "./files";
import { randomSuffix } from "./format";
import { LocalObjects } from "./local";
import { DEFAULT_LARGE_OBJECT_SIZE, type LargeBlob } from "./store";

/**
 * How many files isomorphic-git's checkout writes at once, after the
 * large ones. Left to itself it reads every file it checks out at once,
 * and holds them all until each is written, so a checkout of a hundred
 * megabytes of small files holds a hundred megabytes.
 */
export const CHECKOUT_BATCH = 8;

export interface TreeReader {
  resolveRef(args: { fs: object; dir: string; ref: string }): Promise<string>;
  readTree(args: {
    fs: object;
    dir: string;
    oid: string;
    cache?: object;
  }): Promise<{ oid: string; tree: { mode: string; path: string; oid: string; type: string }[] }>;
}

interface Stats {
  ctimeMs: number;
  mtimeMs: number;
  dev: number;
  ino: number;
  mode: number;
  uid: number;
  gid: number;
  size: number;
  isFile(): boolean;
  isDirectory(): boolean;
}

export interface CheckoutLargeBlobsOptions {
  git: TreeReader;
  /** isomorphic-git's FsClient. */
  fs: { promises: object };
  files: PackFiles;
  dir: string;
  gitdir: string;
  ref: string;
  /** The checkout's paths, as isomorphic-git's `filepaths`. */
  paths?: string[];
  large: Map<string, LargeBlob>;
  largeObjectSize?: number;
  cache?: object;
  /** For a pull, the commit before its merge. */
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

async function findLargeBlobs(
  options: CheckoutLargeBlobsOptions,
  commit: string,
): Promise<Found[]> {
  const { git, fs, dir, paths, large, cache, before } = options;
  const found: Found[] = [];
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
  await walk(commit, "", before);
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

function seconds(ms: number): [number, number] {
  const whole = Math.floor(ms / 1000);
  return [whole, Math.floor((ms - whole * 1000) * 1_000_000)];
}

const MAX_UINT32 = 2 ** 32;

// One index entry, as isomorphic-git writes it.
function indexEntry(path: string, oid: string, stats: Stats): Uint8Array {
  const name = new TextEncoder().encode(path);
  const length = Math.ceil((62 + name.byteLength + 1) / 8) * 8;
  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  const [ctime, ctimeNanos] = seconds(stats.ctimeMs);
  const [mtime, mtimeNanos] = seconds(stats.mtimeMs);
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

async function lstatOrUndefined(
  fs: { lstat(path: string): Promise<Stats> },
  path: string,
): Promise<Stats | undefined> {
  try {
    return await fs.lstat(path);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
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
    if (at < names.length ? !stats.isDirectory() : !stats.isFile()) return false;
  }
  return true;
}

/**
 * Whether a pull may write `oid` at `path`: the working file is absent
 * and unindexed, or matches an index entry that isn't `oid` already.
 */
async function untouched(
  fs: { lstat(path: string): Promise<Stats> },
  dir: string,
  entries: Map<string, Uint8Array>,
  path: string,
  oid: string,
): Promise<boolean> {
  const entry = entries.get(path);
  const stats = await lstatOrUndefined(fs, join(dir, path));
  if (stats === undefined) return entry === undefined;
  if (entry === undefined || !stats.isFile()) return false;
  if (Buffer.from(entry.subarray(40, 60)).toString("hex") === oid) return false;
  const view = new DataView(entry.buffer, entry.byteOffset, entry.byteLength);
  const [mtime] = seconds(stats.mtimeMs);
  return view.getUint32(36) === stats.size % MAX_UINT32 && view.getUint32(8) === mtime % MAX_UINT32;
}

/** Stream a large blob to a temporary file beside `target`, then rename it over `target`. */
async function writeBlob(
  files: PackFiles,
  objects: LocalObjects,
  blob: LargeBlob,
  oid: string,
  target: string,
  mode: string,
): Promise<void> {
  const slash = target.lastIndexOf("/");
  const parent = target.slice(0, slash);
  const temporary = `${parent}/.${target.slice(slash + 1)}.${randomSuffix()}.tmp`;
  if (parent !== "") await files.mkdir(parent);
  const writer = await FileWriter.create(files, temporary, mode === "100755" ? 0o755 : 0o644);
  try {
    const hash = createHash("sha1").update(`blob ${blob.size}\0`);
    await objects.stream(blob.pack, blob.offset, async (bytes) => {
      hash.update(bytes);
      await writer.write(bytes);
    });
    await writer.close();
    if (hash.digest("hex") !== oid) throw new Error(`stored blob ${oid} is corrupt`);
    await files.rename(temporary, target);
  } catch (error) {
    await files.remove(temporary).catch(() => undefined);
    throw error;
  }
}

export async function checkoutLargeBlobs(options: CheckoutLargeBlobsOptions): Promise<string[]> {
  const { git, files, dir, gitdir, large, before } = options;
  const fs = options.fs.promises as {
    lstat(path: string): Promise<Stats>;
    readFile(path: string): Promise<Uint8Array>;
  };
  const commit = await git.resolveRef({ fs: options.fs, dir, ref: options.ref });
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
  const found = await findLargeBlobs(options, commit);
  if (found.length === 0) return [];

  const objects = new LocalObjects({
    files,
    gitdir,
    largeObjectSize: options.largeObjectSize ?? DEFAULT_LARGE_OBJECT_SIZE,
  });
  const added: RawEntry[] = [];
  const writtenPaths: string[] = [];
  let failure: Error | undefined;
  try {
    for (const { path, oid, mode } of found) {
      // Never write through a link: leave the path to isomorphic-git's
      // checkout if it, or a directory on the way to it, isn't a plain
      // file or directory.
      if (!(await plainPath(fs, dir, path))) continue;
      if (before !== undefined && !(await untouched(fs, dir, byPath, path, oid))) continue;
      const target = join(dir, path);
      // A clone writes only where nothing is yet.
      if (before === undefined && (await lstatOrUndefined(fs, target))) continue;
      await writeBlob(files, objects, large.get(oid) as LargeBlob, oid, target, mode);
      const stats = await fs.lstat(target);
      added.push({ path: new TextEncoder().encode(path), bytes: indexEntry(path, oid, stats) });
      writtenPaths.push(path);
    }
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
  }
  if (added.length > 0) await writeIndex(files, fs, indexPath, added);
  if (failure !== undefined) throw failure;
  return writtenPaths;
}

/** Add or replace `added` in the index, read again in case it changed. */
async function writeIndex(
  files: PackFiles,
  fs: { readFile(path: string): Promise<Uint8Array> },
  indexPath: string,
  added: RawEntry[],
): Promise<void> {
  let entries: RawEntry[];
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
}
