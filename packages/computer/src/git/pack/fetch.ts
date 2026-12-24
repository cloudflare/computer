// Take the packfile off a fetch response before isomorphic-git reads
// it, for a clone, a fetch or a pull.
//
// isomorphic-git collects a fetched pack into one buffer, writes it,
// then indexes it in memory, which a Durable Object can't do for a pack
// much bigger than a few tens of megabytes. `interceptPack` wraps the
// HTTP client isomorphic-git is given: when the response to the
// `git-upload-pack` POST comes back, it streams the pack to a file,
// checking its checksum on the way, and stores it with `storePack`.
// isomorphic-git then gets the same response with an empty pack in
// place of the real one, so it still does everything else a clone does
// (the negotiation, shallow commits, refs, config, HEAD) and skips only
// the pack, which is already in place.
//
// isomorphic-git doesn't ask for a thin pack, one whose deltas may be
// against objects the repository already has, because it can't fill
// one in. `storePack` can, so when the server offers `thin-pack` the
// request asks for it: a fetch of a small change to a large file then
// brings a small delta rather than the whole file again.

import { createHash } from "node:crypto";

import type { MessageCallback, ProgressCallback } from "../clone";
import type { GitHttpClient, GitHttpRequest } from "../http";
import { FileWriter, type PackFiles } from "./files";
import { storePack, type StoredPack } from "./store";

/** What isomorphic-git's HTTP clients return. */
interface GitHttpResponse {
  url: string;
  method?: string;
  statusCode: number;
  statusMessage?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface InterceptPackOptions {
  files: PackFiles;
  /** The repository's `.git` directory. */
  gitdir: string;
  largeObjectSize?: number;
  packSize?: number;
  onProgress?: ProgressCallback;
  onMessage?: MessageCallback;
}

export interface InterceptedPack {
  http: GitHttpClient;
  /** The stored pack, once the fetch has run. */
  stored(): StoredPack | undefined;
}

const FLUSH = new Uint8Array([0x30, 0x30, 0x30, 0x30]);

/** An empty pack: header with no objects, then its checksum. */
const EMPTY_PACK = (() => {
  const header = new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 0]);
  const pack = new Uint8Array(32);
  pack.set(header);
  pack.set(createHash("sha1").update(header).digest(), 12);
  return pack;
})();

function encodePacket(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.byteLength + 4);
  out.set(new TextEncoder().encode((payload.byteLength + 4).toString(16).padStart(4, "0")));
  out.set(payload, 4);
  return out;
}

// The body as an async iterable, whatever shape the HTTP client gave it.
async function* bodyChunks(body: unknown): AsyncGenerator<Uint8Array> {
  if (body == null) return;
  if (typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function") {
    yield* body as AsyncIterable<Uint8Array>;
  } else if (typeof (body as Iterable<Uint8Array>)[Symbol.iterator] === "function") {
    yield* body as Iterable<Uint8Array>;
  } else if (typeof (body as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      reader.releaseLock();
    }
  } else if (typeof (body as AsyncIterator<Uint8Array>).next === "function") {
    const iterator = body as AsyncIterator<Uint8Array>;
    for (;;) {
      const { value, done } = await iterator.next();
      if (done) return;
      yield value;
    }
  } else {
    throw new Error("unsupported HTTP response body");
  }
}

// pkt-lines from a byte stream: a payload, or null for a flush or
// delimiter. A payload within one chunk is a view of it; only one that
// spans chunks is copied.
async function* packets(
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): AsyncGenerator<Uint8Array | null> {
  // The start of a pkt-line that continues into the next chunk.
  let carry: Uint8Array = new Uint8Array(0);
  for await (let chunk of chunks) {
    if (carry.byteLength > 0) {
      // Complete the carried line from the start of this chunk. If the
      // chunk runs out first, it has all been taken.
      if (carry.byteLength < 4) {
        const take = Math.min(4 - carry.byteLength, chunk.byteLength);
        carry = concat(carry, chunk.subarray(0, take));
        chunk = chunk.subarray(take);
        if (carry.byteLength < 4) continue;
      }
      const length = pktLength(carry, 0);
      if (length < 4) {
        yield null;
      } else {
        const take = Math.min(length - carry.byteLength, chunk.byteLength);
        carry = concat(carry, chunk.subarray(0, take));
        chunk = chunk.subarray(take);
        if (carry.byteLength < length) continue;
        yield carry.subarray(4);
      }
      carry = new Uint8Array(0);
    }
    let at = 0;
    while (chunk.byteLength - at >= 4) {
      const length = pktLength(chunk, at);
      if (length < 4) {
        at += 4;
        yield null;
        continue;
      }
      if (chunk.byteLength - at < length) break;
      yield chunk.subarray(at + 4, at + length);
      at += length;
    }
    // Copy what's left: the body's chunks may be reused.
    carry = chunk.slice(at);
  }
  if (carry.byteLength > 0) throw new Error("the fetch response ends inside a pkt-line");
}

