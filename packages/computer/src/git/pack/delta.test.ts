import { describe, expect, it } from "vitest";

import { applyDelta, DeltaApplier } from "./delta";

// Encode a size the way a delta's header does.
function size(value: number): number[] {
  const out: number[] = [];
  do {
    let byte = value & 0x7f;
    value = Math.floor(value / 128);
    if (value > 0) byte |= 0x80;
    out.push(byte);
  } while (value > 0);
  return out;
}

function copy(offset: number, length: number): number[] {
  let op = 0x80;
  const args: number[] = [];
  for (let bit = 0; bit < 4; bit++) {
    const byte = Math.floor(offset / 2 ** (8 * bit)) & 0xff;
    if (byte) {
      op |= 1 << bit;
      args.push(byte);
    }
  }
  const encoded = length === 0x10000 ? 0 : length;
  for (let bit = 0; bit < 3; bit++) {
    const byte = (encoded >> (8 * bit)) & 0xff;
    if (byte) {
      op |= 16 << bit;
      args.push(byte);
    }
  }
  return [op, ...args];
}

const insert = (text: string) => [text.length, ...new TextEncoder().encode(text)];

const base = new Uint8Array(70_000).map((_, i) => (i * 31) % 251);

// "<header>" + base[100..300) + "middle" + base[0..65536) + "end"
const delta = Uint8Array.from([
  ...size(base.byteLength),
  ...size(200 + 6 + 0x10000 + 3),
  ...copy(100, 200),
  ...insert("middle"),
  ...copy(0, 0x10000),
  ...insert("end"),
]);

const expected = new Uint8Array([
  ...base.subarray(100, 300),
  ...new TextEncoder().encode("middle"),
  ...base.subarray(0, 0x10000),
  ...new TextEncoder().encode("end"),
]);

async function applyInPieces(piece: number): Promise<Uint8Array> {
  const out: number[] = [];
  const applier = new DeltaApplier(
    base.byteLength,
    async (position, length) => base.subarray(position, position + length),
    (bytes) => {
      for (const byte of bytes) out.push(byte);
    },
  );
  for (let at = 0; at < delta.byteLength; at += piece)
    await applier.push(delta.subarray(at, at + piece));
  applier.finish();
  return Uint8Array.from(out);
}

describe("deltas", () => {
  it("rebuilds an object from a base held whole", () => {
    expect(applyDelta(base, delta)).toEqual(expected);
  });

  it("rebuilds the same object from a delta given a byte at a time", async () => {
    expect(await applyInPieces(1)).toEqual(expected);
    expect(await applyInPieces(7)).toEqual(expected);
  });

  it("refuses a base of the wrong size", async () => {
    expect(() => applyDelta(base.subarray(1), delta)).toThrow(/base/);
    const applier = new DeltaApplier(
      10,
      async () => new Uint8Array(0),
      () => {},
    );
    await expect(applier.push(delta)).rejects.toThrow(/base/);
  });

  it("refuses a delta that ends early", async () => {
    const short = delta.subarray(0, delta.byteLength - 2);
    expect(() => applyDelta(base, short)).toThrow(/delta/);
    const applier = new DeltaApplier(
      base.byteLength,
      async (position, length) => base.subarray(position, position + length),
      () => {},
    );
    await applier.push(short);
    expect(() => applier.finish()).toThrow(/delta/);
  });
});
