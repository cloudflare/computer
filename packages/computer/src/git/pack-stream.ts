// Reads the blobs of a protocol-v2 `fetch` response as it arrives, so one
// request can carry every file of a commit without the pack being resident.
//
// Only the bytes of the object being read are held: its deflated bytes, at
// most zlib's bound of its stated size, and the blob they inflate to. A delta
// is resolved against a blob earlier in the same pack, as its base always is in
// a pack that is not thin, from a cache of recent blobs bounded by bytes.
//
// A base that has left the cache is read back with `readBase`, from wherever
// the caller put it. A delta whose base cannot be had either way, or that does
// not apply to it, is stepped over, and the caller fetches its blob some other
// way. A blob whose deflated bytes run past `maxDeflatedBytes`, as the batches'
// transfer cap counts it, or that inflates or is rebuilt past `maxInflatedBytes`,
// is never held: its oid is hashed as it streams, and the caller is told its size.
// An object that inflates past the size it states, a malformed side-band, and a
// pack that breaks off end the read.

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { createInflate, inflateSync } from "node:zlib";

import { GitError } from "./errors";

const decoder = new TextDecoder();

const BLOB = 3;
const OFS_DELTA = 6;
const REF_DELTA = 7;
/** The most an object's header, with an ofs-delta's distance or a ref-delta's base, takes. */
const HEADER_BYTES = 64;
/** Inflating a part-read object is tried again each time this many more of its bytes arrive, doubling. */
const FIRST_ATTEMPT_BYTES = 64 * 1024;
/** The bytes handed to the inflate that steps over an object, at a time. */
const STEP_BYTES = 64 * 1024;
/** A chunk left mostly unread is copied once it is larger than this, so the rest of it can be freed. */
const COMPACT_BYTES = 1024 * 1024;

// With `info`, inflateSync returns the output and the engine, whose bytesWritten
// is the input it consumed: where the next object starts. @types/node declares
// only the Buffer it returns without.
const inflateWithInfo = inflateSync as unknown as (
  input: Uint8Array,
  options: { info: true; maxOutputLength: number },
) => { buffer: Buffer; engine: { bytesWritten: number } };

export type ApplyDeltaFn = (delta: Buffer, source: Buffer) => Buffer;

/** Bytes queued in arrival order, read from the front. */
class ByteQueue {
  private chunks: Uint8Array[] = [];
  length = 0;

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.chunks.push(chunk);
    this.length += chunk.byteLength;
  }

  /** The first `n` bytes, joined into one chunk so that reading them again is free. */
  peek(n: number): Uint8Array {
    n = Math.min(n, this.length);
    if (this.chunks[0] && this.chunks[0].byteLength >= n) return this.chunks[0].subarray(0, n);
    const joined = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      const chunk = this.chunks.shift();
      if (!chunk) break;
      const used = Math.min(chunk.byteLength, n - at);
      joined.set(chunk.subarray(0, used), at);
      at += used;
      if (used < chunk.byteLength) this.chunks.unshift(chunk.subarray(used));
    }
    this.chunks.unshift(joined);
    return joined;
  }

  skip(n: number): void {
    this.length -= n;
    while (n > 0) {
      const chunk = this.chunks[0];
      if (chunk.byteLength <= n) {
        n -= chunk.byteLength;
        this.chunks.shift();
      } else {
        const rest = chunk.subarray(n);
        // A joined chunk would otherwise stay whole while its last bytes wait.
        const unread =
          rest.byteLength * 2 < rest.buffer.byteLength && rest.buffer.byteLength > COMPACT_BYTES;
        this.chunks[0] = unread ? rest.slice() : rest;
        n = 0;
      }
    }
  }
}

/**
 * The packfile section of a v2 `fetch` response, demultiplexed from its
 * side-band as the body arrives.
 */
class PackStream {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly raw = new ByteQueue();
  readonly pack = new ByteQueue();
  private inPack = false;
  /** The body ended, or the packfile section did. */
  done = false;

  constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.getReader();
  }

  /** Reads until `pack` holds `n` bytes or nothing more will arrive. */
  async fill(n: number): Promise<void> {
    while (this.pack.length < n && !this.done) {
      const { done, value } = await this.reader.read();
      if (done) {
        this.done = true;
        break;
      }
      this.raw.push(value);
      this.demux();
    }
  }

  async cancel(): Promise<void> {
    await this.reader.cancel().catch(() => undefined);
  }

  private demux(): void {
    while (this.raw.length >= 4) {
      const prefix = decoder.decode(this.raw.peek(4));
      // parseInt would read "00zz" as a flush.
      if (!/^[0-9a-f]{4}$/i.test(prefix)) {
        this.done = true;
        return;
      }
      const length = Number.parseInt(prefix, 16);
      if (length < 4) {
        // A flush ends the packfile section; a delimiter or response-end only separates sections.
        this.raw.skip(4);
        if (length === 0 && this.inPack) this.done = true;
        continue;
      }
      if (this.raw.length < length) return;
      const line = this.raw.peek(length).subarray(4);
      if (!this.inPack) {
        this.inPack = decoder.decode(line).trim() === "packfile";
      } else if (line[0] === 1) {
        // Copied, so the joined chunk it came from is not kept alive by it.
        this.pack.push(line.slice(1));
      } else if (line[0] === 3) {
        throw new GitError(
          "EREMOTE",
          `the remote refused the fetch: ${decoder.decode(line.subarray(1)).trim()}`,
        );
      }
      this.raw.skip(length);
    }
  }
}

/** Recent blobs, by pack offset and by oid, for resolving deltas; bounded by bytes. */
class BaseCache {
  private readonly byOffset = new Map<number, { oid: string; blob: Buffer }>();
  private readonly offsetOf = new Map<string, number>();
  private bytes = 0;

  constructor(private readonly maxBytes: number) {}

  add(offset: number, oid: string, blob: Buffer): void {
    this.byOffset.set(offset, { oid, blob });
    this.offsetOf.set(oid, offset);
    this.bytes += blob.byteLength;
    for (const [kept, entry] of this.byOffset) {
      if (this.bytes <= this.maxBytes) break;
      this.byOffset.delete(kept);
      this.offsetOf.delete(entry.oid);
      this.bytes -= entry.blob.byteLength;
    }
  }

  /** A use moves the base to the back, as the newest. */
  at(offset: number): Buffer | undefined {
    const entry = this.byOffset.get(offset);
    if (!entry) return undefined;
    this.byOffset.delete(offset);
    this.byOffset.set(offset, entry);
    return entry.blob;
  }

  of(oid: string): Buffer | undefined {
    const offset = this.offsetOf.get(oid);
    return offset === undefined ? undefined : this.at(offset);
  }
}

export interface StreamBlobsOptions {
  /** The most deflated bytes one object may arrive in; a blob in more is stepped over. */
  maxDeflatedBytes: number;
  /** The largest an object may inflate, or a delta rebuild, to; a larger blob is stepped over. */
  maxInflatedBytes: number;
  /** A blob handed to `onBlob` earlier, read back when it has left the cache. */
  readBase?: (oid: string) => Promise<Uint8Array | undefined>;
  /** A wanted blob over either limit, stepped over, with its size. Without it, such a blob is skipped. */
  onOversize?: (oid: string, size: number) => Promise<void>;
  /** Blobs kept to resolve deltas against. */
  baseCacheBytes: number;
  /** Git delta decoder (from isomorphic-git). */
  applyDelta: ApplyDeltaFn;
}

/**
 * Hands each wanted blob of `body`, a v2 `fetch` response, to `onBlob` as it
 * arrives, in pack order, and returns when the pack ends or an object cannot
 * be read. Throws only what `onBlob` and `onOversize` throw and the remote's
 * own refusals. A body that fails part way, a malformed side-band, an object
 * that inflates past its stated size, and one that is not a blob end the read;
 * a delta that does not apply to its base, and one whose base `readBase`
 * cannot give back, are stepped over. The body is cancelled if the read stops
 * early.
 */
