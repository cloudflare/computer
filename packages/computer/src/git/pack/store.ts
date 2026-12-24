// Index a received packfile from disk and store it in `.git/objects/pack`
// without holding the pack, or any large object, in memory.
//
// This does what `git index-pack --fix-thin` does, in passes over the
// pack file:
//
//   1. Scan the entries in order. Hash each whole object as it inflates,
//      and note each delta's base and the size it rebuilds to.
//   2. Resolve deltas, base before delta. Objects up to
//      `largeObjectSize` are rebuilt in memory and kept in a bounded
//      cache for the deltas based on them. Larger ones are streamed:
//      the delta is applied a piece at a time against a base read from
//      memory or from a scratch file. A delta whose base isn't in the
//      pack (a fetch asks for a thin pack) is resolved against the
//      repository's own copy of the base (./local.ts).
//   3. Write the result. A pack that is small enough, holds no large
//      blobs and isn't thin is kept as it is, next to the `.idx` this
//      built. Otherwise the large blobs go to large-object packs and
//      everything else is split into packs of at most `packSize` bytes
//      of objects.
//
// isomorphic-git reads a whole pack into memory to read any one object
// from it, and keeps every object it reads from that pack after the
// first few. With the large blobs kept apart and the rest in bounded
// packs, reading a commit, a tree or an ordinary file costs at most one
// bounded pack (and ./cache.ts bounds how many stay loaded).
//
// A large-object pack holds one large blob whole, first, then deltas
// against it and against each other as they were received. Its deltas
// may take as many bytes as the larger of `packSize` and its whole
// blob; a version that doesn't fit starts a new pack, whole. A thin
// fetch's delta against a blob already in such a pack is added to it:
// the pack is rewritten with the delta at the end, under a new name.
// So a large file's history takes at most about twice what its whole
// versions and deltas took in the fetched packs, and isomorphic-git,
// asked for one version, loads one whole version and at most as many
// bytes again of deltas. The checkout streams large blobs itself
// (./checkout.ts, ./local.ts) and never asks.
//
// Every pack written is a valid, self-contained Git pack, for the Git
// that runs in the container. Deltas in the bounded packs are kept
// where their base lands in the same pack: objects are written base
// first, depth first through each delta chain, so a chain stays
// together unless it is bigger than a pack. A delta whose base ends up
// elsewhere is stored whole.

import { createHash } from "node:crypto";
import { createDeflate, deflateSync } from "node:zlib";

import CRC32 from "crc-32";

import type { ProgressCallback } from "../clone";
import { applyDelta, DeltaApplier, deltaSizes } from "./delta";
import { FileReader, FileWriter, type PackFiles } from "./files";
import {
  BLOB,
  entryHeader,
  hex,
  objectHash,
  parseEntryHeader,
  randomSuffix,
  REF_DELTA,
  TAG,
  u32,
} from "./format";
import { inflateStreaming, inflateWhole, type RangeReader } from "./inflate";
import { type LargeObjectPack, largeObjectPacks, LocalObjects } from "./local";

export const DEFAULT_LARGE_OBJECT_SIZE = 8 * 1024 * 1024;

/**
 * The most bytes of objects, counted inflated, that one pack holds,
 * unless one object is bigger. isomorphic-git holds a pack, and in time
 * every object it has read from it, while it reads from that pack.
 */
const DEFAULT_PACK_SIZE = 8 * 1024 * 1024;

const DEFAULT_CACHE_BYTES = 16 * 1024 * 1024;

/** The smallest pack entry: a one-byte header and an empty zlib stream. */
const MIN_ENTRY_BYTES = 9;

const INFLATE_WHOLE_LIMIT = 1024 * 1024;

const COPY_STEP = 512 * 1024;

/** How much a read reads ahead when reads jump about the pack. */
const RANDOM_WINDOW = 64 * 1024;

/** `kinds` of an object the repository already has: a thin pack's base. */
const EXTERNAL = 0;

export interface StorePackOptions {
  files: PackFiles;
  gitdir: string;
  /** Where the received pack was written. Removed once stored. */
  path: string;
  largeObjectSize?: number;
  packSize?: number;
  /** Bytes of rebuilt objects kept for resolving deltas. */
  cacheBytes?: number;
  onProgress?: ProgressCallback;
}

