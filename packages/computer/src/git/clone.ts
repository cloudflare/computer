// Clone a remote repository into a workspace-backed filesystem.
//
// Subset-of-files support comes from isomorphic-git's two-step
// model: clone with `noCheckout: true` to populate `.git/`, then
// `checkout({ filepaths })` to materialize a chosen subset of the
// working tree. The wire protocol still ships every blob reachable
// from the tip tree — isomorphic-git does not speak the v2
// `filter` capability — but disk writes are limited to `paths`.
//
// Given `files`, ranged access to the same filesystem, the clone
// streams instead of buffering: the fetched pack goes to disk and is
// indexed from there (./pack/fetch.ts, ./pack/store.ts), and large
// blobs are written to the working tree a piece at a time
// (./pack/checkout.ts). isomorphic-git still does the rest. Without
// `files`, isomorphic-git holds the whole pack, and every object it
// checks out, in memory.
//
// `cloneWith` is the testable core: it takes a pre-built
// IsomorphicGitClient and HTTP transport. The public `clone()` in
// ./index.ts resolves those from dynamic imports of `isomorphic-git`
// so the peer dep stays optional and the base bundle pays no cost.

import type { GitHttpClient } from "./http";
import { CHECKOUT_BATCH, checkoutLargeBlobs, type TreeReader } from "./pack/checkout";
import { interceptPack } from "./pack/fetch";
import type { PackFiles } from "./pack/files";

/**
 * The subset of `isomorphic-git`'s API consumed here. Declared
 * structurally to avoid pulling the package's `.d.ts` into this
 * package's public types, and to let tests pass plain spies.
 * `resolveRef` and `readTree` are needed only to stream large files
 * out of a clone given `files`.
 */
export interface IsomorphicGitClient extends Partial<TreeReader> {
  clone(args: {
    fs: object;
    http: object;
    dir: string;
    url: string;
    ref?: string;
    corsProxy?: string;
    headers?: Record<string, string>;
    depth?: number;
    singleBranch?: boolean;
    noTags?: boolean;
    noCheckout?: boolean;
    cache?: object;
    onProgress?: ProgressCallback;
    onMessage?: MessageCallback;
  }): Promise<void>;

  checkout(args: {
    fs: object;
    dir: string;
    ref: string;
    filepaths?: string[];
    force?: boolean;
    noUpdateHead?: boolean;
    nonBlocking?: boolean;
    batchSize?: number;
    cache?: object;
  }): Promise<void>;
}

export type ProgressCallback = (e: { phase: string; loaded: number; total?: number }) => void;
export type MessageCallback = (msg: string) => void;

export interface GitCloneOptions {
  /** Repository URL. HTTPS only — isomorphic-git has no SSH transport. */
  url: string;
  /** Working-tree directory inside the VFS. Defaults to `/`. */
  dir?: string;
  /** Branch, tag, or commit. Defaults to the remote's default branch. */
  ref?: string;
  /**
   * If set, only these paths are written into the working tree.
   * `.git/` is fully populated regardless (subject to `depth`).
   * Globs are not supported; pass directory or file paths.
   */
  paths?: string[];
  /**
   * Shallow-clone depth. Defaults to full history. Pass a positive
   * number for a shallow clone, which is faster but cannot be pushed
   * elsewhere without losing the commits it did not fetch. `0` and
   * `Infinity` both mean full history. Even at depth 1, every blob
   * reachable from the tip tree is fetched — see the package README
   * for why.
   */
  depth?: number;
  /** Fetch only the requested ref's branch. Default: true. */
  singleBranch?: boolean;
  /** Skip tags. Default: true. */
  noTags?: boolean;
  /** Extra HTTP headers, e.g. `Authorization` for a private repo. */
  headers?: Record<string, string>;
  /** CORS proxy URL. Usually unneeded inside a Worker. */
  corsProxy?: string;
  /** Progress callback. Forwarded to isomorphic-git. */
  onProgress?: ProgressCallback;
  /** Sideband message callback. Forwarded to isomorphic-git. */
  onMessage?: MessageCallback;
}

/**
 * Dependency-injected form. Used directly by tests and by the
 * public `clone()` wrapper. Splitting this out keeps the import
 * graph clean: this file has no runtime dependency on
 * `isomorphic-git` or `@platformatic/vfs`.
 */
