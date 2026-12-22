// Clone a remote repository into a workspace-backed filesystem.
//
// Shallow single-branch clones (`depth: 1`, `singleBranch !== false`,
// `noTags !== false`, no `corsProxy`) try protocol-v2 object filtering
// first (`filteredShallowClone`), which fetches the commit and trees
// with `filter blob:none` and then fetches blobs in bounded packs (or
// streamed one object at a time when `discardBlobPacks: true`). If the
// remote does not advertise protocol-v2 `filter`, or for full-history
// clones, this falls back to isomorphic-git's two-step model: clone
// with `noCheckout: true` to populate `.git/`, then `checkout`.
//
// `cloneWith` is the testable core: it takes a pre-built
// IsomorphicGitClient and HTTP transport. The public `clone()` in
// ./index.ts resolves those from dynamic imports of `isomorphic-git`
// so the peer dep stays optional and the base bundle pays no cost.

import {
  type FilteredCloneFs,
  type FilteredCloneGitClient,
  filteredShallowClone,
} from "./filtered-clone";

/**
 * The subset of `isomorphic-git`'s API consumed here. Declared
 * structurally to avoid pulling the package's `.d.ts` into this
 * package's public types, and to let tests pass plain spies.
 */
export interface IsomorphicGitClient {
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
   * On single-branch `depth: 1` clones against protocol-v2 filtering remotes,
   * blobs outside `paths` are not fetched. On full-history clones or
   * non-filtering remotes, `.git/` still holds every reachable blob.
   * Globs are not supported; pass directory or file paths.
   */
  paths?: string[];
  /**
   * Shallow-clone depth. Defaults to full history. Pass a positive
   * number for a shallow clone, which is faster but cannot be pushed
   * elsewhere without losing the commits it did not fetch. `0` and
   * `Infinity` both mean full history. Single-branch `depth: 1` clones
   * use protocol-v2 object filtering when the remote advertises it.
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
  /**
   * For depth-1 clones against a protocol-v2 filtering remote, stream blobs
   * directly into the working tree without retaining blob packs in
   * `.git/objects/pack`. Holds one object at a time during the streaming pass
   * (any leftover blobs fall back to bounded 9 MiB / `maxBlobBytes` batches).
   * Commands that read committed blob contents (`git diff`, `git show`)
   * need blob packs kept (`false`, the default).
   */
  discardBlobPacks?: boolean;
  /**
   * Maximum compressed pack bytes for a single blob in a depth-1 filtered
   * clone. Default: 26 MiB. Pass `Infinity` to disable.
   */
  maxBlobBytes?: number;
  /**
   * Maximum inflated bytes for a single blob in a depth-1 filtered or
   * streaming clone. Default: 64 MiB. Pass `Infinity` to disable.
   */
  maxInflatedBlobBytes?: number;
  /**
   * Called for a file over the size limit in a filtered/streaming clone,
   * checked out empty at `path` before staging. Without it, an oversize
   * file fails the clone.
   */
  onOversize?: (path: string, size: number) => Promise<void>;
}

/**
 * Dependency-injected form. Used directly by tests and by the
 * public `clone()` wrapper. Splitting this out keeps the import
 * graph clean: this file has no runtime dependency on
 * `isomorphic-git` or `@platformatic/vfs`.
 */
export interface CloneWithDeps extends GitCloneOptions {
  git: IsomorphicGitClient & Partial<FilteredCloneGitClient>;
  http: object;
  fs: object;
  /**
   * Fetch implementation for protocol-v2 filtered/streaming shallow clones.
   * When omitted, `cloneWith` uses `git.clone` directly.
   */
  fetch?: typeof globalThis.fetch;
  /**
   * isomorphic-git's pack/index cache. Pass the same object to
   * every isogit call against this repo so the packfile is parsed
   * once. Without this, each `readBlob` / `walk` / `statusMatrix`
   * re-parses the pack from the SQLite-backed VFS (~tens of MB),
   * which is the difference between sub-second diffs and minutes.
   */
  cache?: object;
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
  const singleBranch = opts.singleBranch ?? true;
  const noTags = opts.noTags ?? true;

  if (depth === 1 && singleBranch && noTags && !opts.corsProxy && opts.fetch) {
    const cloned = await filteredShallowClone({
      git: opts.git as IsomorphicGitClient & FilteredCloneGitClient,
      fs: opts.fs as FilteredCloneFs,
      fetch: opts.fetch,
      url: opts.url,
      ref,
      dir,
      paths: opts.paths,
      headers: opts.headers,
      discardBlobPacks: opts.discardBlobPacks,
      maxBlobBytes: opts.maxBlobBytes,
      maxInflatedBlobBytes: opts.maxInflatedBlobBytes,
      onProgress: opts.onProgress,
      onMessage: opts.onMessage,
      onOversize: opts.onOversize,
    });
    if (cloned) return;
  }

  await opts.git.clone({
    fs: opts.fs,
    http: opts.http,
    dir,
    url: opts.url,
    ref,
    corsProxy: opts.corsProxy,
    headers: opts.headers,
    depth,
    singleBranch,
    noTags,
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
  await opts.git.checkout({
    fs: opts.fs,
    dir,
    ref: ref ?? "HEAD",
    filepaths: opts.paths,
    force: true,
    noUpdateHead: true,
    cache: opts.cache,
  });
}
