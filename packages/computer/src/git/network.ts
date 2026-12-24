// Network operations: fetch, pull, push, plus remote management
// and the local merge that pull builds on.
//
// All five take the same auth contract: a `headers` map applied
// verbatim to each HTTP request and an `onAuth` callback the
// remote can invoke when it gets a 401. The shape mirrors
// isomorphic-git's so a caller already familiar with its surface
// sees nothing surprising; the workspace wrapper centralizes
// error mapping and the cache plumbing.
//
// Given `files`, ranged access to the same filesystem, fetch and pull
// stream the fetched pack to disk and index it there, as clone does
// (./pack/fetch.ts), and pull checks out large files a piece at a time.
//
// SSH transport is explicitly out of scope. isomorphic-git has
// none, and the CLI dispatcher rejects ssh:// URLs at the
// argument-parsing boundary.

import {
  GitError,
  isNotARepositoryCause,
  MissingIdentityError,
  NotARepositoryError,
} from "./errors";
import type { GitHttpClient } from "./http";
import { CHECKOUT_BATCH, checkoutLargeBlobs, type TreeReader } from "./pack/checkout";
import { interceptPack } from "./pack/fetch";
import type { PackFiles } from "./pack/files";
import { largeBlobsOnDisk } from "./pack/local";
import { DEFAULT_LARGE_OBJECT_SIZE } from "./pack/store";

/** Shape isomorphic-git accepts for HTTP basic / bearer auth. */
export interface GitAuth {
  username?: string;
  password?: string;
  headers?: Record<string, string>;
}

/** Auth callback signature shared by every network operation. */
export type AuthCallback = (
  url: string,
  auth: GitAuth,
) => GitAuth | undefined | undefined | Promise<GitAuth | undefined | undefined>;

/** Progress callback shared with clone (see clone.ts). */
export type ProgressCallback = (e: { phase: string; loaded: number; total?: number }) => void;
/** Sideband message callback shared with clone. */
export type MessageCallback = (msg: string) => void;

/** Per-ref status emitted by `push`. */
export interface RefUpdateStatus {
  ok: boolean;
  error?: string;
}

export interface PushResult {
  ok: boolean;
  error: string | null;
  refs: Record<string, RefUpdateStatus>;
}

/**
 * isomorphic-git subset used by the network family. `currentBranch`,
 * `checkout` and the TreeReader functions are needed only for a
 * streaming pull, given `files`.
 */
export interface IsomorphicGitNetworkClient extends Partial<TreeReader> {
  currentBranch?(args: { fs: object; dir: string }): Promise<string | undefined>;
  checkout?(args: {
    fs: object;
    dir: string;
    ref: string;
    remote?: string;
    onProgress?: ProgressCallback;
    dryRun?: boolean;
    nonBlocking?: boolean;
    batchSize?: number;
    cache?: object;
  }): Promise<void>;
  fetch(args: {
    fs: object;
    http: object;
    dir: string;
    url?: string;
    remote?: string;
    ref?: string;
    remoteRef?: string;
    depth?: number;
    singleBranch?: boolean;
    tags?: boolean;
    prune?: boolean;
    headers?: Record<string, string>;
    onAuth?: AuthCallback;
    onProgress?: ProgressCallback;
    onMessage?: MessageCallback;
    cache?: object;
  }): Promise<{
    defaultBranch: string | null;
    fetchHead: string | null;
    fetchHeadDescription?: string | null;
  }>;
  push(args: {
    fs: object;
    http: object;
    dir: string;
    url?: string;
    remote?: string;
    ref?: string;
    remoteRef?: string;
    force?: boolean;
    delete?: boolean;
    headers?: Record<string, string>;
    onAuth?: AuthCallback;
    onProgress?: ProgressCallback;
    onMessage?: MessageCallback;
    cache?: object;
  }): Promise<PushResult>;
  pull(args: {
    fs: object;
    http: object;
    dir: string;
    url?: string;
    remote?: string;
    ref?: string;
    remoteRef?: string;
    fastForward?: boolean;
    fastForwardOnly?: boolean;
    singleBranch?: boolean;
    headers?: Record<string, string>;
    onAuth?: AuthCallback;
    onProgress?: ProgressCallback;
    onMessage?: MessageCallback;
    author?: { name: string; email: string };
    committer?: { name: string; email: string };
    cache?: object;
  }): Promise<void>;
  merge(args: {
    fs: object;
    dir: string;
    ours?: string;
    theirs: string;
    fastForward?: boolean;
    fastForwardOnly?: boolean;
    abortOnConflict?: boolean;
    message?: string;
    author?: { name: string; email: string };
    committer?: { name: string; email: string };
    dryRun?: boolean;
    cache?: object;
  }): Promise<{ oid?: string; alreadyMerged?: boolean; fastForward?: boolean }>;
  addRemote(args: {
    fs: object;
    dir: string;
    remote: string;
    url: string;
    force?: boolean;
  }): Promise<void>;
  deleteRemote(args: { fs: object; dir: string; remote: string }): Promise<void>;
  listRemotes(args: { fs: object; dir: string }): Promise<Array<{ remote: string; url: string }>>;
}

