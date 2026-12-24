// Git's delta format: an object rebuilt from a base object and a list
// of instructions to copy ranges of the base or insert new bytes.
//
//   delta := base-size result-size instruction*
//   copy   := 1oooossss  offset (0-4 bytes)  size (0-3 bytes)
//   insert := 0nnnnnnn  n bytes
//
// Sizes are little-endian base-128 numbers. `applyDelta` works on a
// base and delta held whole. `DeltaApplier` takes the delta a piece at
// a time and reads the base through a callback, so neither the base,
// the delta nor the result has to fit in memory.

/** Read one size from the start of a delta. */
function readSize(delta: Uint8Array, at: number): [size: number, next: number] {
  let size = 0;
  let shift = 1;
  let byte: number;
  do {
    if (at >= delta.byteLength) throw new Error("delta ends inside its header");
    byte = delta[at++];
    size += (byte & 0x7f) * shift;
    shift *= 128;
  } while (byte & 0x80);
  return [size, at];
}

/** The base and result sizes a delta starts with. */
export function deltaSizes(delta: Uint8Array): { baseSize: number; resultSize: number } {
  const [baseSize, next] = readSize(delta, 0);
  const [resultSize] = readSize(delta, next);
  return { baseSize, resultSize };
}

/** Rebuild an object from its base and a delta, all in memory. */
export function applyDelta(base: Uint8Array, delta: Uint8Array): Uint8Array {
  const [baseSize, afterBase] = readSize(delta, 0);
  if (baseSize !== base.byteLength) {
    throw new Error(`delta expects a ${baseSize}-byte base, not ${base.byteLength} bytes`);
  }
  const [resultSize, afterHeader] = readSize(delta, afterBase);
  let at = afterHeader;
  const out = new Uint8Array(resultSize);
  let written = 0;
  while (at < delta.byteLength) {
    const op = delta[at++];
    if (op & 0x80) {
      let offset = 0;
      let size = 0;
      for (let bit = 0; bit < 4; bit++) if (op & (1 << bit)) offset += delta[at++] * 2 ** (8 * bit);
      for (let bit = 0; bit < 3; bit++) if (op & (16 << bit)) size += delta[at++] * 2 ** (8 * bit);
      if (size === 0) size = 0x10000;
      if (offset + size > base.byteLength || written + size > resultSize) {
        throw new Error("delta copies outside its base or result");
      }
      out.set(base.subarray(offset, offset + size), written);
      written += size;
    } else if (op > 0) {
      if (at + op > delta.byteLength || written + op > resultSize) {
        throw new Error("delta inserts past its end or result");
      }
      out.set(delta.subarray(at, at + op), written);
      at += op;
      written += op;
    } else {
      throw new Error("delta has a reserved instruction");
    }
  }
  if (written !== resultSize) {
    throw new Error(`delta rebuilt ${written} bytes, not ${resultSize}`);
  }
  return out;
}

/** Bytes copied from the base per read. */
const COPY_STEP = 512 * 1024;

/**
 * Applies a delta given a piece at a time, reading the base through
 * `readBase` and handing the result to `onData` a piece at a time.
 */
export class DeltaApplier {
  readonly #baseSize: number;
  readonly #readBase: (position: number, length: number) => Promise<Uint8Array>;
  readonly #onData: (bytes: Uint8Array) => void | Promise<void>;

  // The header's two sizes, then each instruction's header, are
  // gathered here until complete.
  #pending: number[] = [];
  #headerDone = false;
  #resultSize = -1;
  #inserting = 0;
  #written = 0;

  constructor(
    baseSize: number,
    readBase: (position: number, length: number) => Promise<Uint8Array>,
    onData: (bytes: Uint8Array) => void | Promise<void>,
  ) {
    this.#baseSize = baseSize;
    this.#readBase = readBase;
    this.#onData = onData;
  }

  async push(chunk: Uint8Array): Promise<void> {
    let at = 0;
    while (at < chunk.byteLength) {
      if (!this.#headerDone) {
        this.#pending.push(chunk[at++]);
        this.#readHeader();
        continue;
      }
      if (this.#inserting > 0) {
        const take = Math.min(this.#inserting, chunk.byteLength - at);
        await this.#emit(chunk.slice(at, at + take));
        this.#inserting -= take;
        at += take;
        continue;
      }
      this.#pending.push(chunk[at++]);
      const op = this.#pending[0];
      if (op === 0) throw new Error("delta has a reserved instruction");
      if (!(op & 0x80)) {
        this.#pending = [];
        this.#inserting = op;
        continue;
      }
      // A copy's header is its op byte plus one byte per bit set.
      let needed = 1;
      for (let bit = 0; bit < 7; bit++) if (op & (1 << bit)) needed++;
      if (this.#pending.length < needed) continue;
      await this.#copy(op, this.#pending);
      this.#pending = [];
    }
  }

  /** Check the delta ended where it should. */
  finish(): void {
    if (!this.#headerDone || this.#inserting > 0 || this.#pending.length > 0) {
      throw new Error("delta ends inside an instruction");
    }
    if (this.#written !== this.#resultSize) {
      throw new Error(`delta rebuilt ${this.#written} bytes, not ${this.#resultSize}`);
    }
  }

  #readHeader(): void {
    const bytes = this.#pending;
    // Two complete sizes: each ends with a byte whose top bit is clear.
    let ends = 0;
    for (const byte of bytes) if (!(byte & 0x80)) ends++;
    if (ends < 2) return;
    const header = Uint8Array.from(bytes);
    const { baseSize, resultSize } = deltaSizes(header);
    if (baseSize !== this.#baseSize) {
      throw new Error(`delta expects a ${baseSize}-byte base, not ${this.#baseSize} bytes`);
    }
    this.#resultSize = resultSize;
    this.#headerDone = true;
    this.#pending = [];
  }

  async #copy(op: number, header: number[]): Promise<void> {
    let at = 1;
    let offset = 0;
    let size = 0;
    for (let bit = 0; bit < 4; bit++) if (op & (1 << bit)) offset += header[at++] * 2 ** (8 * bit);
    for (let bit = 0; bit < 3; bit++) if (op & (16 << bit)) size += header[at++] * 2 ** (8 * bit);
    if (size === 0) size = 0x10000;
    if (offset + size > this.#baseSize) throw new Error("delta copies outside its base");
    for (let done = 0; done < size;) {
      const step = Math.min(COPY_STEP, size - done);
      const bytes = await this.#readBase(offset + done, step);
      if (bytes.byteLength !== step) throw new Error("delta base ended early");
      await this.#emit(bytes.slice());
      done += step;
    }
  }

  async #emit(bytes: Uint8Array): Promise<void> {
    if (this.#written + bytes.byteLength > this.#resultSize) {
      throw new Error("delta writes past its result");
    }
    this.#written += bytes.byteLength;
    await this.#onData(bytes);
  }
}