/** A blob in a large-object pack: whole, or a delta against another blob in it. */
export interface LargeBlob {
  pack: string;
  offset: number;
  size: number;
}

export interface StoredPack {
  packs: string[];
  large: Map<string, LargeBlob>;
}

/** A large-object pack being filled: its delta bytes, its budget, and the pack it extends. */
interface Slice {
  bytes: number;
  budget: number;
  existing?: LargeObjectPack;
}

function grow<T extends Float64Array | Uint8Array | Int32Array>(
  array: T,
  length: number,
  fill = 0,
): T {
  const bigger = new (array.constructor as new (length: number) => T)(length);
  bigger.fill(fill);
  bigger.set(array);
  return bigger;
}

class ObjectCache {
  readonly #limit: number;
  readonly #entries = new Map<number, Uint8Array>();
  #bytes = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  get(index: number): Uint8Array | undefined {
    const bytes = this.#entries.get(index);
    if (bytes !== undefined) {
      this.#entries.delete(index);
      this.#entries.set(index, bytes);
    }
    return bytes;
  }

  set(index: number, bytes: Uint8Array): void {
    if (bytes.byteLength > this.#limit / 2 || this.#entries.has(index)) return;
    // zlib hands back small results as views of a bigger buffer, which
    // would keep the whole buffer alive. Keep only the object.
    if (bytes.byteLength !== bytes.buffer.byteLength) bytes = new Uint8Array(bytes);
    this.#entries.set(index, bytes);
    this.#bytes += bytes.byteLength;
    for (const [key, value] of this.#entries) {
      if (this.#bytes <= this.#limit) break;
      this.#entries.delete(key);
      this.#bytes -= value.byteLength;
    }
  }
}

/**
 * Deflate streamed content into a sink, in order. Output is queued as
 * zlib emits it and written in order, so nothing depends on when the
 * stream's events fire relative to write callbacks.
 */
class Deflater {
  readonly #stream = createDeflate({ level: 1 });
  readonly #queue: Uint8Array[] = [];
  readonly #sink: (bytes: Uint8Array) => Promise<void>;
  readonly #ended: Promise<void>;

  constructor(sink: (bytes: Uint8Array) => Promise<void>) {
    this.#sink = sink;
    this.#stream.on("data", (chunk: Uint8Array) => this.#queue.push(chunk));
    this.#ended = new Promise((resolve, reject) => {
      this.#stream.on("end", resolve);
      this.#stream.on("error", reject);
    });
  }

  async push(bytes: Uint8Array): Promise<void> {
    await new Promise<void>((resolve, reject) =>
      this.#stream.write(bytes, (error) => (error ? reject(error) : resolve())),
    );
    await this.#drain();
  }

  async end(): Promise<void> {
    this.#stream.end();
    await this.#ended;
    await this.#drain();
  }

  async #drain(): Promise<void> {
    for (let next = this.#queue.shift(); next !== undefined; next = this.#queue.shift()) {
      await this.#sink(next);
    }
  }
}

class PackWriter {
  readonly #writer: FileWriter;
  readonly #hash = createHash("sha1");

  private constructor(writer: FileWriter) {
    this.#writer = writer;
  }

  static async create(files: PackFiles, path: string, count: number): Promise<PackWriter> {
    const pack = new PackWriter(await FileWriter.create(files, path));
    const header = new Uint8Array(12);
    header.set([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2]);
    new DataView(header.buffer).setUint32(8, count);
    await pack.write(header);
    return pack;
  }

  get position(): number {
    return this.#writer.position;
  }

  async write(bytes: Uint8Array): Promise<void> {
    this.#hash.update(bytes);
    await this.#writer.write(bytes);
  }

  async finish(): Promise<Uint8Array> {
    const checksum = this.#hash.digest();
    await this.#writer.write(checksum);
    await this.#writer.close();
    return checksum;
  }
}

interface IndexEntry {
  oid: Uint8Array;
  crc: number;
  offset: number;
}

