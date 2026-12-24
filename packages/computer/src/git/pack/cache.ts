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
// its own reference, and the next read of that pack loads it again.

/** Bytes of loaded packs kept, beyond the one being read. */
export const DEFAULT_PACK_CACHE_BYTES = 8 * 1024 * 1024;

/** What isomorphic-git's GitPackIndex has that this touches. */
interface PackIndex {
  pack?: unknown;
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