export interface CloneWithDeps extends GitCloneOptions {
  git: IsomorphicGitClient;
  http: object;
  fs: object;
  /**
   * isomorphic-git's pack/index cache. Pass the same object to
   * every isogit call against this repo so the packfile is parsed
   * once. Without this, each `readBlob` / `walk` / `statusMatrix`
   * re-parses the pack from the SQLite-backed VFS (~tens of MB),
   * which is the difference between sub-second diffs and minutes.
   */
  cache?: object;
  /**
   * Ranged access to the files `fs` reaches. Given this, the clone
   * streams the pack to disk and indexes it from there, and checks out
   * large files a piece at a time, so its memory doesn't grow with the
   * repository. `createGitClient` passes the workspace's.
   */
  files?: PackFiles;
  /**
   * Blobs larger than this are stored in packs of their own and checked
   * out by streaming. Only used with `files`. Default 8 MiB.
   */
  largeObjectSize?: number;
  /**
   * The most bytes of objects, inflated, each pack the clone writes
   * holds, unless one object is bigger. Only used with `files`.
   * Default 8 MiB.
   */
  packSize?: number;
}

export async function cloneWith(opts: CloneWithDeps): Promise<void> {
  const dir = opts.dir ?? "/";
  const ref = opts.ref;
  // Full history by default. A shallow clone used to be the default
  // because it is faster, but it silently cost the caller their
  // history: pushing such a clone elsewhere sends only the commits it
  // fetched, reports success, and leaves a remote whose tip matches
  // while every earlier commit is missing. Speed is the caller's call
  // to make with --depth, correctness is not.
  //
  // depth=0 and depth=Infinity both mean "no shallow limit" on this
  // surface. isomorphic-git interprets `undefined` that way.
  const depthRaw = opts.depth;
  const depth =
    depthRaw !== undefined && depthRaw > 0 && Number.isFinite(depthRaw) ? depthRaw : undefined;

  const gitdir = dir === "/" ? "/.git" : `${dir.replace(/\/+$/, "")}/.git`;
  const intercepted = opts.files
    ? interceptPack(opts.http as GitHttpClient, {
        files: opts.files,
        gitdir,
        largeObjectSize: opts.largeObjectSize,
        packSize: opts.packSize,
        onProgress: opts.onProgress,
        onMessage: opts.onMessage,
      })
    : undefined;

  await opts.git.clone({
    fs: opts.fs,
    http: intercepted?.http ?? opts.http,
    dir,
    url: opts.url,
    ref,
    corsProxy: opts.corsProxy,
    headers: opts.headers,
    depth,
    singleBranch: opts.singleBranch ?? true,
    noTags: opts.noTags ?? true,
    noCheckout: true,
    cache: opts.cache,
    onProgress: opts.onProgress,
    onMessage: opts.onMessage,
  });

  // The working tree is empty after a noCheckout clone, so `force`
  // is safe — nothing real can conflict — and matches caller intent
  // ("populate this workspace from the remote").
  //
  // `git.clone` already wrote HEAD as a symbolic ref to the fetched
  // branch. Checking out `ref: "HEAD"` here would re-resolve it to
  // an oid and detach HEAD, because isomorphic-git only writes a
  // symbolic HEAD when the checkout ref expands to `refs/heads/*`.
  // `noUpdateHead` materializes the working tree without touching
  // HEAD, preserving the symbolic ref the clone left in place.
  //
  // Large blobs go first, streamed, with index entries that tell
  // isomorphic-git's checkout they're already in place.
  const large = intercepted?.stored()?.large;
  if (opts.files && large && large.size > 0) {
    const { resolveRef, readTree } = opts.git;
    if (!resolveRef || !readTree) {
      throw new Error(
        "cloneWith needs isomorphic-git's resolveRef and readTree to check out large files",
      );
    }
    await checkoutLargeBlobs({
      git: { resolveRef, readTree },
      fs: opts.fs as { promises: object },
      files: opts.files,
      dir,
      gitdir,
      ref: ref ?? "HEAD",
      paths: opts.paths,
      large,
      largeObjectSize: opts.largeObjectSize,
      cache: opts.cache,
    });
  }
  await opts.git.checkout({
    fs: opts.fs,
    dir,
    ref: ref ?? "HEAD",
    filepaths: opts.paths,
    force: true,
    noUpdateHead: true,
    // Streaming, check files out a few at a time, not all at once.
    ...(opts.files ? { nonBlocking: true, batchSize: CHECKOUT_BATCH } : {}),
    cache: opts.cache,
  });
}