// Identity resolver shared between commit and the network family
// (pull constructs a merge commit when fast-forward is not
// possible). The shape matches commit.ts on purpose so a future
// refactor can collapse them onto one helper.
function resolveIdent(
  explicit: { name: string; email: string } | undefined,
  envName: string | undefined,
  envEmail: string | undefined,
  fallback: { name: string; email: string } | undefined,
): { name: string; email: string } | undefined {
  if (explicit?.name && explicit.email) return explicit;
  if (envName && envEmail) return { name: envName, email: envEmail };
  if (fallback?.name && fallback.email) return fallback;
  return undefined;
}

// ---------------------------------------------------------------
// fetch
// ---------------------------------------------------------------

export interface GitFetchOptions {
  dir?: string;
  /** Remote name (e.g. "origin"). Mutually exclusive with `url`. */
  remote?: string;
  /** Remote URL. Mutually exclusive with `remote`. */
  url?: string;
  /** Local ref to update. */
  ref?: string;
  /** Remote ref to read. */
  remoteRef?: string;
  depth?: number;
  singleBranch?: boolean;
  tags?: boolean;
  prune?: boolean;
  headers?: Record<string, string>;
  onAuth?: AuthCallback;
  onProgress?: ProgressCallback;
  onMessage?: MessageCallback;
}

/** What fetch and pull need to stream the pack. See `CloneWithDeps`. */
export interface StreamingDeps {
  /** Ranged access to the files `fs` reaches. */
  files?: PackFiles;
  /** Blobs larger than this are stored in packs of their own. Default 8 MiB. */
  largeObjectSize?: number;
  /** The most bytes of objects, inflated, a pack written here holds. Default 8 MiB. */
  packSize?: number;
}

export interface FetchWithDeps extends GitFetchOptions, StreamingDeps {
  git: IsomorphicGitNetworkClient;
  fs: object;
  http: object;
  cache?: object;
}

