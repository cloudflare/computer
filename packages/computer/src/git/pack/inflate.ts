// Inflating the zlib streams in a packfile without holding a large one
// whole.
//
// A pack entry's compressed bytes don't record their own length: the
// next entry starts wherever zlib says this one ended. Both helpers
// here take a reader over the pack and an offset, and report how many
// compressed bytes the stream used.
//
// Small objects inflate in one synchronous call. Large ones go through
// a `node:zlib` stream, fed a little at a time, so only a window of
// the input and a window of the output are ever in memory.

import { createInflate, inflateSync } from "node:zlib";

/** Reads ranges of the pack. `FileReader` is one. */
export interface RangeReader {
  readonly size: number;
  read(position: number, length: number): Promise<Uint8Array>;
}

type InflateInfo = { buffer: Uint8Array; engine: { bytesWritten: number } };

/**
 * Inflate a zlib stream that starts at `start` and inflates to exactly
 * `size` bytes, holding it whole. For objects small enough to hold.
 */
export async function inflateWhole(
  reader: RangeReader,
  start: number,
  size: number,
): Promise<{ bytes: Uint8Array; consumed: number }> {
  // Deflate can make incompressible input slightly larger. Ask for
  // enough to cover that, and more if it turns out not to be.
  let want = size + (size >> 3) + 1024;
  for (;;) {
    const available = reader.size - start;
    const input = await reader.read(start, Math.min(want, available));
    try {
      const out = inflateSync(input, {
        info: true,
        maxOutputLength: Math.max(size, 1),
      }) as unknown as InflateInfo;
      if (out.buffer.byteLength !== size) {
        throw new Error(
          `pack entry at ${start} inflates to ${out.buffer.byteLength} bytes, not ${size}`,
        );
      }
      return { bytes: out.buffer, consumed: out.engine.bytesWritten };
    } catch (error) {
      const truncated = (error as { code?: string }).code === "Z_BUF_ERROR";
      if (!truncated || input.byteLength >= available) throw error;
      want *= 2;
    }
  }
}

/** Input fed to the inflate stream per write; bounds its output per write too. */
const FEED = 16 * 1024;

/**
 * Inflate the zlib stream that starts at `start`, handing the output
 * to `onData` a piece at a time. `onRaw`, if given, sees the compressed
 * bytes the stream used, in order, and no others. Resolves to how many
 * compressed bytes the stream used.
 */
export async function inflateStreaming(
  reader: RangeReader,
  start: number,
  onData: (bytes: Uint8Array) => void | Promise<void>,
  onRaw?: (bytes: Uint8Array) => void,
): Promise<number> {
  const inflate = createInflate();
  let ended = false;
  let failure: unknown;
  inflate.on("end", () => {
    ended = true;
  });
  // Keep a listener for good: a write already under way when the stream
  // ends can fail after the loop below has stopped listening.
  inflate.on("error", (error) => {
    if (!ended) failure ??= error;
  });

  // Input fed but not yet known to be used, oldest first.
  const fed: Uint8Array[] = [];
  let fedStart = start;
  const releaseUsed = (used: number) => {
    while (fed.length > 0 && fedStart + fed[0].byteLength <= start + used) {
      const chunk = fed[0];
      fed.shift();
      onRaw?.(chunk);
      fedStart += chunk.byteLength;
    }
  };

  const feeding = (async () => {
    let position = start;
    while (!ended && failure === undefined && position < reader.size) {
      const chunk = await reader.read(position, FEED);
      if (ended) break;
      position += chunk.byteLength;
      if (onRaw) fed.push(chunk);
      if (!inflate.write(chunk)) {
        await new Promise<void>((resolve) => {
          const done = () => {
            inflate.off("drain", done);
            inflate.off("end", done);
            inflate.off("close", done);
            resolve();
          };
          inflate.on("drain", done);
          inflate.on("end", done);
          inflate.on("close", done);
        });
      }
    }
    if (!ended) inflate.end();
  })().catch((error: unknown) => {
    // A failed read ends the stream, so the loop below stops waiting.
    if (ended) return;
    failure ??= error;
    inflate.destroy(error instanceof Error ? error : new Error(String(error)));
  });

  let consumed = 0;
  try {
    for await (const chunk of inflate) {
      await onData(chunk as Uint8Array);
      if (onRaw) releaseUsed(inflate.bytesWritten);
    }
  } finally {
    // Destroying ends a feed still waiting for the stream to drain.
    const used = inflate.bytesWritten;
    inflate.destroy();
    await feeding;
    consumed = used;
  }
  if (failure !== undefined) {
    throw failure instanceof Error ? failure : new Error(String(failure));
  }
  const used = consumed;
  if (onRaw) {
    releaseUsed(used);
    // The last piece fed is usually used only in part.
    if (fed.length > 0 && start + used > fedStart) {
      onRaw(fed[0].subarray(0, start + used - fedStart));
    }
  }
  return used;
}