export async function streamBlobs(
  body: ReadableStream<Uint8Array>,
  wanted: ReadonlySet<string>,
  onBlob: (oid: string, blob: Buffer) => Promise<void>,
  {
    maxDeflatedBytes,
    maxInflatedBytes,
    baseCacheBytes,
    onOversize,
    readBase,
    applyDelta,
  }: StreamBlobsOptions,
): Promise<void> {
  const stream = new PackStream(body);
  const bases = new BaseCache(baseCacheBytes);
  // Every blob's oid by its offset, and back, for a base no longer cached.
  const oidAt = new Map<number, string>();
  const offsetOf = new Set<string>();
  const uncached = async (oid: string | undefined): Promise<Buffer | undefined> => {
    // A base that cannot be read back is one that was not had.
    const blob =
      oid !== undefined && offsetOf.has(oid)
        ? await readBase?.(oid).catch(() => undefined)
        : undefined;
    return blob && Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  };
  try {
    const fill = async (n: number) => {
      try {
        await stream.fill(n);
      } catch (error) {
        if (error instanceof GitError) throw error;
        // A connection that drops is a pack that ended early.
        stream.done = true;
      }
    };
    const { pack } = stream;

    /**
     * Reads past an object's deflated bytes, which start `at` bytes into the
     * queue, and answers how many it used, or undefined if the pack broke
     * off. `hash`, when given, sees what they inflate to.
     */
    const step = async (
      at: number,
      size: number,
      hash?: ReturnType<typeof createHash>,
    ): Promise<number | undefined> => {
      pack.skip(at);
      const inflator = createInflate({ chunkSize: STEP_BYTES });
      let inflated = 0;
      let ended = false;
      let failed = false;
      inflator.on("data", (chunk: Buffer) => {
        inflated += chunk.byteLength;
        if (inflated > size) {
          failed = true;
          return;
        }
        hash?.update(chunk);
      });
      inflator.on("end", () => {
        ended = true;
      });
      inflator.on("error", () => {
        failed = true;
      });
      let used = at;
      try {
        while (!ended && !failed) {
          await fill(1);
          if (pack.length === 0) return undefined;
          const chunk = pack.peek(Math.min(pack.length, STEP_BYTES));
          const before = inflator.bytesWritten;
          await new Promise<void>((resolve) => {
            const done = () => {
              inflator.off("end", done);
              inflator.off("error", done);
              resolve();
            };
            inflator.once("end", done);
            inflator.once("error", done);
            inflator.write(chunk, done);
          });
          if (failed || inflated > size) return undefined;
          const read = inflator.bytesWritten - before;
          pack.skip(read);
          used += read;
        }
        return failed || !ended ? undefined : used;
      } finally {
        inflator.destroy();
      }
    };

    await fill(12);
    if (pack.length < 12 || decoder.decode(pack.peek(4)) !== "PACK") return;
    const header = pack.peek(12);
    const count = ((header[8] << 24) | (header[9] << 16) | (header[10] << 8) | header[11]) >>> 0;
    pack.skip(12);
    let offset = 12;

    for (let object = 0; object < count; object++) {
      await fill(HEADER_BYTES);
      const head = pack.peek(HEADER_BYTES);
      let at = 0;
      let byte = head[at++];
      const type = (byte >> 4) & 7;
      let size = byte & 0x0f;
      for (let scale = 16; byte & 0x80; scale *= 128) {
        if (at >= head.byteLength) return;
        byte = head[at++];
        size += (byte & 0x7f) * scale;
      }
      let base: Buffer | undefined;
      if (type === OFS_DELTA) {
        if (at >= head.byteLength) return;
        byte = head[at++];
        let distance = byte & 0x7f;
        while (byte & 0x80) {
          if (at >= head.byteLength) return;
          byte = head[at++];
          distance = (distance + 1) * 128 + (byte & 0x7f);
        }
        base = bases.at(offset - distance) ?? (await uncached(oidAt.get(offset - distance)));
      } else if (type === REF_DELTA) {
        if (at + 20 > head.byteLength) return;
        const baseOid = [...head.subarray(at, at + 20)]
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        base = bases.of(baseOid) ?? (await uncached(baseOid));
        at += 20;
      } else if (type !== BLOB) return;
      /** Steps over this object, telling the caller of it if it is a wanted blob. */
      const stepOver = async (): Promise<boolean> => {
        const hash = type === BLOB ? createHash("sha1").update(`blob ${size}\0`) : undefined;
        const used = await step(at, size, hash);
        if (used === undefined) return false;
        offset += used;
        const oid = hash?.digest("hex");
        if (oid && wanted.has(oid)) await onOversize?.(oid, size);
        return true;
      };
      if ((type !== BLOB && !base) || size > maxInflatedBytes) {
        if (!(await stepOver())) return;
        continue;
      }

      // zlib's compressBound: a deflated object is never longer. Tried as its
      // bytes arrive, doubling, so a well-compressed object is not held until
      // its bound has arrived, and the attempts cost twice its bytes at most.
      const bound = at + size + (size >> 12) + (size >> 14) + (size >> 25) + 13;
      // No more is held than one object may arrive in.
      const limit = Math.min(bound, at + maxDeflatedBytes);
      let attempt = Math.min(limit, at + FIRST_ATTEMPT_BYTES);
      let inflated: ReturnType<typeof inflateWithInfo> | undefined;
      let deflatedPastLimit = false;
      for (;;) {
        await fill(attempt);
        try {
          // Bounded, so an object that inflates past its stated size fails
          // here rather than after it has filled memory.
          inflated = inflateWithInfo(pack.peek(limit).subarray(at), {
            info: true,
            maxOutputLength: Math.max(1, size),
          });
          break;
        } catch {
          if (stream.done && pack.length < attempt) return;
          if (attempt >= limit) {
            if (limit === bound) return;
            deflatedPastLimit = true;
            break;
          }
          attempt = Math.min(limit, attempt * 2);
        }
      }
      if (deflatedPastLimit || !inflated) {
        if (!(await stepOver())) return;
        continue;
      }
      if (inflated.buffer.byteLength !== size) return;
      const consumed = at + inflated.engine.bytesWritten;
      pack.skip(consumed);
      let blob = inflated.buffer;
      if (base) {
        const sizes = deltaSizes(inflated.buffer);
        if (!sizes || sizes.base !== base.byteLength) {
          offset += consumed;
          continue;
        }
        if (sizes.target > maxInflatedBytes) {
          // Hashed as it would be rebuilt, so it is never held.
          const hash = createHash("sha1").update(`blob ${sizes.target}\0`);
          const oid = hashDelta(inflated.buffer, sizes.at, base, sizes.target, hash)
            ? hash.digest("hex")
            : undefined;
          if (oid && wanted.has(oid)) await onOversize?.(oid, sizes.target);
          offset += consumed;
          continue;
        }
        if (base.byteLength + sizes.target > maxInflatedBytes) {
          // Target itself is within the limit, but holding base + target together
          // would exceed it. Skip without marking oversize so the caller fetches
          // this blob alone (undeltified).
          offset += consumed;
          continue;
        }
        try {
          blob = applyDelta(inflated.buffer, base);
        } catch {
          offset += consumed;
          continue;
        }
      }
      const oid = createHash("sha1").update(`blob ${blob.byteLength}\0`).update(blob).digest("hex");
      if (!wanted.has(oid)) {
        bases.add(offset, oid, blob);
      } else {
        await onBlob(oid, blob);
        bases.add(offset, oid, blob);
        // Only a blob handed on can be read back.
        oidAt.set(offset, oid);
        offsetOf.add(oid);
      }
      offset += consumed;
    }
  } finally {
    await stream.cancel();
  }
}