/** A version 2 pack index for `entries`, in any order. */
function buildPackIndex(entries: IndexEntry[], packChecksum: Uint8Array): Uint8Array {
  const sorted = [...entries].sort((a, b) => Buffer.compare(a.oid, b.oid));
  const large = sorted.filter((entry) => entry.offset >= 0x80000000);
  const n = sorted.length;
  const out = new Uint8Array(8 + 1024 + n * 28 + large.length * 8 + 40);
  const view = new DataView(out.buffer);
  out.set([0xff, 0x74, 0x4f, 0x63, 0, 0, 0, 2]);
  let at = 8;
  let cursor = 0;
  for (let byte = 0; byte < 256; byte++) {
    while (cursor < n && sorted[cursor].oid[0] <= byte) cursor++;
    view.setUint32(at, cursor);
    at += 4;
  }
  for (const entry of sorted) {
    out.set(entry.oid, at);
    at += 20;
  }
  for (const entry of sorted) {
    view.setUint32(at, entry.crc >>> 0);
    at += 4;
  }
  let largeIndex = 0;
  for (const entry of sorted) {
    view.setUint32(
      at,
      entry.offset < 0x80000000 ? entry.offset : (0x80000000 | largeIndex++) >>> 0,
    );
    at += 4;
  }
  for (const entry of large) {
    view.setUint32(at, Math.floor(entry.offset / 2 ** 32));
    view.setUint32(at + 4, entry.offset % 2 ** 32);
    at += 8;
  }
  out.set(packChecksum, at);
  at += 20;
  out.set(createHash("sha1").update(out.subarray(0, at)).digest(), at);
  return out;
}

async function writeWhole(files: PackFiles, path: string, bytes: Uint8Array): Promise<void> {
  const writer = await FileWriter.create(files, path);
  await writer.write(bytes);
  await writer.close();
}

async function copyRange(
  reader: RangeReader,
  start: number,
  end: number,
  sink: (bytes: Uint8Array) => Promise<void>,
): Promise<void> {
  for (let at = start; at < end;) {
    const bytes = await reader.read(at, Math.min(COPY_STEP, end - at));
    await sink(bytes);
    at += bytes.byteLength;
  }
}

