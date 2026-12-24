// Read objects from a repository's own object store, a piece at a time.
//
// A fetch into an existing repository asks for a thin pack: its deltas
// may name a base the repository already has instead of one in the
// pack. `LocalObjects` finds such a base, loose or in a pack, and
// rebuilds it without holding a large one in memory: an object up to
// `largeObjectSize` comes back whole, and a larger one is written to a
// scratch file that a delta can then read from anywhere. Objects in a
// pack may themselves be deltas, against an earlier entry of the same
// pack or against any object by ID, and are rebuilt the same way, base
// first.

import { constants, inflateSync } from "node:zlib";

import { applyDelta, DeltaApplier, deltaSizes } from "./delta";
import { FileReader, FileWriter, type PackFiles } from "./files";
import {
  BLOB,
  hex,
  parseEntryHeader,
  randomSuffix,
  REF_DELTA,
  TAG,
  TYPE_CODES,
  u32,
} from "./format";
import { inflateStreaming, inflateWhole } from "./inflate";
import type { LargeBlob } from "./store";

/** An object read from the repository. */
export interface LocalObject {
  type: number;
  size: number;
  /** The object, when it is no larger than `largeObjectSize`. */
  bytes?: Uint8Array;
  /** A scratch file holding the object, when it is larger. */
  file?: FileReader;
}

export interface LocalObjectsOptions {
  files: PackFiles;
  /** The repository's `.git` directory. */
  gitdir: string;
  /** Objects larger than this go to scratch files rather than memory. */
  largeObjectSize: number;
}

/** Deltas up to this size are inflated whole. */
const DELTA_WHOLE_LIMIT = 16 * 1024 * 1024;

interface PackIndexFile {
  pack: string;
  index: FileReader;
  count: number;
  fanout: Uint32Array;
  reader?: FileReader;
}

interface Sink {
  start(type: number, size: number): Promise<void>;
  write(bytes: Uint8Array): Promise<void>;
  finish(): Promise<LocalObject>;
  discard(): Promise<void>;
}

/** Hands an object's bytes on as they come. */
class StreamSink implements Sink {
  readonly #onData: (bytes: Uint8Array) => void | Promise<void>;
  type = 0;
  size = -1;

  constructor(onData: (bytes: Uint8Array) => void | Promise<void>) {
    this.#onData = onData;
  }

  async start(type: number, size: number): Promise<void> {
    this.type = type;
    this.size = size;
  }

  async write(bytes: Uint8Array): Promise<void> {
    await this.#onData(bytes);
  }

  async finish(): Promise<LocalObject> {
    return { type: this.type, size: this.size };
  }

  async discard(): Promise<void> {}
}

/** Collects an object's bytes, in memory or in a scratch file by size. */
class ObjectSink implements Sink {
  readonly #limit: number;
  readonly #files: PackFiles;
  readonly #scratch: string;
  #bytes?: Uint8Array;
  #writer?: FileWriter;
  #at = 0;
  type = 0;
  size = -1;

  constructor(files: PackFiles, scratch: string, limit: number) {
    this.#files = files;
    this.#scratch = scratch;
    this.#limit = limit;
  }