/** A delta's header: the size of the base it applies to, of the blob it rebuilds, and where its instructions start. */
function deltaSizes(delta: Uint8Array): { base: number; target: number; at: number } | undefined {
  let at = 0;
  const varint = (): number | undefined => {
    let value = 0;
    for (let scale = 1; scale <= 2 ** 49; scale *= 128) {
      if (at >= delta.byteLength) return undefined;
      const byte = delta[at++];
      value += (byte & 0x7f) * scale;
      if (!(byte & 0x80)) return value;
    }
    return undefined;
  };
  const base = varint();
  const target = varint();
  return base === undefined || target === undefined ? undefined : { base, target, at };
}

/**
 * Feeds `hash` the blob `delta` rebuilds from `base`, a piece at a time, so
 * the blob is never held, and answers whether the delta's instructions were
 * valid and rebuilt `target` bytes. The instructions are git's: a copy from
 * the base names its offset and size in the bytes its flags select, and an
 * insert carries its own bytes.
 */
function hashDelta(
  delta: Uint8Array,
  at: number,
  base: Uint8Array,
  target: number,
  hash: ReturnType<typeof createHash>,
): boolean {
  let written = 0;
  while (at < delta.byteLength) {
    const op = delta[at++];
    if (op & 0x80) {
      let offset = 0;
      let size = 0;
      for (let bit = 0; bit < 4; bit++) {
        if (op & (1 << bit)) offset += (delta[at++] ?? 0) * 2 ** (8 * bit);
      }
      for (let bit = 0; bit < 3; bit++) {
        if (op & (0x10 << bit)) size += (delta[at++] ?? 0) * 2 ** (8 * bit);
      }
      if (size === 0) size = 0x10000;
      // Checked before hashing, so a delta of many copies stops at its stated size.
      if (at > delta.byteLength || offset + size > base.byteLength || written + size > target) {
        return false;
      }
      hash.update(base.subarray(offset, offset + size));
      written += size;
    } else if (op > 0) {
      if (at + op > delta.byteLength || written + op > target) return false;
      hash.update(delta.subarray(at, at + op));
      at += op;
      written += op;
    } else {
      return false;
    }
  }
  return written === target;
}