export async function storePack(options: StorePackOptions): Promise<StoredPack> {
  const { files, gitdir, onProgress } = options;
  const largeObjectSize = options.largeObjectSize ?? DEFAULT_LARGE_OBJECT_SIZE;
  const packSize = options.packSize ?? DEFAULT_PACK_SIZE;
  const packDir = `${gitdir}/objects/pack`;
  const packFileSize = await files.size(options.path);
  const reader = new FileReader(files, options.path, packFileSize);
  const random = new FileReader(files, options.path, packFileSize, RANDOM_WINDOW);
  const readerFor = (length: number): FileReader => (length > RANDOM_WINDOW ? reader : random);
  if (reader.size < 32) throw new Error("the received pack is truncated");
  const header = (await reader.read(0, 12)).slice();
  const magic = String.fromCharCode(...header.subarray(0, 4));
  const version = u32(header, 4);
  if (magic !== "PACK" || (version !== 2 && version !== 3)) {
    throw new Error("the received data is not a Git pack");
  }
  const count = u32(header, 8);
  const packChecksum = (await reader.read(reader.size - 20, 20)).slice();
  const packEnd = reader.size - 20;
  // Every entry takes at least nine bytes: a header byte and the
  // smallest zlib stream. Check before sizing tables by a count the
  // server chose.
  if (count > (packEnd - 12) / MIN_ENTRY_BYTES)
    throw new Error("the received pack claims more objects than it holds");

  const offsets = new Float64Array(count);
  const dataStarts = new Float64Array(count);
  const ends = new Float64Array(count);
  const crcs = new Int32Array(count);
  // What the entry inflates to: the object, or the delta.
  const entrySizes = new Float64Array(count);
  // These also cover a thin pack's external bases, after the entries.
  let kinds = new Uint8Array(count);
  let types = new Uint8Array(count);
  // The size of the object, after any delta is applied.
  let sizes = new Float64Array(count);
  let bases = new Int32Array(count).fill(-1);
  let oids = new Uint8Array(count * 20);
  const refBases = new Map<string, number[]>();
  const oidOf = (index: number) => oids.subarray(index * 20, index * 20 + 20);
  const isLarge = (index: number) => sizes[index] > largeObjectSize;
  const isWhole = (index: number) => kinds[index] !== EXTERNAL && kinds[index] <= TAG;

  const findOffset = (offset: number, before: number): number => {
    let low = 0;
    let high = before - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (offsets[middle] === offset) return middle;
      if (offsets[middle] < offset) low = middle + 1;
      else high = middle - 1;
    }
    throw new Error(`pack entry's base at ${offset} is not an entry`);
  };

  let offset = 12;
  for (let index = 0; index < count; index++) {
    if (offset >= packEnd) throw new Error("the received pack ends early");
    const head = parseEntryHeader(
      await reader.read(offset, Math.min(32, packEnd - offset)),
      offset,
    );
    let crc = CRC32.buf((await reader.read(offset, head.length)).slice());
    const dataStart = offset + head.length;
    let consumed: number;
    if (head.kind <= TAG) {
      const hash = objectHash(head.kind, head.size);
      if (head.size <= INFLATE_WHOLE_LIMIT) {
        const whole = await inflateWhole(reader, dataStart, head.size);
        consumed = whole.consumed;
        hash.update(whole.bytes);
        crc = CRC32.buf(await reader.read(dataStart, consumed), crc);
      } else {
        let produced = 0;
        consumed = await inflateStreaming(
          reader,
          dataStart,
          (bytes) => {
            produced += bytes.byteLength;
            hash.update(bytes);
          },
          (raw) => {
            crc = CRC32.buf(raw, crc);
          },
        );
        if (produced !== head.size) {
          throw new Error(
            `pack entry at ${offset} inflates to ${produced} bytes, not ${head.size}`,
          );
        }
      }
      oids.set(hash.digest(), index * 20);
      types[index] = head.kind;
      sizes[index] = head.size;
    } else {
      let deltaHead: Uint8Array;
      if (head.size <= INFLATE_WHOLE_LIMIT) {
        const whole = await inflateWhole(reader, dataStart, head.size);
        consumed = whole.consumed;
        deltaHead = whole.bytes.subarray(0, 20);
        crc = CRC32.buf(await reader.read(dataStart, consumed), crc);
      } else {
        const start: number[] = [];
        consumed = await inflateStreaming(
          reader,
          dataStart,
          (bytes) => {
            for (let at = 0; at < bytes.byteLength && start.length < 20; at++)
              start.push(bytes[at]);
          },
          (raw) => {
            crc = CRC32.buf(raw, crc);
          },
        );
        deltaHead = Uint8Array.from(start);
      }
      sizes[index] = deltaSizes(deltaHead).resultSize;
      if (head.baseOffset !== undefined) {
        bases[index] = findOffset(head.baseOffset, index);
      } else if (head.baseOid !== undefined) {
        const waiting = refBases.get(head.baseOid) ?? [];
        waiting.push(index);
        refBases.set(head.baseOid, waiting);
      }
    }
    offsets[index] = offset;
    dataStarts[index] = dataStart;
    ends[index] = dataStart + consumed;
    kinds[index] = head.kind;
    entrySizes[index] = head.size;
    crcs[index] = crc;
    offset = ends[index];
    onProgress?.({ phase: "Indexing objects", loaded: index + 1, total: count });
  }
  if (offset !== packEnd) throw new Error("the received pack has bytes after its last entry");

  // Room for the bases a thin pack leaves out, at most one per name.
  const capacity = count + refBases.size;
  if (capacity > count) {
    kinds = grow(kinds, capacity);
    types = grow(types, capacity);
    sizes = grow(sizes, capacity);
    bases = grow(bases, capacity, -1);
    oids = grow(oids, capacity * 20);
  }
  let externals = count;

  // Large objects rebuilt to files, by index. A reader is made for each
  // use, so no read-ahead window outlives it.
  const scratch = new Map<number, string>();
  const written: string[] = [];
  const superseded: string[] = [];
  const large = new Map<string, LargeBlob>();
  const temporaries = new Set<string>();
  const sliceOf = new Int32Array(capacity).fill(-1);
  const largeSlices: Slice[] = [];
  const newSlice = (whole: number, slice: Omit<Slice, "budget"> = { bytes: 0 }) =>
    largeSlices.push({ ...slice, budget: Math.max(packSize, whole) }) - 1;
  // Large blobs rebuilt from deltas that start a large-object pack:
  // their pack entries, deflated while they were hashed.
  const wholeEntries = new Map<number, { path: string; crc: number }>();
  for (let index = 0; index < count; index++) {
    if (isWhole(index) && kinds[index] === BLOB && isLarge(index)) {
      sliceOf[index] = newSlice(sizes[index]);
    }
  }
  let appendable: Map<string, LargeObjectPack> | undefined;

  // A pack's name is its checksum, so one already there by that name
  // holds the same objects: it's replaced, and not this call's to remove.
  const install = async (from: string, name: string, index: Uint8Array): Promise<void> => {
    const existed = await files.size(`${name}.pack`).then(
      () => true,
      () => false,
    );
    await files.rename(from, `${name}.pack`);
    if (!existed) written.push(`${name}.pack`);
    await writeWhole(files, `${name}.idx`, index);
  };
  try {
    const cache = new ObjectCache(options.cacheBytes ?? DEFAULT_CACHE_BYTES);
    const local = new LocalObjects({ files, gitdir, largeObjectSize });

    const stream = async (
      index: number,
      onData: (bytes: Uint8Array) => void | Promise<void>,
    ): Promise<void> => {
      if (isWhole(index)) {
        await inflateStreaming(reader, dataStarts[index], onData);
        return;
      }
      const base = bases[index];
      const readBase = await baseReader(base);
      const applier = new DeltaApplier(sizes[base], readBase, onData);
      await inflateStreaming(reader, dataStarts[index], (bytes) => applier.push(bytes));
      applier.finish();
    };

    const content = async (index: number): Promise<Uint8Array> => {
      const cached = cache.get(index);
      if (cached !== undefined) return cached;
      let bytes: Uint8Array;
      if (kinds[index] === EXTERNAL) {
        const object = await local.read(hex(oidOf(index)));
        if (object?.bytes === undefined) throw new Error(`object ${hex(oidOf(index))} is missing`);
        bytes = object.bytes;
      } else if (isWhole(index)) {
        bytes = (
          await inflateWhole(readerFor(entrySizes[index]), dataStarts[index], entrySizes[index])
        ).bytes;
      } else if (!isLarge(bases[index]) && entrySizes[index] <= largeObjectSize * 2) {
        const base = await content(bases[index]);
        const delta = (
          await inflateWhole(readerFor(entrySizes[index]), dataStarts[index], entrySizes[index])
        ).bytes;
        bytes = applyDelta(base, delta);
      } else {
        bytes = new Uint8Array(sizes[index]);
        let at = 0;
        await stream(index, (piece) => {
          bytes.set(piece, at);
          at += piece.byteLength;
        });
      }
      cache.set(index, bytes);
      return bytes;
    };

    const scratchReader = async (index: number): Promise<FileReader> => {
      const existing = scratch.get(index);
      if (existing !== undefined) return new FileReader(files, existing, sizes[index]);
      const path = `${packDir}/tmp_object_${randomSuffix()}`;
      scratch.set(index, path);
      const writer = await FileWriter.create(files, path);
      await stream(index, (bytes) => writer.write(bytes));
      await writer.close();
      return new FileReader(files, path, sizes[index]);
    };

    const baseReader = async (
      base: number,
    ): Promise<(position: number, length: number) => Promise<Uint8Array>> => {
      if (!isLarge(base)) {
        const bytes = await content(base);
        return async (position, length) => bytes.subarray(position, position + length);
      }
      const file = await scratchReader(base);
      return (position, length) => file.read(position, length);
    };

    const wholeEntry = async (index: number) => {
      const path = `${packDir}/tmp_entry_${randomSuffix()}`;
      temporaries.add(path);
      const out = await FileWriter.create(files, path);
      const head = entryHeader(BLOB, sizes[index]);
      const entry = { path, crc: CRC32.buf(head) };
      await out.write(head);
      const deflater = new Deflater(async (bytes) => {
        entry.crc = CRC32.buf(bytes, entry.crc);
        await out.write(bytes);
      });
      return {
        push: (bytes: Uint8Array) => deflater.push(bytes),
        finish: async () => {
          await deflater.end();
          await out.close();
          wholeEntries.set(index, entry);
        },
      };
    };

    // Resolve one delta whose base is resolved. A large one is rebuilt
    // once: hashed, copied to a scratch file if deltas are based on it,
    // and deflated if it starts a large-object pack.
    const resolve = async (index: number): Promise<void> => {
      const base = bases[index];
      const type = types[base];
      types[index] = type;
      if (!isLarge(index)) {
        oids.set(
          objectHash(type, sizes[index])
            .update(await content(index))
            .digest(),
          index * 20,
        );
        return;
      }
      const hash = objectHash(type, sizes[index]);
      let copy: FileWriter | undefined;
      if (firstChild[index] >= 0) {
        const path = `${packDir}/tmp_object_${randomSuffix()}`;
        scratch.set(index, path);
        copy = await FileWriter.create(files, path);
      }
      let entry: Awaited<ReturnType<typeof wholeEntry>> | undefined;
      if (type === BLOB) {
        const slice = largeSlices[sliceOf[base]];
        const bytes = ends[index] - offsets[index];
        if (slice !== undefined && slice.bytes + bytes <= slice.budget) {
          sliceOf[index] = sliceOf[base];
          slice.bytes += bytes;
        } else {
          sliceOf[index] = newSlice(sizes[index]);
          entry = await wholeEntry(index);
        }
      }
      await stream(index, async (bytes) => {
        hash.update(bytes);
        await copy?.write(bytes);
        await entry?.push(bytes);
      });
      await copy?.close();
      await entry?.finish();
      oids.set(hash.digest(), index * 20);
      // Deltas that name it by ID are found only now.
      if (copy === undefined && refBases.has(hex(oidOf(index)))) await scratchReader(index);
    };

    const firstChild = new Int32Array(capacity).fill(-1);
    const nextSibling = new Int32Array(capacity).fill(-1);
    for (let index = count - 1; index >= 0; index--) {
      if (bases[index] >= 0) {
        nextSibling[index] = firstChild[bases[index]];
        firstChild[bases[index]] = index;
      }
    }
    let deltas = 0;
    for (let index = 0; index < count; index++) if (kinds[index] > TAG) deltas++;
    let resolvedDeltas = 0;
    // Depth first from a resolved object, so a delta's base is usually
    // still in the cache.
    const resolveFrom = async (root: number): Promise<void> => {
      const stack = [root];
      for (let index = stack.pop(); index !== undefined; index = stack.pop()) {
        const children: number[] = [];
        for (let child = firstChild[index]; child >= 0; child = nextSibling[child]) {
          children.push(child);
        }
        const key = hex(oidOf(index));
        const byName = refBases.get(key);
        if (byName !== undefined) {
          refBases.delete(key);
          for (const child of byName) {
            bases[child] = index;
            children.push(child);
          }
        }
        for (const child of children) {
          await resolve(child);
          resolvedDeltas++;
          onProgress?.({ phase: "Resolving deltas", loaded: resolvedDeltas, total: deltas });
          stack.push(child);
        }
        // Its deltas are rebuilt: drop its scratch copy rather than keep
        // one of every large base on disk. Writing rebuilds it if needed.
        const copy = scratch.get(index);
        if (copy !== undefined && kinds[index] !== EXTERNAL) {
          scratch.delete(index);
          await files.remove(copy);
        }
      }
    };
    for (let root = 0; root < count; root++) {
      if (isWhole(root)) await resolveFrom(root);
    }
    // What's left names bases the pack doesn't hold: a thin pack's, which
    // the repository should have.
    for (const key of [...refBases.keys()]) {
      if (!refBases.has(key)) continue;
      const object = await local.read(key);
      if (object === undefined) continue;
      const index = externals++;
      kinds[index] = EXTERNAL;
      types[index] = object.type;
      sizes[index] = object.size;
      oids.set(Buffer.from(key, "hex"), index * 20);
      if (object.file) scratch.set(index, object.file.path);
      else if (object.bytes) cache.set(index, object.bytes);
      if (object.type === BLOB && isLarge(index)) {
        appendable ??= new Map(
          (await largeObjectPacks(files, gitdir, largeObjectSize))
            .filter((pack) => pack.onlyBlobs)
            .flatMap((pack) => pack.entries.map((entry) => [hex(entry.oid), pack] as const)),
        );
        const existing = appendable.get(key);
        if (existing !== undefined) {
          const slice = largeSlices.findIndex((candidate) => candidate.existing === existing);
          const whole = existing.entries.find((entry) => entry.offset === 12)?.size ?? 0;
          sliceOf[index] =
            slice >= 0
              ? slice
              : newSlice(whole, { bytes: existing.size - 20 - existing.wholeEnd, existing });
        }
      }
      await resolveFrom(index);
    }
    for (const key of refBases.keys()) {
      throw new Error(
        `the received pack has deltas against ${key}, which neither it nor the repository holds`,
      );
    }
    if (resolvedDeltas !== deltas) {
      throw new Error("the received pack has deltas whose base it does not hold");
    }

    const isMoved = new Uint8Array(count);
    let moved = 0;
    let thin = false;
    let total = 0;
    for (let index = 0; index < count; index++) {
      if (sliceOf[index] >= 0) {
        isMoved[index] = 1;
        moved++;
      }
      if (bases[index] >= count) thin = true;
      total += sizes[index];
    }

    if (moved === 0 && !thin && total <= packSize) {
      const name = `${packDir}/pack-${hex(packChecksum)}`;
      const entries: IndexEntry[] = [];
      for (let index = 0; index < count; index++) {
        entries.push({ oid: oidOf(index), crc: crcs[index], offset: offsets[index] });
      }
      await install(options.path, name, buildPackIndex(entries, packChecksum));
    } else {
      // Base before delta, depth first through each chain, leaving out
      // the large blobs and the bases the repository already has.
      const order: number[] = [];
      const childrenOf = new Map<number, number[]>();
      for (let index = 0; index < count; index++) {
        if (bases[index] < 0) continue;
        const siblings = childrenOf.get(bases[index]) ?? [];
        siblings.push(index);
        childrenOf.set(bases[index], siblings);
      }
      for (let root = 0; root < externals; root++) {
        if (root < count && !isWhole(root)) continue;
        const stack = [root];
        for (let index = stack.pop(); index !== undefined; index = stack.pop()) {
          if (index < count && !isMoved[index]) order.push(index);
          const children = childrenOf.get(index);
          if (children !== undefined)
            for (let at = children.length - 1; at >= 0; at--) stack.push(children[at]);
        }
      }
      if (order.length !== count - moved) throw new Error("the received pack has a delta cycle");

      // Fill packs in that order, up to `packSize` bytes of objects each,
      // so each chain of deltas stays in one pack unless it won't fit.
      const packOf = new Int32Array(count).fill(-1);
      const slices: [number, number][] = [];
      let sliceStart = 0;
      let filled = 0;
      // A delta kept as one counts as the delta, the rest as the object.
      const weight = (index: number) => {
        const base = bases[index];
        return base >= 0 && base < count && packOf[base] === slices.length
          ? entrySizes[index]
          : sizes[index];
      };
      for (let at = 0; at < order.length; at++) {
        const index = order[at];
        if (at > sliceStart && filled + weight(index) > packSize) {
          slices.push([sliceStart, at]);
          sliceStart = at;
          filled = 0;
        }
        filled += weight(index);
        packOf[index] = slices.length;
      }
      if (order.length > sliceStart) slices.push([sliceStart, order.length]);

      let done = 0;
      for (const [start, end] of slices) {
        const temporary = `${packDir}/tmp_pack_${randomSuffix()}`;
        temporaries.add(temporary);
        const pack = await PackWriter.create(files, temporary, end - start);
        const entries: IndexEntry[] = [];
        // In the received pack's order, so its file is read front to
        // back, not all over: Git finds a delta's base by ID wherever it is.
        const members = order.slice(start, end).sort((a, b) => a - b);
        for (const index of members) {
          const position = pack.position;
          const base = bases[index];
          let crc = crcs[index];
          if (isWhole(index)) {
            await copyRange(
              readerFor(ends[index] - offsets[index]),
              offsets[index],
              ends[index],
              (bytes) => pack.write(bytes),
            );
          } else if (base < count && packOf[base] === packOf[index]) {
            // Keep the delta, naming its base by object ID: offsets change here.
            const head = new Uint8Array([
              ...entryHeader(REF_DELTA, entrySizes[index]),
              ...oidOf(base),
            ]);
            crc = CRC32.buf(head);
            await pack.write(head);
            await copyRange(
              readerFor(ends[index] - dataStarts[index]),
              dataStarts[index],
              ends[index],
              async (bytes) => {
                crc = CRC32.buf(bytes, crc);
                await pack.write(bytes);
              },
            );
          } else {
            // Its base is in another pack, or in none: store this one whole.
            const head = entryHeader(types[index], sizes[index]);
            crc = CRC32.buf(head);
            await pack.write(head);
            if (!isLarge(index)) {
              const body = deflateSync(await content(index));
              crc = CRC32.buf(body, crc);
              await pack.write(body);
            } else {
              const deflater = new Deflater(async (bytes) => {
                crc = CRC32.buf(bytes, crc);
                await pack.write(bytes);
              });
              await stream(index, (bytes) => deflater.push(bytes));
              await deflater.end();
            }
          }
          entries.push({ oid: oidOf(index), crc, offset: position });
          onProgress?.({ phase: "Writing objects", loaded: ++done, total: order.length });
        }
        const checksum = await pack.finish();
        const name = `${packDir}/pack-${hex(checksum)}`;
        await install(temporary, name, buildPackIndex(entries, checksum));
        temporaries.delete(temporary);
      }

      const largePacks = new Map<number, number[]>();
      for (let index = 0; index < count; index++) {
        if (sliceOf[index] < 0) continue;
        const members = largePacks.get(sliceOf[index]) ?? [];
        if (isWhole(index) || wholeEntries.has(index)) members.unshift(index);
        else members.push(index);
        largePacks.set(sliceOf[index], members);
      }
      for (const [slice, members] of largePacks) {
        const { existing } = largeSlices[slice];
        const temporary = `${packDir}/tmp_pack_${randomSuffix()}`;
        temporaries.add(temporary);
        const pack = await PackWriter.create(
          files,
          temporary,
          (existing?.entries.length ?? 0) + members.length,
        );
        const entries: IndexEntry[] = [];
        if (existing !== undefined) {
          // The same entries at the same offsets: only the count before
          // them and the checksum after them change.
          const old = new FileReader(files, existing.pack, existing.size);
          await copyRange(old, 12, existing.size - 20, (bytes) => pack.write(bytes));
          entries.push(...existing.entries);
        }
        for (const index of members) {
          const position = pack.position;
          let crc = 0;
          const write = async (bytes: Uint8Array) => {
            crc = CRC32.buf(bytes, crc);
            await pack.write(bytes);
          };
          const whole = wholeEntries.get(index);
          if (isWhole(index)) {
            await copyRange(reader, offsets[index], ends[index], write);
          } else if (whole !== undefined) {
            const entry = new FileReader(files, whole.path, await files.size(whole.path));
            await copyRange(entry, 0, entry.size, (bytes) => pack.write(bytes));
            crc = whole.crc;
            await files.remove(whole.path);
            temporaries.delete(whole.path);
          } else {
            await write(
              new Uint8Array([
                ...entryHeader(REF_DELTA, entrySizes[index]),
                ...oidOf(bases[index]),
              ]),
            );
            await copyRange(
              readerFor(ends[index] - dataStarts[index]),
              dataStarts[index],
              ends[index],
              write,
            );
          }
          entries.push({ oid: oidOf(index), crc, offset: position });
        }
        const checksum = await pack.finish();
        const name = `${packDir}/pack-${hex(checksum)}`;
        await install(temporary, name, buildPackIndex(entries, checksum));
        temporaries.delete(temporary);
        if (existing !== undefined) superseded.push(existing.pack);
        const first = existing?.entries.length ?? 0;
        for (const [at, index] of members.entries()) {
          large.set(hex(oidOf(index)), {
            pack: `${name}.pack`,
            offset: entries[first + at].offset,
            size: sizes[index],
          });
        }
      }
      await files.remove(options.path);
    }
    for (const pack of superseded) {
      await files.remove(pack.replace(/\.pack$/, ".idx")).catch(() => undefined);
      await files.remove(pack).catch(() => undefined);
    }
  } catch (error) {
    // Leave nothing half done behind: sync would carry it to the container.
    for (const path of temporaries) await files.remove(path).catch(() => undefined);
    for (const pack of written) {
      await files.remove(pack).catch(() => undefined);
      await files.remove(pack.replace(/\.pack$/, ".idx")).catch(() => undefined);
    }
    throw error;
  } finally {
    for (const path of scratch.values()) await files.remove(path).catch(() => undefined);
  }
  return { packs: written, large };
}