  async start(type: number, size: number): Promise<void> {
    this.type = type;
    this.size = size;
    if (size <= this.#limit) this.#bytes = new Uint8Array(size);
    else this.#writer = await FileWriter.create(this.#files, this.#scratch);
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (this.#at + bytes.byteLength > this.size)
      throw new Error("object is longer than its header says");
    if (this.#bytes) this.#bytes.set(bytes, this.#at);
    else await this.#writer?.write(bytes);
    this.#at += bytes.byteLength;
  }

  async finish(): Promise<LocalObject> {
    if (this.#at !== this.size) throw new Error("object is shorter than its header says");
    if (this.#bytes) return { type: this.type, size: this.size, bytes: this.#bytes };
    await this.#writer?.close();
    return {
      type: this.type,
      size: this.size,
      file: new FileReader(this.#files, this.#scratch, this.size),
    };
  }

  /** Remove the scratch file, if there is one. */
  async discard(): Promise<void> {
    if (this.#writer) await this.#files.remove(this.#scratch).catch(() => undefined);
  }
}

export class LocalObjects {
  readonly #files: PackFiles;
  readonly #gitdir: string;
  readonly #limit: number;
  #packs?: Promise<PackIndexFile[]>;

  constructor(options: LocalObjectsOptions) {
    this.#files = options.files;
    this.#gitdir = options.gitdir;
    this.#limit = options.largeObjectSize;
  }

  /** Read the object `oid`, or undefined if the repository lacks it. */
  async read(oid: string): Promise<LocalObject | undefined> {
    const loose = await this.#readLoose(oid);
    if (loose !== undefined) return loose;
    for (const pack of await this.#listPacks()) {
      const offset = await this.#find(pack, oid);
      if (offset !== undefined) return this.#readPacked(pack, offset);
    }
    return undefined;
  }

  /** Stream the object whose entry is at `offset` in `pack`, a piece at a time. */
  async stream(
    pack: string,
    offset: number,
    onData: (bytes: Uint8Array) => void | Promise<void>,
  ): Promise<void> {
    const found = (await this.#listPacks()).find((candidate) => candidate.pack === pack);
    if (found === undefined) throw new Error(`${pack} has no index`);
    await this.#readPacked(found, offset, new StreamSink(onData));
  }

  /** Remove an object's scratch file, if it has one. */
  async release(object: LocalObject): Promise<void> {
    if (object.file) await this.#files.remove(object.file.path).catch(() => undefined);
  }

  #sink(): ObjectSink {
    return new ObjectSink(
      this.#files,
      `${this.#gitdir}/objects/pack/tmp_object_${randomSuffix()}`,
      this.#limit,
    );
  }

  async #readLoose(oid: string): Promise<LocalObject | undefined> {
    const path = `${this.#gitdir}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
    let size: number;
    try {
      size = await this.#files.size(path);
    } catch {
      return undefined;
    }
    const reader = new FileReader(this.#files, path, size);
    const sink = this.#sink();
    // The object's header, "<type> <size>\0", comes first.
    let header: number[] | undefined = [];
    try {
      await inflateStreaming(reader, 0, async (bytes) => {
        let rest = bytes;
        if (header !== undefined) {
          const end = bytes.indexOf(0);
          if (end < 0) {
            header.push(...bytes);
            if (header.length > 64) throw new Error(`loose object ${oid} has a bad header`);
            return;
          }
          header.push(...bytes.subarray(0, end));
          const match = /^(\w+) (\d+)$/.exec(String.fromCharCode(...header));
          const type = match ? TYPE_CODES[match[1]] : undefined;
          if (!match || type === undefined) throw new Error(`loose object ${oid} has a bad header`);
          header = undefined;
          await sink.start(type, Number(match[2]));
          rest = bytes.subarray(end + 1);
        }
        await sink.write(rest);
      });
      if (header !== undefined) throw new Error(`loose object ${oid} is truncated`);
      return await sink.finish();
    } catch (error) {
      await sink.discard();
      throw error;
    }
  }

  #listPacks(): Promise<PackIndexFile[]> {
    this.#packs ??= (async () => {
      const dir = `${this.#gitdir}/objects/pack`;
      let names: string[];
      try {
        names = await this.#files.list(dir);
      } catch {
        return [];
      }
      const packs: PackIndexFile[] = [];
      for (const name of names.filter((entry) => /^pack-[0-9a-f]+\.idx$/.test(entry)).sort()) {
        const path = `${dir}/${name}`;
        const index = new FileReader(this.#files, path, await this.#files.size(path));
        const head = await index.read(0, 8 + 1024);
        if (u32(head, 0) !== 0xff744f63 || u32(head, 4) !== 2) {
          throw new Error(`${path} is not a version 2 pack index`);
        }
        const fanout = new Uint32Array(256);
        for (let byte = 0; byte < 256; byte++) fanout[byte] = u32(head, 8 + byte * 4);
        packs.push({
          pack: path.replace(/\.idx$/, ".pack"),
          index,
          count: fanout[255],
          fanout,
        });
      }
      return packs;
    })();
    return this.#packs;
  }

  /** The offset of `oid` in `pack`, found by binary search of its index. */
  async #find(pack: PackIndexFile, oid: string): Promise<number | undefined> {
    const target = Buffer.from(oid, "hex");
    const first = target[0];
    let low = first === 0 ? 0 : pack.fanout[first - 1];
    let high = pack.fanout[first] - 1;
    const names = 8 + 1024;
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const name = await pack.index.read(names + middle * 20, 20);
      const order = Buffer.compare(name, target);
      if (order === 0) {
        const offsets = names + pack.count * 24;
        const offset = u32(await pack.index.read(offsets + middle * 4, 4), 0);
        if (!(offset & 0x80000000)) return offset;
        const wide = names + pack.count * 28 + (offset & 0x7fffffff) * 8;
        const bytes = await pack.index.read(wide, 8);
        return u32(bytes, 0) * 2 ** 32 + u32(bytes, 4);
      }
      if (order < 0) low = middle + 1;
      else high = middle - 1;
    }
    return undefined;
  }

  async #readPacked(
    pack: PackIndexFile,
    offset: number,
    sink: Sink = this.#sink(),
  ): Promise<LocalObject> {
    pack.reader ??= new FileReader(this.#files, pack.pack, await this.#files.size(pack.pack));
    const reader = pack.reader;
    const head = parseEntryHeader(
      await reader.read(offset, Math.min(32, reader.size - offset)),
      offset,
    );
    const start = offset + head.length;
    try {
      if (head.kind <= TAG) {
        await sink.start(head.kind, head.size);
        if (head.size <= this.#limit) {
          await sink.write((await inflateWhole(reader, start, head.size)).bytes);
        } else {
          await inflateStreaming(reader, start, (bytes) => sink.write(bytes));
        }
        return await sink.finish();
      }
      const base =
        head.baseOffset !== undefined
          ? await this.#readPacked(pack, head.baseOffset)
          : await this.read(head.baseOid ?? "");
      if (base === undefined) throw new Error(`delta base ${head.baseOid} is missing`);
      try {
        if (head.size <= DELTA_WHOLE_LIMIT) {
          const delta = (await inflateWhole(reader, start, head.size)).bytes;
          const { resultSize } = deltaSizes(delta);
          await sink.start(base.type, resultSize);
          if (base.bytes && resultSize <= this.#limit) {
            await sink.write(applyDelta(base.bytes, delta));
          } else {
            const applier = new DeltaApplier(base.size, readerOf(base), (bytes) =>
              sink.write(bytes),
            );
            await applier.push(delta);
            applier.finish();
          }
        } else {
          // Hold the first pieces back until the delta's header is in.
          let applier: DeltaApplier | undefined;
          let pending: Uint8Array[] = [];
          let held = 0;
          const begin = async () => {
            const first = Buffer.concat(pending);
            await sink.start(base.type, deltaSizes(first).resultSize);
            applier = new DeltaApplier(base.size, readerOf(base), (piece) => sink.write(piece));
            pending = [];
            await applier.push(first);
          };
          await inflateStreaming(reader, start, async (bytes) => {
            if (applier !== undefined) return applier.push(bytes);
            pending.push(bytes.slice());
            held += bytes.byteLength;
            if (held >= 20) await begin();
          });
          if (applier === undefined) await begin();
          applier?.finish();
        }
        return await sink.finish();
      } finally {
        await this.release(base);
      }
    } catch (error) {
      await sink.discard();
      throw error;
    }
  }
}

/** Ranged reads of an object, from memory or its scratch file. */
export function readerOf(
  object: LocalObject,
): (position: number, length: number) => Promise<Uint8Array> {
  const { bytes, file } = object;
  if (bytes) return async (position, length) => bytes.subarray(position, position + length);
  if (file) return (position, length) => file.read(position, length);
  throw new Error("object has no content");
}

/**
 * The large blobs in the repository's large-object packs (see
 * ./store.ts), by object ID: the packs whose first entry is a whole
 * blob over `largeObjectSize`. A pull after a separate fetch finds what
 * to stream here.
 */
export async function largeBlobsOnDisk(
  files: PackFiles,
  gitdir: string,
  largeObjectSize: number,
): Promise<Map<string, LargeBlob>> {
  const dir = `${gitdir}/objects/pack`;
  const found = new Map<string, LargeBlob>();
  let names: string[];
  try {
    names = await files.list(dir);
  } catch {
    return found;
  }
  for (const name of names) {
    if (!/^pack-[0-9a-f]+\.idx$/.test(name)) continue;
    const pack = `${dir}/${name.replace(/\.idx$/, ".pack")}`;
    let first;
    try {
      first = parseEntryHeader(await files.read(pack, 12, 16), 12);
    } catch {
      continue;
    }
    if (first.kind !== BLOB || first.size <= largeObjectSize) continue;
    const path = `${dir}/${name}`;
    const index = await files.read(path, 0, await files.size(path));
    if (u32(index, 0) !== 0xff744f63 || u32(index, 4) !== 2) continue;
    const count = u32(index, 8 + 255 * 4);
    const oidsAt = 8 + 1024;
    const offsetsAt = oidsAt + count * 24;
    for (let at = 0; at < count; at++) {
      const offset = u32(index, offsetsAt + at * 4);
      if (offset & 0x80000000) continue;
      const head = await files.read(pack, offset, 1024);
      const entry = parseEntryHeader(head, offset);
      let size = entry.size;
      if (entry.kind === REF_DELTA) {
        // A delta starts with its result's size: inflate just that far.
        const start = inflateSync(head.subarray(entry.length), {
          finishFlush: constants.Z_SYNC_FLUSH,
        });
        size = deltaSizes(start).resultSize;
      } else if (entry.kind !== BLOB) {
        continue;
      }
      found.set(hex(index.subarray(oidsAt + at * 20, oidsAt + at * 20 + 20)), {
        pack,
        offset,
        size,
      });
    }
  }
  return found;
}