function pktLength(bytes: Uint8Array, at: number): number {
  const digits = String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
  if (!/^[0-9a-f]{4}$/i.test(digits)) throw new Error(`malformed pkt-line length ${digits}`);
  return Number.parseInt(digits, 16);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a);
  out.set(b, a.byteLength);
  return out;
}

/** Writes a pack as it arrives, checking its trailing SHA-1. */
class PackReceiver {
  readonly #writer: FileWriter;
  readonly #hash = createHash("sha1");
  // The last 20 bytes seen, which may be the checksum.
  #tail: Uint8Array = new Uint8Array(0);

  private constructor(writer: FileWriter) {
    this.#writer = writer;
  }

  static async create(files: PackFiles, path: string): Promise<PackReceiver> {
    return new PackReceiver(await FileWriter.create(files, path));
  }

  async push(bytes: Uint8Array): Promise<void> {
    await this.#writer.write(bytes);
    const joined = new Uint8Array(this.#tail.byteLength + Math.min(bytes.byteLength, 20));
    if (bytes.byteLength >= 20) {
      this.#hash.update(this.#tail);
      this.#hash.update(bytes.subarray(0, bytes.byteLength - 20));
      this.#tail = bytes.slice(bytes.byteLength - 20);
      return;
    }
    joined.set(this.#tail);
    joined.set(bytes, this.#tail.byteLength);
    const keep = Math.max(0, joined.byteLength - 20);
    this.#hash.update(joined.subarray(0, keep));
    this.#tail = joined.slice(keep);
  }

  async finish(): Promise<void> {
    await this.#writer.close();
    const actual = this.#hash.digest();
    if (this.#tail.byteLength !== 20 || Buffer.compare(actual, this.#tail) !== 0) {
      throw new Error("the fetched pack is corrupt: its checksum does not match");
    }
  }
}

function isAdvertisement(request: GitHttpRequest): boolean {
  return (
    (request.method ?? "GET").toUpperCase() === "GET" &&
    remotePaths(request.url).some((path) => path.endsWith("/info/refs")) &&
    request.url.includes("git-upload-pack")
  );
}

/** Whether a ref advertisement's capabilities include `thin-pack`. */
async function offersThinPack(body: Uint8Array): Promise<boolean> {
  for await (const packet of packets([body])) {
    if (packet === null) continue;
    const line = new TextDecoder().decode(packet);
    if (line.startsWith("#")) continue;
    // The first ref's line carries the capabilities, after a NUL.
    const nul = line.indexOf("\0");
    return (
      nul >= 0 &&
      line
        .slice(nul + 1)
        .trim()
        .split(" ")
        .includes("thin-pack")
    );
  }
  return false;
}

/** Add `thin-pack` to the capabilities on an upload-pack request's first `want`. */
function askForThinPack(body: Uint8Array): Uint8Array {
  if (body.byteLength < 4) return body;
  const length = pktLength(body, 0);
  if (length < 4 || length > body.byteLength) return body;
  const line = new TextDecoder().decode(body.subarray(4, length));
  const match = /^(want [0-9a-f]{40,64} )(.*?)(\n?)$/s.exec(line);
  if (!match || match[2].split(" ").includes("thin-pack")) return body;
  const rewritten = new TextEncoder().encode(`${match[1]}${match[2]} thin-pack${match[3]}`);
  return concat(encodePacket(rewritten), body.subarray(length));
}

async function collect(body: unknown): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of bodyChunks(body)) chunks.push(chunk);
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

/** The remote's path, also when a CORS proxy carries the remote URL in its query. */
function remotePaths(url: string): string[] {
  const parsed = new URL(url);
  const paths = [parsed.pathname];
  for (const value of parsed.searchParams.values()) {
    try {
      paths.push(new URL(value).pathname);
    } catch {
      // Not a URL.
    }
  }
  return paths;
}

function isFetch(request: GitHttpRequest): boolean {
  return (
    (request.method ?? "GET").toUpperCase() === "POST" &&
    remotePaths(request.url).some((path) => path.endsWith("/git-upload-pack"))
  );
}

/** Report sideband progress the way isomorphic-git does. */
function progressReporter(onProgress?: ProgressCallback, onMessage?: MessageCallback) {
  let partial = "";
  const decoder = new TextDecoder();
  return (bytes: Uint8Array) => {
    if (!onProgress && !onMessage) return;
    partial += decoder.decode(bytes, { stream: true });
    for (let end = partial.search(/[\r\n]/); end >= 0; end = partial.search(/[\r\n]/)) {
      const line = partial.slice(0, end + 1);
      partial = partial.slice(end + 1);
      onMessage?.(line);
      const matches = line.match(/([^:]*).*\((\d+?)\/(\d+?)\)/);
      if (onProgress && matches) {
        onProgress({
          phase: matches[1].trim(),
          loaded: Number.parseInt(matches[2], 10),
          total: Number.parseInt(matches[3], 10),
        });
      }
    }
  };
}

/** Wrap `http` so the next fetch's pack is streamed to disk and stored. */
export function interceptPack(http: GitHttpClient, options: InterceptPackOptions): InterceptedPack {
  let stored: StoredPack | undefined;
  let thinPack = false;
  const progress = progressReporter(options.onProgress, options.onMessage);
  return {
    stored: () => stored,
    http: {
      async request(request) {
        if (isAdvertisement(request)) {
          const response = (await http.request(request)) as GitHttpResponse;
          if (response.statusCode !== 200) return response;
          const body = await collect(response.body);
          thinPack = await offersThinPack(body);
          return { ...response, body: [body] };
        }
        if (!isFetch(request)) return http.request(request);
        const temporary = `${options.gitdir}/objects/pack/tmp_pack_${Buffer.from(
          crypto.getRandomValues(new Uint8Array(8)),
        ).toString("hex")}`;
        // Where the workspace can't write the pack a piece at a time (a
        // passthrough mount) or `.git` isn't a directory, leave the
        // request and its response to isomorphic-git, as before. Decided
        // before asking for a thin pack, which isomorphic-git would store
        // as it came, with bases outside it that Git can't find.
        try {
          await options.files.create(temporary);
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === "ENOTSUP" || code === "ENOTDIR" || code === "ENOENT") {
            return http.request(request);
          }
          throw error;
        }
        let response: GitHttpResponse;
        try {
          if (thinPack && request.body !== undefined) {
            request = { ...request, body: [askForThinPack(await collect(request.body))] };
          }
          response = (await http.request(request)) as GitHttpResponse;
        } catch (error) {
          await options.files.remove(temporary).catch(() => undefined);
          throw error;
        }
        if (response.statusCode !== 200) {
          await options.files.remove(temporary).catch(() => undefined);
          return response;
        }
        const preamble: Uint8Array[] = [];
        let receiver: PackReceiver | undefined;
        try {
          for await (const packet of packets(bodyChunks(response.body))) {
            if (packet === null || packet.byteLength === 0) continue;
            const band = packet[0];
            if (band === 1) {
              receiver ??= await PackReceiver.create(options.files, temporary);
              await receiver.push(packet.subarray(1));
            } else if (band === 2) {
              progress(packet.subarray(1));
            } else if (band === 3) {
              throw new Error(new TextDecoder().decode(packet.subarray(1)).trim());
            } else {
              preamble.push(encodePacket(packet.slice()));
            }
          }
          if (receiver === undefined) {
            await options.files.remove(temporary);
          } else {
            await receiver.finish();
            stored = await storePack({
              files: options.files,
              gitdir: options.gitdir,
              path: temporary,
              largeObjectSize: options.largeObjectSize,
              packSize: options.packSize,
              onProgress: options.onProgress,
            });
          }
        } catch (error) {
          await options.files.remove(temporary).catch(() => undefined);
          throw error;
        }
        const replay =
          receiver === undefined
            ? preamble
            : [...preamble, encodePacket(new Uint8Array([1, ...EMPTY_PACK])), FLUSH];
        return {
          ...response,
          body: (async function* () {
            yield* replay;
          })(),
        };
      },
    },
  };
}
