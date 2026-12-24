// The parts of Git's pack format that more than one file here needs:
// object types, entry headers, and object IDs.

import { createHash } from "node:crypto";

export const COMMIT = 1;
export const TREE = 2;
export const BLOB = 3;
export const TAG = 4;
export const OFS_DELTA = 6;
export const REF_DELTA = 7;

export const TYPE_NAMES: Record<number, string> = {
  [COMMIT]: "commit",
  [TREE]: "tree",
  [BLOB]: "blob",
  [TAG]: "tag",
};

export const TYPE_CODES: Record<string, number> = {
  commit: COMMIT,
  tree: TREE,
  blob: BLOB,
  tag: TAG,
};

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

export function u32(bytes: Uint8Array, at: number): number {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

export function randomSuffix(): string {
  return hex(crypto.getRandomValues(new Uint8Array(8)));
}

/** The hash of an object of `type` and `size`, ready for its content. */
export function objectHash(type: number, size: number) {
  return createHash("sha1").update(`${TYPE_NAMES[type]} ${size}\0`);
}

/** A pack entry's header: its type, and the size of what it inflates to. */
export function entryHeader(type: number, size: number): Uint8Array {
  const bytes: number[] = [];
  let byte = (type << 4) | (size & 0x0f);
  let rest = Math.floor(size / 16);
  while (rest > 0) {
    bytes.push(byte | 0x80);
    byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }
  bytes.push(byte);
  return Uint8Array.from(bytes);
}

export interface ParsedHeader {
  kind: number;
  size: number;
  length: number;
  baseOffset?: number;
  baseOid?: string;
}

/** Parse the header of the pack entry at `offset`, given its first bytes. */
export function parseEntryHeader(bytes: Uint8Array, offset: number): ParsedHeader {
  let at = 0;
  const next = (): number => {
    if (at >= bytes.byteLength) throw new Error(`pack entry at ${offset} has a truncated header`);
    return bytes[at++];
  };
  let byte = next();
  const kind = (byte >> 4) & 7;
  let size = byte & 0x0f;
  let shift = 16;
  while (byte & 0x80) {
    byte = next();
    size += (byte & 0x7f) * shift;
    shift *= 128;
  }
  if (kind === OFS_DELTA) {
    byte = next();
    let distance = byte & 0x7f;
    while (byte & 0x80) {
      byte = next();
      distance = (distance + 1) * 128 + (byte & 0x7f);
    }
    if (distance <= 0 || distance > offset) {
      throw new Error(`pack entry at ${offset} has a base outside the pack`);
    }
    return { kind, size, length: at, baseOffset: offset - distance };
  }
  if (kind === REF_DELTA) {
    if (at + 20 > bytes.byteLength) throw new Error(`pack entry at ${offset} is truncated`);
    const baseOid = hex(bytes.subarray(at, at + 20));
    return { kind, size, length: at + 20, baseOid };
  }
  if (!(kind in TYPE_NAMES)) throw new Error(`pack entry at ${offset} has unknown type ${kind}`);
  return { kind, size, length: at };
}
