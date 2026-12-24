// A cache object for isomorphic-git that bounds how many packs it keeps
// in memory.
//
// isomorphic-git keeps what it learns about each pack in the `cache`
// object its callers pass, under a private symbol: the parsed index,
// the whole pack once it reads an object from it, and, after the first
// few reads, every object it has read from that pack. Nothing is ever
// dropped, so a long-lived cache (the git client keeps one per
// workspace) ends up holding every pack it has touched. Splitting a
// clone into bounded packs (./store.ts) bounds what one read costs;
// this bounds what reads leave behind.
//
// `packCache()` returns an object to pass as `cache`. When
// isomorphic-git puts its pack map on it, the map is swapped for one
// that watches each pack's `pack` property. Once the packs loaded add up
// to more than `budget` bytes, the least recently read are dropped from
// the map, index, pack, objects and all. A read already under way keeps
// its own reference, and the next read of that pack loads it again. The
// objects each pack keeps are bounded too, to `DEFAULT_OBJECT_CACHE_BYTES`,
// least recently read out first, so even a pack whose deltas rebuild to
// far more than its size can't fill memory.

/** Bytes of loaded packs kept, beyond the one being read. */
export const DEFAULT_PACK_CACHE_BYTES = 8 * 1024 * 1024;

/** Bytes of rebuilt objects each pack keeps. */
export const DEFAULT_OBJECT_CACHE_BYTES = 8 * 1024 * 1024;

/** What isomorphic-git's GitPackIndex has that this touches. */
interface PackIndex {
  pack?: unknown;
  offsetCache?: unknown;
}

/** The size of an object isomorphic-git keeps, as `{ type, object }`. */
function sizeOf(value: unknown): number {
  const object = (value as { object?: { byteLength?: number } } | undefined)?.object;
  return object?.byteLength ?? 0;
}

/**
 * A stand-in for a pack index's `offsetCache`, a plain object of
 * objects by offset, that keeps at most `budget` bytes of them, least
 * recently read out first.
 */
function boundedObjects(budget: number): Record<string, unknown> {
  const entries = new Map<string, unknown>();
  let bytes = 0;
  return new Proxy<Record<string, unknown>>(
    {},
    {
      get(_target, key) {
        if (typeof key !== "string") return undefined;
        const value = entries.get(key);
        if (value !== undefined) {
          entries.delete(key);
          entries.set(key, value);
        }
        return value;
      },
      set(_target, key, value) {
        if (typeof key !== "string") return true;
        if (entries.has(key)) {
          bytes -= sizeOf(entries.get(key));
          entries.delete(key);
        }
        const size = sizeOf(value);
        if (size > budget) return true;
        entries.set(key, value);
        bytes += size;
        for (const [oldest, kept] of entries) {
          if (bytes <= budget) break;
          entries.delete(oldest);
          bytes -= sizeOf(kept);
        }
        return true;
      },
      has(_target, key) {
        return typeof key === "string" && entries.has(key);
      },
    },
  );
}

const PACKFILE_CACHE = "PackfileCache";

class BoundedPackMap extends Map<string, unknown> {
  readonly #budget: number;
  /** Loaded packs' sizes by file name, least recently read first. */
  readonly #loaded = new Map<string, number>();

  constructor(budget: number) {
    super();
    this.#budget = budget;
  }

  override set(filename: string, value: unknown): this {
    super.set(filename, value);
    Promise.resolve(value).then(
      (index) => {
        if (index && typeof index === "object" && super.get(filename) === value) {
          this.#watch(filename, index as PackIndex);
        }
      },
      () => undefined,
    );
    return this;
  }

  override delete(filename: string): boolean {
    this.#loaded.delete(filename);
    return super.delete(filename);
  }

  override clear(): void {
    this.#loaded.clear();
    super.clear();
  }

  #watch(filename: string, index: PackIndex): void {
    if (index.offsetCache && typeof index.offsetCache === "object") {
      index.offsetCache = boundedObjects(DEFAULT_OBJECT_CACHE_BYTES);
    }
    let pack = index.pack;
    Object.defineProperty(index, "pack", {
      configurable: true,
      enumerable: true,
      get: () => {
        this.#touch(filename);
        return pack;
      },
      set: (value: unknown) => {
        pack = value;
        if (!value) {
          this.#loaded.delete(filename);
          return;
        }
        Promise.resolve(value).then(
          (bytes) => {
            if (pack !== value || !(bytes instanceof Uint8Array)) return;
            if (super.get(filename) === undefined) return;
            this.#loaded.delete(filename);
            this.#loaded.set(filename, bytes.byteLength);
            this.#evict(filename);
          },
          () => undefined,
        );
      },
    });
  }

  #touch(filename: string): void {
    const size = this.#loaded.get(filename);
    if (size === undefined) return;
    this.#loaded.delete(filename);
    this.#loaded.set(filename, size);
  }

  #evict(keep: string): void {
    let total = 0;
    for (const [filename, size] of this.#loaded) if (filename !== keep) total += size;
    for (const [filename, size] of this.#loaded) {
      if (total <= this.#budget) break;
      if (filename === keep) continue;
      this.delete(filename);
      total -= size;
    }
  }
}

/** A `cache` for isomorphic-git whose loaded packs stay within `budget` bytes, plus one. */
export function packCache(budget = DEFAULT_PACK_CACHE_BYTES): Record<string, unknown> {
  return new Proxy<Record<string | symbol, unknown>>(
    {},
    {
      set(target, key, value) {
        const replace =
          typeof key === "symbol" &&
          key.description === PACKFILE_CACHE &&
          value instanceof Map &&
          !(value instanceof BoundedPackMap);
        if (replace) {
          const bounded = new BoundedPackMap(budget);
          for (const [filename, entry] of value as Map<string, unknown>)
            bounded.set(filename, entry);
          return Reflect.set(target, key, bounded);
        }
        return Reflect.set(target, key, value);
      },
    },
  ) as Record<string, unknown>;
}

/** Whether isomorphic-git has put a pack map on `cache` and it is bounded. Tests use it. */
export function isBounded(cache: object): boolean {
  return Object.getOwnPropertySymbols(cache).some(
    (key) =>
      key.description === PACKFILE_CACHE &&
      (cache as Record<symbol, unknown>)[key] instanceof BoundedPackMap,
  );
}
