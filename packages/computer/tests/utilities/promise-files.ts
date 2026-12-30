// `PackFiles` over `node:fs/promises`, for the Node tests.

import type { PackFiles } from "../../src/git/pack/files";

export interface PromiseFs {
  open(
    path: string,
    flags: string,
    mode?: number,
  ): Promise<{
    read(
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number,
    ): Promise<{ bytesRead: number }>;
    write(buffer: Uint8Array, offset: number, length: number, position: number): Promise<unknown>;
    close(): Promise<void>;
  }>;
  stat(path: string): Promise<{ size: number }>;
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
}

export function promiseFiles(fs: PromiseFs): PackFiles {
  return {
    async create(path, mode) {
      await (await fs.open(path, "w", mode)).close();
    },
    async write(path, bytes, position) {
      const handle = await fs.open(path, "r+");
      try {
        await handle.write(bytes, 0, bytes.byteLength, position);
      } finally {
        await handle.close();
      }
    },
    async read(path, position, length) {
      const handle = await fs.open(path, "r");
      try {
        const buffer = new Uint8Array(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(
            buffer,
            filled,
            length - filled,
            position + filled,
          );
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        return filled === length ? buffer : buffer.subarray(0, filled);
      } finally {
        await handle.close();
      }
    },
    async size(path) {
      return (await fs.stat(path)).size;
    },
    async mkdir(path) {
      await fs.mkdir(path, { recursive: true });
    },
    async rename(from, to) {
      await fs.rename(from, to);
    },
    async remove(path) {
      await fs.unlink(path);
    },
    async list(path) {
      return fs.readdir(path);
    },
  };
}
