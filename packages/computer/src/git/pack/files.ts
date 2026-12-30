// Positional reads and writes for the streaming clone.
//
// isomorphic-git reads and writes whole files, which is why it holds a
// whole packfile, or a whole object, in memory. The streaming clone
// reads and writes ranges instead, so a file of any size passes through
// a bounded window. `PackFiles` is the little it needs: the workspace's
// SQLite provider has it natively (`providerFiles`).

import type { SQLiteWorkspaceProvider } from "@cloudflare/dofs";

export interface PackFiles {
  /** Create `path`, or empty it if it exists. Its parent must exist. */
  create(path: string, mode?: number): Promise<void>;
  /**
   * Write `bytes` at `position`, growing the file as needed. The caller
   * may reuse `bytes` once this resolves.
   */
  write(path: string, bytes: Uint8Array, position: number): Promise<void>;
  /** Up to `length` bytes from `position`; fewer only at the end of the file. */
  read(path: string, position: number, length: number): Promise<Uint8Array>;
  size(path: string): Promise<number>;
  /** Create a directory and any missing parents. */
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  list(path: string): Promise<string[]>;
}

export function providerFiles(provider: SQLiteWorkspaceProvider): PackFiles {
  return {
    async create(path, mode) {
      provider.writeFileSync(path, "", mode === undefined ? undefined : { mode });
    },
    async write(path, bytes, position) {
      provider.writeRangeSync(path, bytes, position);
    },
    async read(path, position, length) {
      return provider.readRangeSync(path, position, length);
    },
    async size(path) {
      return provider.statSync(path).size;
    },
    async mkdir(path) {
      provider.mkdirSync(path, { recursive: true });
    },
    async rename(from, to) {
      provider.renameSync(from, to);
    },
    async remove(path) {
      provider.unlinkSync(path);
    },
    async list(path) {
      return provider.readdirSync(path) as string[];
    },
  };
}

/**
 * The workspace stores files in 512 KiB chunks, so writes of exactly
 * that size, at offsets that are multiples of it, each replace one
 * chunk and never rewrite a neighbour.
 */
const WRITE_CHUNK = 512 * 1024;

/** Appends to a file in `WRITE_CHUNK`-sized, aligned writes. */
export class FileWriter {
  readonly #files: PackFiles;
  readonly #path: string;
  #buffer: Uint8Array = new Uint8Array(WRITE_CHUNK);
  #buffered = 0;
  #flushed = 0;

  private constructor(files: PackFiles, path: string) {
    this.#files = files;
    this.#path = path;
  }

  static async create(files: PackFiles, path: string, mode?: number): Promise<FileWriter> {
    await files.create(path, mode);
    return new FileWriter(files, path);
  }

  get path(): string {
    return this.#path;
  }

  get position(): number {
    return this.#flushed + this.#buffered;
  }

  async write(bytes: Uint8Array): Promise<void> {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const take = Math.min(WRITE_CHUNK - this.#buffered, bytes.byteLength - offset);
      this.#buffer.set(bytes.subarray(offset, offset + take), this.#buffered);
      this.#buffered += take;
      offset += take;
      if (this.#buffered === WRITE_CHUNK) await this.#flush();
    }
  }

  /** Write what is buffered. The writer can't be used afterwards. */
  async close(): Promise<void> {
    if (this.#buffered > 0) await this.#flush();
  }

  async #flush(): Promise<void> {
    // `write` has used the bytes by the time it resolves, so the
    // buffer is reused rather than left for the garbage collector.
    await this.#files.write(this.#path, this.#buffer.subarray(0, this.#buffered), this.#flushed);
    this.#flushed += this.#buffered;
    this.#buffered = 0;
  }
}

/** Reads ranges of a file through one bounded read-ahead window. */
export class FileReader {
  static readonly WINDOW = WRITE_CHUNK;

  readonly #files: PackFiles;
  readonly #path: string;
  readonly size: number;
  readonly #windowSize: number;
  #window: Uint8Array = new Uint8Array(0);
  #windowStart = 0;

  /** `window` is how much a read past the window reads ahead; smaller suits reads all over the file. */
  constructor(files: PackFiles, path: string, size: number, window = FileReader.WINDOW) {
    this.#files = files;
    this.#path = path;
    this.size = size;
    this.#windowSize = window;
  }

  get path(): string {
    return this.#path;
  }

  /**
   * `length` bytes from `position`, fewer only at the end of the file.
   * The result may share memory with the window. A window is never
   * changed once read, only replaced, so the result stays valid.
   */
  async read(position: number, length: number): Promise<Uint8Array> {
    const end = Math.min(position + length, this.size);
    if (position >= end) return new Uint8Array(0);
    const windowEnd = this.#windowStart + this.#window.byteLength;
    if (position < this.#windowStart || end > windowEnd) {
      const want = Math.min(Math.max(end - position, this.#windowSize), this.size - position);
      this.#window = await this.#files.read(this.#path, position, want);
      this.#windowStart = position;
      if (this.#window.byteLength < end - position) {
        throw new Error(`${this.#path} ended at ${position + this.#window.byteLength}`);
      }
    }
    return this.#window.subarray(position - this.#windowStart, end - this.#windowStart);
  }
}