/** The repository's Git directory: `.git`, or where a `.git` file points. */
async function gitdirOf(files: PackFiles, dir: string): Promise<string> {
  const root = dir.replace(/\/+$/, "");
  const dotgit = `${root}/.git`;
  let text: string;
  try {
    text = new TextDecoder().decode(await files.read(dotgit, 0, 4096));
  } catch {
    return dotgit;
  }
  const match = /^gitdir: *(.+?)\s*$/m.exec(text);
  if (!match) return dotgit;
  const target = match[1];
  return target.startsWith("/") ? target : `${root}/${target}`.replace(/\/\.\//g, "/");
}

function streaming(
  opts: StreamingDeps & {
    http: object;
    onProgress?: ProgressCallback;
    onMessage?: MessageCallback;
  },
  gitdir: string,
) {
  if (!opts.files) return undefined;
  return interceptPack(opts.http as GitHttpClient, {
    files: opts.files,
    gitdir,
    largeObjectSize: opts.largeObjectSize,
    packSize: opts.packSize,
    onProgress: opts.onProgress,
    onMessage: opts.onMessage,
  });
}

export interface FetchResult {
  defaultBranch: string | null;
  fetchHead: string | null;
}

export async function fetchWith(opts: FetchWithDeps): Promise<FetchResult> {
  const dir = opts.dir ?? "/";
  try {
    return await opts.git.fetch({
      fs: opts.fs,
      http: opts.files
        ? (streaming(opts, await gitdirOf(opts.files, dir))?.http ?? opts.http)
        : opts.http,
      dir,
      url: opts.url,
      remote: opts.remote,
      ref: opts.ref,
      remoteRef: opts.remoteRef,
      depth: opts.depth,
      singleBranch: opts.singleBranch,
      tags: opts.tags,
      prune: opts.prune,
      headers: opts.headers,
      onAuth: opts.onAuth,
      onProgress: opts.onProgress,
      onMessage: opts.onMessage,
      cache: opts.cache,
    });
  } catch (cause) {
    if (isNotARepositoryCause(cause)) throw new NotARepositoryError(dir, { cause });
    throw new GitError("EFETCHFAIL", `git fetch failed: ${errorMessage(cause)}`, { cause });
  }
}

// ---------------------------------------------------------------
// push
// ---------------------------------------------------------------

export interface GitPushOptions {
  dir?: string;
  remote?: string;
  url?: string;
  ref?: string;
  remoteRef?: string;
  force?: boolean;
  /** Delete the remote ref rather than push to it. */
  delete?: boolean;
  headers?: Record<string, string>;
  onAuth?: AuthCallback;
  onProgress?: ProgressCallback;
  onMessage?: MessageCallback;
}

export interface PushWithDeps extends GitPushOptions {
  git: IsomorphicGitNetworkClient;
  fs: object;
  http: object;
  cache?: object;
}

export async function pushWith(opts: PushWithDeps): Promise<PushResult> {
  const dir = opts.dir ?? "/";
  try {
    return await opts.git.push({
      fs: opts.fs,
      http: opts.http,
      dir,
      url: opts.url,
      remote: opts.remote,
      ref: opts.ref,
      remoteRef: opts.remoteRef,
      force: opts.force,
      delete: opts.delete,
      headers: opts.headers,
      onAuth: opts.onAuth,
      onProgress: opts.onProgress,
      onMessage: opts.onMessage,
      cache: opts.cache,
    });
  } catch (cause) {
    if (isNotARepositoryCause(cause)) throw new NotARepositoryError(dir, { cause });
    throw new GitError("EPUSHFAIL", `git push failed: ${errorMessage(cause)}`, { cause });
  }
}

// ---------------------------------------------------------------
// pull
// ---------------------------------------------------------------

export interface GitPullOptions {
  dir?: string;
  remote?: string;
  url?: string;
  ref?: string;
  remoteRef?: string;
  fastForward?: boolean;
  fastForwardOnly?: boolean;
  singleBranch?: boolean;
  headers?: Record<string, string>;
  onAuth?: AuthCallback;
  onProgress?: ProgressCallback;
  onMessage?: MessageCallback;
  /** Identity for the merge commit pull may create. */
  author?: { name: string; email: string };
  committer?: { name: string; email: string };
  /**
   * Env to read GIT_AUTHOR_* / GIT_COMMITTER_* from when pull
   * needs to materialize a merge commit. Same precedence as
   * commit: explicit -> env -> defaultIdentity.
   */
  env?: Record<string, string>;
}

export interface PullWithDeps extends GitPullOptions, StreamingDeps {
  git: IsomorphicGitNetworkClient;
  fs: object;
  http: object;
  cache?: object;
  defaultIdentity?: { name: string; email: string };
}

export async function pullWith(opts: PullWithDeps): Promise<void> {
  const dir = opts.dir ?? "/";
  // pull may need to write a merge commit. If we don't have an
  // identity from anywhere, fail fast with the same error commit
  // raises so the failure mode is consistent.
  const author = resolveIdent(
    opts.author,
    opts.env?.GIT_AUTHOR_NAME,
    opts.env?.GIT_AUTHOR_EMAIL,
    opts.defaultIdentity,
  );
  const committer =
    resolveIdent(
      opts.committer,
      opts.env?.GIT_COMMITTER_NAME ?? opts.env?.GIT_AUTHOR_NAME,
      opts.env?.GIT_COMMITTER_EMAIL ?? opts.env?.GIT_AUTHOR_EMAIL,
      opts.defaultIdentity,
    ) ?? author;
  try {
    if (opts.files && (await streamingPull(opts, dir, author, committer))) return;
    await opts.git.pull({
      fs: opts.fs,
      http: opts.http,
      dir,
      url: opts.url,
      remote: opts.remote,
      ref: opts.ref,
      remoteRef: opts.remoteRef,
      fastForward: opts.fastForward,
      fastForwardOnly: opts.fastForwardOnly,
      singleBranch: opts.singleBranch,
      headers: opts.headers,
      onAuth: opts.onAuth,
      onProgress: opts.onProgress,
      onMessage: opts.onMessage,
      author,
      committer,
      cache: opts.cache,
    });
  } catch (cause) {
    if (isNotARepositoryCause(cause)) throw new NotARepositoryError(dir, { cause });
    // isomorphic-git's MissingNameError fires when pull tries to
    // write a merge commit without an identity. Map it to the
    // typed surface so callers see one error class for the case.
    if (
      cause instanceof Error &&
      /Missing(Name|Email)Error|identity|cannot author/i.test(cause.message)
    ) {
      throw new MissingIdentityError({ cause });
    }
    throw new GitError("EPULLFAIL", `git pull failed: ${errorMessage(cause)}`, { cause });
  }
}

/**
 * What isomorphic-git's pull does (fetch, merge, check out), with the
 * fetch streamed and the large files it brought written by streaming
 * before the checkout. Returns false, having done nothing, when it
 * can't: isomorphic-git's pull then reports why.
 */
async function streamingPull(
  opts: PullWithDeps,
  dir: string,
  author: { name: string; email: string } | undefined,
  committer: { name: string; email: string } | undefined,
): Promise<boolean> {
  const { git, fs, cache } = opts;
  const { currentBranch, checkout, resolveRef, readTree } = git;
  if (!currentBranch || !checkout || !resolveRef || !readTree) return false;
  const ref = opts.ref ?? (await currentBranch({ fs, dir })) ?? undefined;
  if (!ref) return false;
  const head = await resolveRef({ fs, dir, ref: "HEAD" }).catch(() => undefined);
  const gitdir = opts.files ? await gitdirOf(opts.files, dir) : `${dir}/.git`;
  // The commit the working tree and index were checked out from. The
  // merge moves HEAD before the checkout, so when a pull's checkout was
  // refused or cut short, a retry finds HEAD already at the target: the
  // commit kept here until the checkout finishes is the true baseline.
  const baseFile = `${gitdir}/${PULL_BASE}`;
  // Written whole, as isomorphic-git writes its own files, so a
  // passthrough mount takes it. Only an optimisation for a retry: a
  // pull carries on without it.
  const marker = (fs as { promises: MarkerFs }).promises;
  const pending = await readPullBase(marker, baseFile);
  const before = pending ?? head;
  if (opts.files && head !== undefined && pending === undefined) {
    await marker.writeFile(baseFile, `${head}\n`).catch(() => undefined);
  }
  const intercepted = streaming(opts, gitdir);
  const { fetchHead, fetchHeadDescription } = await git.fetch({
    fs,
    http: intercepted?.http ?? opts.http,
    dir,
    url: opts.url,
    remote: opts.remote,
    ref,
    remoteRef: opts.remoteRef,
    singleBranch: opts.singleBranch,
    headers: opts.headers,
    onAuth: opts.onAuth,
    onProgress: opts.onProgress,
    onMessage: opts.onMessage,
    cache,
  });
  await git.merge({
    fs,
    dir,
    ours: ref,
    theirs: fetchHead ?? "",
    fastForward: opts.fastForward,
    fastForwardOnly: opts.fastForwardOnly,
    message: `Merge ${fetchHeadDescription ?? fetchHead}`,
    author,
    committer,
    cache,
  });
  // Large files this fetch brought, and any an earlier fetch did.
  const large = new Map([
    ...(opts.files
      ? await largeBlobsOnDisk(
          opts.files,
          gitdir,
          opts.largeObjectSize ?? DEFAULT_LARGE_OBJECT_SIZE,
        )
      : []),
    ...(intercepted?.stored()?.large ?? []),
  ]);
  if (opts.files && large.size > 0 && before !== undefined) {
    // Find any conflict first, so a refused checkout writes nothing.
    await checkout({ fs, dir, ref, remote: opts.remote, dryRun: true, cache });
    await checkoutLargeBlobs({
      git: { resolveRef, readTree },
      fs: fs as { promises: object },
      files: opts.files,
      dir,
      gitdir: gitdir,
      ref,
      large,
      cache,
      before,
    });
  }
  await checkout({
    fs,
    dir,
    ref,
    remote: opts.remote,
    onProgress: opts.onProgress,
    nonBlocking: true,
    batchSize: CHECKOUT_BATCH,
    cache,
  });
  await marker.unlink(baseFile).catch(() => undefined);
  return true;
}

/** Under the Git directory while a pull's checkout is unfinished: the commit it started from. */
const PULL_BASE = "COMPUTER_PULL_BASE";

interface MarkerFs {
  readFile(path: string, options: { encoding: "utf8" }): Promise<string>;
  writeFile(path: string, data: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

async function readPullBase(fs: MarkerFs, path: string): Promise<string | undefined> {
  try {
    const text = (await fs.readFile(path, { encoding: "utf8" })).trim();
    return /^[0-9a-f]{40}$/.test(text) ? text : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------
// merge
// ---------------------------------------------------------------

export interface GitMergeOptions {
  dir?: string;
  /** Source branch to merge in. */
  theirs: string;
  /** Target branch. Defaults to the current branch (HEAD). */
  ours?: string;
  fastForward?: boolean;
  fastForwardOnly?: boolean;
  message?: string;
  /** Identity for the merge commit (when a fast-forward isn't possible). */
  author?: { name: string; email: string };
  committer?: { name: string; email: string };
  env?: Record<string, string>;
}

export interface MergeWithDeps extends GitMergeOptions {
  git: IsomorphicGitNetworkClient;
  fs: object;
  cache?: object;
  defaultIdentity?: { name: string; email: string };
}

export interface MergeResult {
  oid?: string;
  alreadyMerged?: boolean;
  fastForward?: boolean;
}

export async function mergeWith(opts: MergeWithDeps): Promise<MergeResult> {
  const dir = opts.dir ?? "/";
  const author = resolveIdent(
    opts.author,
    opts.env?.GIT_AUTHOR_NAME,
    opts.env?.GIT_AUTHOR_EMAIL,
    opts.defaultIdentity,
  );
  const committer =
    resolveIdent(
      opts.committer,
      opts.env?.GIT_COMMITTER_NAME ?? opts.env?.GIT_AUTHOR_NAME,
      opts.env?.GIT_COMMITTER_EMAIL ?? opts.env?.GIT_AUTHOR_EMAIL,
      opts.defaultIdentity,
    ) ?? author;
  try {
    return await opts.git.merge({
      fs: opts.fs,
      dir,
      ours: opts.ours,
      theirs: opts.theirs,
      fastForward: opts.fastForward,
      fastForwardOnly: opts.fastForwardOnly,
      message: opts.message,
      author,
      committer,
      cache: opts.cache,
    });
  } catch (cause) {
    if (isNotARepositoryCause(cause)) throw new NotARepositoryError(dir, { cause });
    if (
      cause instanceof Error &&
      /Missing(Name|Email)Error|identity|cannot author/i.test(cause.message)
    ) {
      throw new MissingIdentityError({ cause });
    }
    throw new GitError("EMERGEFAIL", `git merge failed: ${errorMessage(cause)}`, { cause });
  }
}

// ---------------------------------------------------------------
// remote add / remove / list
// ---------------------------------------------------------------

export interface GitRemoteAddOptions {
  dir?: string;
  name: string;
  url: string;
  /** Overwrite an existing remote with the same name. */
  force?: boolean;
}

export interface RemoteAddWithDeps extends GitRemoteAddOptions {
  git: IsomorphicGitNetworkClient;
  fs: object;
}

export async function remoteAddWith(opts: RemoteAddWithDeps): Promise<void> {
  const dir = opts.dir ?? "/";
  try {
    await opts.git.addRemote({
      fs: opts.fs,
      dir,
      remote: opts.name,
      url: opts.url,
      force: opts.force,
    });
  } catch (cause) {
    if (isNotARepositoryCause(cause)) throw new NotARepositoryError(dir, { cause });
    throw new GitError("EREMOTEFAIL", `git remote add failed: ${errorMessage(cause)}`, {
      cause,
    });
  }
}

export interface GitRemoteRemoveOptions {
  dir?: string;
  name: string;
}

export interface RemoteRemoveWithDeps extends GitRemoteRemoveOptions {
  git: IsomorphicGitNetworkClient;
  fs: object;
}

export async function remoteRemoveWith(opts: RemoteRemoveWithDeps): Promise<void> {
  const dir = opts.dir ?? "/";
  try {
    await opts.git.deleteRemote({ fs: opts.fs, dir, remote: opts.name });
  } catch (cause) {
    if (isNotARepositoryCause(cause)) throw new NotARepositoryError(dir, { cause });
    throw new GitError("EREMOTEFAIL", `git remote remove failed: ${errorMessage(cause)}`, {
      cause,
    });
  }
}

export interface GitRemoteListOptions {
  dir?: string;
}

export interface RemoteListWithDeps extends GitRemoteListOptions {
  git: IsomorphicGitNetworkClient;
  fs: object;
}

export interface RemoteView {
  name: string;
  url: string;
}

export async function remoteListWith(opts: RemoteListWithDeps): Promise<RemoteView[]> {
  const dir = opts.dir ?? "/";
  try {
    const remotes = await opts.git.listRemotes({ fs: opts.fs, dir });
    return remotes.map((r) => ({ name: r.remote, url: r.url }));
  } catch (cause) {
    if (isNotARepositoryCause(cause)) throw new NotARepositoryError(dir, { cause });
    throw new GitError("EREMOTEFAIL", `git remote failed: ${errorMessage(cause)}`, {
      cause,
    });
  }
}

function errorMessage(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  return String(cause);
}
