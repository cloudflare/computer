// A shallow clone through protocol-v2 object filtering, in bounded packs
// or streamed one blob at a time.
//
// isomorphic-git's clone downloads one pack holding every object of the
// commit, keeps it resident while it indexes it, and keeps it again while it
// checks the tree out, so the memory a clone needs grows with the repository.
// This fetches the commit and its trees first with `filter blob:none`, then
// fetches file bodies either in packs of at most FILTERED_BATCH_RESPONSE_BYTES
// or streamed one object at a time (pack-stream.ts) when blob packs do not
// need to be retained in `.git/objects/pack`.

import { GitError } from "./errors";
import { type ApplyDeltaFn, streamBlobs } from "./pack-stream";

/**
 * The largest compressed pack one file may arrive in by default: 26 MiB gives
 * room for a 25 MiB file plus pack framing.
 */
export const MAX_FILE_RESPONSE_BYTES = 26 * 1024 * 1024;

/**
 * The largest a file may be once inflated by default: 64 MiB.
 */
export const MAX_INFLATED_FILE_BYTES = 64 * 1024 * 1024;

const INITIAL_BATCH_FILES = 64;
const MAX_BATCH_FILES = 256;
// Multi-blob packs stay small; only a pack holding one blob may grow to the file ceiling.
const FILTERED_BATCH_RESPONSE_BYTES = 9 * 1024 * 1024;
const METADATA_RESPONSE_BYTES = 16 * 1024 * 1024;
const STREAM_BASE_CACHE_BYTES = 16 * 1024 * 1024;
const STREAM_ROUNDS = 3;

const GITLINK = "160000";
const SYMLINK = "120000";
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
/** The index stat of an uninitialized submodule, which git leaves zeroed. */
const UNSTATTED = {
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  uid: 0,
  gid: 0,
  size: 0,
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Minimal promise-based fs shape required by the filtered clone. */
export interface FilteredCloneFs {
  promises: {
    stat(path: string): Promise<StatLike>;
    lstat(path: string): Promise<StatLike>;
    mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
    readdir(path: string): Promise<unknown[]>;
    readFile(path: string, options?: unknown): Promise<Uint8Array | string>;
    writeFile(path: string, data: Uint8Array | string, options?: { mode?: number }): Promise<void>;
    unlink(path: string): Promise<void>;
    symlink(target: string, path: string): Promise<void>;
    readlink(path: string): Promise<string | Uint8Array>;
  };
}

export interface StatLike {
  ctimeMs: number;
  mtimeMs: number;
  dev: number;
  ino: number;
  mode: number;
  uid: number;
  gid: number;
  size: number;
  isSymbolicLink?: () => boolean;
}

/**
 * Structural subset of patched `isomorphic-git` used by the filtered clone.
 * Keeps `isomorphic-git` dynamically imported rather than statically bundled
 * into entrypoints that never touch git.
 */
export interface FilteredCloneGitClient {
  init(args: { fs: object; dir: string; defaultBranch?: string }): Promise<void>;
  indexPack(args: {
    fs: object;
    dir: string;
    filepath: string;
    maxObjectBytes?: number;
  }): Promise<{ oids: string[] }>;
  readCommit(args: {
    fs: object;
    cache?: object;
    dir: string;
    oid: string;
  }): Promise<{ commit: { tree: string } }>;
  readTree(args: {
    fs: object;
    cache?: object;
    dir: string;
    oid: string;
  }): Promise<{ tree: Array<{ path: string; oid: string; mode: string; type: string }> }>;
  readBlob(args: {
    fs: object;
    cache?: object;
    dir: string;
    oid: string;
  }): Promise<{ blob: Uint8Array }>;
  setConfig(args: { fs: object; dir: string; path: string; value: string }): Promise<void>;
  writeRef(args: {
    fs: object;
    dir: string;
    ref: string;
    value: string;
    force?: boolean;
    symbolic?: boolean;
  }): Promise<void>;
  FileSystem: new (fs: object) => {
    rmdir(filepath: string, opts?: { recursive?: boolean }): Promise<void>;
  };
  GitIndexManager: {
    acquire(
      args: { fs: object; gitdir: string; cache: object },
      closure: (index: {
        insert(entry: { filepath: string; oid: string; stats: unknown }): void;
      }) => void | Promise<void>,
    ): Promise<void>;
  };
  applyDelta: ApplyDeltaFn;
}

/** A response cut off at its transfer ceiling; `chunks` are what had arrived, in order. */
class TransferCeilingError extends GitError {
  constructor(
    maxResponseBytes: number,
    readonly chunks: readonly Uint8Array[],
  ) {
    super(
      "ETRANSFERCEILING",
      `the remote clone response exceeded the ${maxResponseBytes}-byte transfer ceiling`,
    );
    this.name = "TransferCeilingError";
  }

  /** What had arrived, as a body to read again, without joining it. */
  received(): ReadableStream<Uint8Array> {
    const chunks = this.chunks;
    return new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
  }
}

/** One protocol-v2 `git-upload-pack` request. */
type UploadPackFn = (args: {
  url: string;
  command: string;
  args: string[];
  maxResponseBytes?: number;
  /**
   * Sees the response received so far, after each chunk, until it returns
   * true. It may throw to stop the download there.
   */
  peek?: (received: Uint8Array) => boolean;
}) => Promise<Uint8Array>;

/** One protocol-v2 `git-upload-pack` request whose response is read as it arrives. */
type UploadPackStreamFn = (args: {
  url: string;
  command: string;
  args: string[];
}) => Promise<ReadableStream<Uint8Array>>;

/** A tree entry the clone keeps: a file (`100644`, `100755`), a symlink (`120000`) or a submodule commit (`160000`). */
interface FilteredFile {
  rel: string;
  oid: string;
  mode: string;
}

/** The commit a clone checks out, and the branch or tag it is the tip of, if any. */
interface RemoteCommit {
  oid: string;
  branch?: string;
  tag?: string;
}

function joinPath(base: string, rel: string): string {
  const cleanBase = base.endsWith("/") ? base.slice(0, -1) : base;
  const cleanRel = rel.startsWith("/") ? rel.slice(1) : rel;
  return `${cleanBase}/${cleanRel}`;
}

function parentDir(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx <= 0 ? "/" : path.slice(0, idx);
}

function isSymlinkStat(stat: StatLike): boolean {
  if (typeof stat.isSymbolicLink === "function") return stat.isSymbolicLink();
  return (stat.mode & S_IFMT) === S_IFLNK;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validate a Git branch or tag name received from a remote before writing it
 * into `.git/HEAD` or `.git/config`. Rejects control characters (including CR
 * and LF that could inject git config sections) and invalid ref syntax.
 * Quotes are rejected for branch names because they appear in `[branch "<name>"]`.
 */
function assertSafeRefName(name: string, options: { allowQuotes?: boolean } = {}): void {
  const badChars = options.allowQuotes ? /[ ~^:?*[\\]/ : /[ ~^:?*[\\"]/;
  if (
    !name ||
    hasControlChar(name) ||
    badChars.test(name) ||
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.startsWith(".") ||
    name.endsWith(".") ||
    name.endsWith(".lock") ||
    name.includes("..") ||
    name.includes("//") ||
    name.includes("@{")
  ) {
    throw new GitError("EREMOTE", `remote advertised an unsafe ref name: ${JSON.stringify(name)}`);
  }
}

/**
 * Validate a relative path from a Git tree so checkout cannot escape `dir` or
 * overwrite `.git`.
 */
function assertSafeTreePath(rel: string): string[] {
  if (!rel || rel.startsWith("/") || rel.endsWith("/") || rel.includes("\0")) {
    throw new GitError("EUNSAFEPATH", `unsafe path in repository tree: ${JSON.stringify(rel)}`);
  }
  const parts = rel.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.toLowerCase() === ".git") {
      throw new GitError("EUNSAFEPATH", `unsafe path in repository tree: ${JSON.stringify(rel)}`);
    }
  }
  return parts;
}

/**
 * Verify that neither any leading directory component nor the target path
 * itself is a symbolic link, preventing a malicious tree or pre-existing
 * symlink in `dir` from redirecting writes outside `dir`.
 */
async function assertNoSymlinkInPath(
  fs: FilteredCloneFs,
  dir: string,
  parts: readonly string[],
): Promise<void> {
  let current = dir;
  for (const part of parts) {
    current = joinPath(current, part);
    try {
      const stat = await fs.promises.lstat(current);
      if (isSymlinkStat(stat)) {
        throw new GitError("EUNSAFEPATH", `refusing to write through symbolic link at ${current}`);
      }
    } catch (error) {
      if (error instanceof GitError) throw error;
      // Component does not exist yet; subsequent components cannot exist either.
      return;
    }
  }
}

/** The `<4-hex-length><payload>` framing the protocol is made of. */
function pkt(line: string | Uint8Array): Uint8Array {
  const body = typeof line === "string" ? encoder.encode(line) : line;
  const head = encoder.encode((body.byteLength + 4).toString(16).padStart(4, "0"));
  const out = new Uint8Array(head.byteLength + body.byteLength);
  out.set(head, 0);
  out.set(body, head.byteLength);
  return out;
}

const FLUSH_PKT = encoder.encode("0000");
const DELIM_PKT = encoder.encode("0001");

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** Copy at most `limit` leading bytes from `parts` without concatenating the full response. */
function firstBytes(parts: readonly Uint8Array[], limit: number): Uint8Array {
  const total = Math.min(
    limit,
    parts.reduce((n, p) => n + p.byteLength, 0),
  );
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    if (at >= total) break;
    const take = Math.min(part.byteLength, total - at);
    out.set(part.subarray(0, take), at);
    at += take;
  }
  return out;
}

/** Wrap raw pack bytes as a protocol-v2 `packfile` side-band stream for `streamBlobs`. */
function packToV2Stream(pack: Uint8Array): ReadableStream<Uint8Array> {
  const maxBand = 65_515;
  let at = 0;
  let sentHeader = false;
  return new ReadableStream({
    pull(controller) {
      if (!sentHeader) {
        sentHeader = true;
        controller.enqueue(pkt("packfile\n"));
        return;
      }
      if (at < pack.byteLength) {
        const data = pack.subarray(at, at + maxBand);
        at += data.byteLength;
        const band = new Uint8Array(data.byteLength + 1);
        band[0] = 1;
        band.set(data, 1);
        controller.enqueue(pkt(band));
        return;
      }
      controller.enqueue(FLUSH_PKT);
      controller.close();
    },
  });
}

function packObjectTooLargeSize(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const e = error as { code?: unknown; data?: { size?: unknown } };
  if (e.code === "PackObjectTooLargeError" && typeof e.data?.size === "number") {
    return e.data.size;
  }
  return undefined;
}

/** Split a response into pkt-lines. `null` is a flush or delimiter. */
export function pktLines(buf: Uint8Array): (Uint8Array | null)[] {
  const out: (Uint8Array | null)[] = [];
  let at = 0;
  while (at + 4 <= buf.length) {
    const len = Number.parseInt(decoder.decode(buf.subarray(at, at + 4)), 16);
    if (Number.isNaN(len)) break;
    if (len < 4) {
      out.push(null);
      at += 4;
      continue;
    }
    if (at + len > buf.length) break;
    out.push(buf.subarray(at + 4, at + len));
    at += len;
  }
  return out;
}

// Yield band-1 packfile data slices from a protocol-v2 `fetch` response.
function* iterPackfileBand(buf: Uint8Array): Generator<Uint8Array> {
  let inPack = false;
  for (const line of pktLines(buf)) {
    if (line === null) continue;
    if (!inPack) {
      if (decoder.decode(line).trim() === "packfile") inPack = true;
      continue;
    }
    if (line[0] === 1) yield line.subarray(1);
    else if (line[0] === 3) {
      throw new GitError(
        "EREMOTE",
        `the remote refused the fetch: ${decoder.decode(line.subarray(1)).trim()}`,
      );
    }
  }
}

/** Pull the pack out of a v2 `fetch` response. */
function extractPack(buf: Uint8Array): Uint8Array {
  return concat([...iterPackfileBand(buf)]);
}

/**
 * The uncompressed size of the first object in a v2 `fetch` response, read
 * from its pack header, or undefined while too little has arrived. Reads
 * directly from a partial band-1 pkt-line so callers only need the leading
 * ~256 bytes rather than a full 64 KiB packet or 26 MiB response.
 */
function firstPackObjectSize(response: Uint8Array): number | undefined {
  const pack: number[] = [];
  let inPack = false;
  let at = 0;
  while (at + 4 <= response.byteLength && pack.length < 32) {
    const length = Number.parseInt(decoder.decode(response.subarray(at, at + 4)), 16);
    if (Number.isNaN(length)) break;
    if (length < 4) {
      at += 4;
      continue;
    }
    if (!inPack) {
      if (at + length > response.byteLength) break;
      if (decoder.decode(response.subarray(at + 4, at + length)).trim() === "packfile") {
        inPack = true;
      }
      at += length;
      continue;
    }
    if (at + 5 > response.byteLength) break;
    const band = response[at + 4];
    const end = Math.min(at + length, response.byteLength);
    if (band === 1) {
      const need = 32 - pack.length;
      const take = Math.min(end - (at + 5), need);
      for (let i = 0; i < take; i++) pack.push(response[at + 5 + i]);
    }
    if (at + length > response.byteLength) break;
    at += length;
  }
  if (pack.length < 13 || decoder.decode(new Uint8Array(pack.slice(0, 4))) !== "PACK") {
    return undefined;
  }
  let byte = pack[12];
  let size = byte & 0x0f;
  let scale = 16;
  for (let i = 13; byte & 0x80; i++, scale *= 128) {
    if (i >= pack.length) return undefined;
    byte = pack[i];
    size += (byte & 0x7f) * scale;
  }
  return size;
}

/** `POST .../git-upload-pack` for one v2 command. */
async function uploadPackWithFetch(
  { maxResponseBytes, peek, ...request }: Parameters<UploadPackFn>[0] & { authorization?: string },
  fetchImpl: typeof globalThis.fetch,
): Promise<Uint8Array> {
  return readResponse(await postUploadPack(request, fetchImpl), maxResponseBytes, peek);
}

/** `POST .../git-upload-pack` for one v2 command, answering its response body as it arrives. */
async function uploadPackStreamWithFetch(
  request: Parameters<UploadPackStreamFn>[0] & { authorization?: string },
  fetchImpl: typeof globalThis.fetch,
): Promise<ReadableStream<Uint8Array>> {
  const res = await postUploadPack(request, fetchImpl);
  if (!res.body) {
    throw new GitError("EREMOTE", `the remote answered ${request.command} with no body`);
  }
  return res.body as ReadableStream<Uint8Array>;
}

async function postUploadPack(
  {
    url,
    authorization,
    command,
    args,
  }: { url: string; authorization?: string; command: string; args: string[] },
  fetchImpl: typeof globalThis.fetch,
): Promise<Response> {
  const base = url.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    "Content-Type": "application/x-git-upload-pack-request",
    "Git-Protocol": "version=2",
    "User-Agent": "git/2.45",
  };
  if (authorization) headers.Authorization = authorization;
  const res = await fetchImpl(`${base}/git-upload-pack`, {
    method: "POST",
    headers,
    body: concat([
      pkt(`command=${command}\n`),
      pkt("agent=git/2.45\n"),
      DELIM_PKT,
      ...args.map(pkt),
      FLUSH_PKT,
    ]).buffer as ArrayBuffer,
  });
  if (!res.ok) {
    throw new GitError("EREMOTE", `the remote answered ${res.status} to ${command}`);
  }
  return res;
}

async function readResponse(
  res: Response,
  maxResponseBytes?: number,
  peek?: (received: Uint8Array) => boolean,
): Promise<Uint8Array> {
  if (!maxResponseBytes && !peek) return new Uint8Array(await res.arrayBuffer());
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let peeking = peek !== undefined;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    chunks.push(value);
    if (maxResponseBytes && bytes > maxResponseBytes) {
      await reader.cancel();
      throw new TransferCeilingError(maxResponseBytes, chunks);
    }
    if (peeking && peek) {
      try {
        peeking = !peek(concat(chunks));
      } catch (error) {
        await reader.cancel();
        throw error;
      }
    }
  }
  return concat(chunks);
}

/** A fetched blob over the size the caller can take, found from its pack header. */
class OversizeBlobError extends Error {
  constructor(readonly size: number) {
    super(`the blob is ${size} bytes`);
  }
}

const INFO_REFS_SUFFIX = "/info/refs?service=git-upload-pack";

/**
 * `GET .../info/refs?service=git-upload-pack`, for the capability lines.
 * Preserves any redirect target (such as GitLab's 301 from `/repo` to
 * `/repo.git`), retries with `.git` appended on 404/422, and returns `null`
 * when neither succeeds so the caller can fall back to isomorphic-git's clone.
 */
async function advertiseWithFetch(
  { url, authorization }: { url: string; authorization?: string },
  fetchImpl: typeof globalThis.fetch,
): Promise<{ capabilities: string; url: string } | null> {
  const base = url.replace(/\/+$/, "");
  const candidates = base.endsWith(".git") ? [base] : [base, `${base}.git`];
  const headers: Record<string, string> = {
    "Git-Protocol": "version=2",
    "User-Agent": "git/2.45",
  };
  if (authorization) headers.Authorization = authorization;

  for (const candidate of candidates) {
    const expectedOrigin = new URL(candidate).origin;
    let res = await fetchImpl(`${candidate}${INFO_REFS_SUFFIX}`, {
      headers,
      redirect: "manual",
    });
    // Follow a single same-origin redirect (such as GitLab's 301 from /repo to /repo.git).
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return null;
      const target = new URL(location, `${candidate}${INFO_REFS_SUFFIX}`);
      if (target.origin !== expectedOrigin) return null;
      res = await fetchImpl(target.toString(), { headers, redirect: "manual" });
    }
    if (res.ok) {
      if (res.url && new URL(res.url).origin !== expectedOrigin) {
        return null;
      }
      const raw = new Uint8Array(await res.arrayBuffer());
      const capabilities = pktLines(raw)
        .map((l) => (l === null ? "" : decoder.decode(l).trim()))
        .join("\n");
      const resolvedUrl = res.url?.endsWith(INFO_REFS_SUFFIX)
        ? res.url.slice(0, -INFO_REFS_SUFFIX.length)
        : candidate;
      return { capabilities, url: resolvedUrl };
    }
    if (res.status !== 404 && res.status !== 422) {
      throw new GitError("EREMOTE", `the remote answered ${res.status} to the capability request`);
    }
  }
  return null;
}

/** Whether a capability advertisement offers protocol-v2 object filtering on `fetch`. */
function supportsObjectFilter(capabilities: string): boolean {
  return /^version 2$/m.test(capabilities) && /^fetch=.*\bfilter\b/m.test(capabilities);
}

/** The commit a branch, tag, full ref, commit SHA, or default branch names on the remote. */
async function resolveRemoteCommit(
  uploadPack: UploadPackFn,
  url: string,
  ref?: string,
): Promise<RemoteCommit> {
  const args = ["symrefs\n", "peel\n"];
  let branchLookup: string | undefined;
  let tagLookup: string | undefined;
  let exactRefLookup: string | undefined;

  if (!ref) {
    args.push("ref-prefix HEAD\n");
  } else if (ref.startsWith("refs/heads/")) {
    branchLookup = ref.slice("refs/heads/".length);
    args.push(`ref-prefix ${ref}\n`);
  } else if (ref.startsWith("refs/tags/")) {
    tagLookup = ref.slice("refs/tags/".length);
    args.push(`ref-prefix ${ref}\n`);
  } else if (ref.startsWith("refs/")) {
    exactRefLookup = ref;
    args.push(`ref-prefix ${ref}\n`);
  } else {
    branchLookup = ref;
    tagLookup = ref;
    args.push(`ref-prefix refs/heads/${ref}\n`, `ref-prefix refs/tags/${ref}\n`);
  }

  const response = await uploadPack({
    url,
    command: "ls-refs",
    args,
  });
  const refs = pktLines(response)
    .filter((line): line is Uint8Array => line !== null)
    .map((line) => decoder.decode(line).trim().split(" "));

  if (!ref) {
    const head = refs.find((parts) => parts[1] === "HEAD");
    if (head && /^[0-9a-f]{40}$/.test(head[0])) {
      const target = head.find((part) => part.startsWith("symref-target:refs/heads/"));
      if (target) {
        const branch = target.slice("symref-target:refs/heads/".length);
        assertSafeRefName(branch);
        return { oid: head[0], branch };
      }
      return { oid: head[0] };
    }
  } else {
    if (branchLookup) {
      const branch = refs.find((parts) => parts[1] === `refs/heads/${branchLookup}`);
      if (branch && /^[0-9a-f]{40}$/.test(branch[0])) {
        assertSafeRefName(branchLookup);
        return { oid: branch[0], branch: branchLookup };
      }
    }
    if (tagLookup) {
      const tag = refs.find((parts) => parts[1] === `refs/tags/${tagLookup}`);
      const peeled = tag?.find((part) => part.startsWith("peeled:"))?.slice("peeled:".length);
      const oid = peeled ?? tag?.[0];
      if (oid && /^[0-9a-f]{40}$/.test(oid)) {
        assertSafeRefName(tagLookup, { allowQuotes: true });
        return { oid, tag: tagLookup };
      }
    }
    if (exactRefLookup) {
      const exact = refs.find((parts) => parts[1] === exactRefLookup);
      if (exact && /^[0-9a-f]{40}$/.test(exact[0])) {
        return { oid: exact[0] };
      }
    }
    // Only treat a 40-char hex ref as a raw commit SHA if no branch or tag has that name.
    if (/^[0-9a-f]{40}$/i.test(ref)) {
      return { oid: ref.toLowerCase() };
    }
  }
  throw new GitError(
    "EREMOTE",
    ref ? `remote has no branch or tag named ${ref}` : "remote did not advertise a default branch",
  );
}

interface FilteredCloneOptions {
  git: FilteredCloneGitClient;
  /** The repository's fs; packs are written below `${dir}/.git/objects/pack`. */
  fs: FilteredCloneFs;
  /** An initialized repository's working directory. */
  dir: string;
  url: string;
  uploadPack: UploadPackFn;
  /** Leave each pack and its index in the repository, rather than deleting it once read. */
  keepPacks?: boolean;
}

/**
 * Fetch `commit` and its trees, without file bodies, and list the entries of
 * the root tree.
 */
async function fetchCommitTree(
  options: FilteredCloneOptions & { commit: string },
): Promise<FilteredFile[]> {
  const { git, dir, url, uploadPack, commit } = options;
  const packs = new PackReader(options);
  const name = await packs.index(
    extractPack(
      await uploadPack({
        url,
        command: "fetch",
        args: ["no-progress\n", "deepen 1\n", "filter blob:none\n", `want ${commit}\n`, "done\n"],
        maxResponseBytes: METADATA_RESPONSE_BYTES,
      }),
    ),
  );
  try {
    const cache = {};
    const { commit: parsed } = await git.readCommit({ fs: packs.fs, cache, dir, oid: commit });
    const entries: FilteredFile[] = [];
    await walkGitTree(git, packs.fs, cache, dir, parsed.tree, "", entries);
    return entries;
  } finally {
    await packs.release(name);
  }
}

/**
 * Fetch the bodies of `files` in bounded packs or streamed one object at a
 * time, calling `onBlob` once per distinct blob with every entry that names
 * it, in pack order.
 */
async function fetchBlobs(
  options: FilteredCloneOptions & {
    files: readonly FilteredFile[];
    /** The largest compressed pack one blob may arrive in, beyond FILTERED_BATCH_RESPONSE_BYTES. */
    maxBlobResponseBytes: number;
    /** The largest a blob may inflate to. */
    maxInflatedBlobBytes: number;
    /** What to say when one blob exceeds either size limit. */
    tooLarge: (file: FilteredFile) => Error;
    /**
     * Takes a blob whose size is over the limit, found from its pack header so
     * that the rest is not downloaded. Without it, such a blob throws `tooLarge`.
     */
    onOversize?: (files: readonly FilteredFile[], size: number) => Promise<void>;
    onBlob: (blob: Uint8Array, files: readonly FilteredFile[]) => Promise<void>;
    /**
     * When packs are not kept, every blob is first asked for in one request
     * read as it arrives, and only what it did not deliver is fetched in
     * batches.
     */
    uploadPackStream?: UploadPackStreamFn;
    /**
     * A blob already handed to `onBlob`, read back from where it was put, for
     * a streamed delta whose base is no longer held.
     */
    readBlob?: (files: readonly FilteredFile[]) => Promise<Uint8Array | undefined>;
  },
): Promise<void> {
  const {
    git,
    dir,
    url,
    uploadPack,
    files,
    maxBlobResponseBytes,
    maxInflatedBlobBytes,
    tooLarge,
    onOversize,
    onBlob,
  } = options;
  const packs = new PackReader(options);
  const byOid = new Map<string, FilteredFile[]>();
  for (const file of files) {
    const entries = byOid.get(file.oid) ?? [];
    entries.push(file);
    byOid.set(file.oid, entries);
  }

  /** Reads `body` for `oids`, handing on each blob it holds and removing it from `left`. */
  const readStream = (
    body: ReadableStream<Uint8Array>,
    left: Set<string>,
    streamOpts: { deliverBlobs?: boolean; onOversizeOid?: (oid: string) => void } = {},
  ) =>
    streamBlobs(
      body,
      left,
      async (oid, blob) => {
        if (streamOpts.deliverBlobs === false) return;
        const named = byOid.get(oid);
        if (!named) return;
        left.delete(oid);
        await onBlob(blob, named);
      },
      {
        maxDeflatedBytes: maxBlobResponseBytes,
        maxInflatedBytes: maxInflatedBlobBytes,
        baseCacheBytes: STREAM_BASE_CACHE_BYTES,
        applyDelta: git.applyDelta,
        ...(options.readBlob
          ? {
              readBase: (oid: string) => {
                const named = byOid.get(oid);
                return named && options.readBlob
                  ? options.readBlob(named)
                  : Promise.resolve(undefined);
              },
            }
          : {}),
        onOversize: async (oid: string, size: number) => {
          const named = byOid.get(oid);
          if (!named) return;
          if (!onOversize) throw tooLarge(named[0]);
          streamOpts.onOversizeOid?.(oid);
          left.delete(oid);
          await onOversize(named, size);
        },
      },
    );

  let unique = [...byOid.keys()];
  // A round's leftovers are mostly deltas whose base had left the cache; asked
  // for alone, they arrive whole or as deltas of each other.
  for (
    let round = 0;
    round < STREAM_ROUNDS && options.uploadPackStream && !options.keepPacks && unique.length > 1;
    round++
  ) {
    const left = new Set(unique);
    await readStream(
      await options.uploadPackStream({
        url,
        command: "fetch",
        args: ["no-progress\n", ...unique.map((oid) => `want ${oid}\n`), "done\n"],
      }),
      left,
    );
    const progressed = left.size < unique.length;
    unique = unique.filter((oid) => left.has(oid));
    if (!progressed) break;
  }

  // Flat queue with adaptive batching: shrinks immediately on overflow, and
  // doubles back up toward MAX_BATCH_FILES when subsequent packs are small so
  // one large file does not pin later small-file batches to size 1.
  let batchSize = INITIAL_BATCH_FILES;
  const queue = [...unique];

  const handleOversize = async (oid: string, size: number) => {
    const named = byOid.get(oid);
    if (!named) return;
    if (onOversize) {
      await onOversize(named, size);
      return;
    }
    throw tooLarge(named[0]);
  };

  while (queue.length > 0) {
    const oids = queue.splice(0, batchSize);
    // Check uncompressed size of object 0 from the pack header before downloading.
    const peek = (received: Uint8Array) => {
      const size = firstPackObjectSize(received);
      if (size !== undefined && size > maxInflatedBlobBytes) {
        if (oids.length === 1) throw new OversizeBlobError(size);
        throw new TransferCeilingError(FILTERED_BATCH_RESPONSE_BYTES, []);
      }
      return size !== undefined;
    };
    let pack: Uint8Array;
    try {
      pack = extractPack(
        await uploadPack({
          url,
          command: "fetch",
          args: ["no-progress\n", ...oids.map((oid) => `want ${oid}\n`), "done\n"],
          maxResponseBytes:
            oids.length === 1 ? maxBlobResponseBytes : FILTERED_BATCH_RESPONSE_BYTES,
          peek,
        }),
      );
    } catch (error) {
      if (error instanceof OversizeBlobError) {
        await handleOversize(oids[0], error.size);
        continue;
      }
      if (!(error instanceof TransferCeilingError)) throw error;
      if (oids.length === 1) {
        const size =
          (error.chunks.length > 0
            ? firstPackObjectSize(firstBytes(error.chunks, 256))
            : undefined) ?? maxBlobResponseBytes;
        await handleOversize(oids[0], size);
        continue;
      }
      batchSize = Math.max(1, Math.floor(oids.length / 2));
      const left = new Set(oids);
      if (!options.keepPacks && error.chunks.length > 0) await readStream(error.received(), left);
      const rest = oids.filter((oid) => left.has(oid));
      if (rest.length > 0) queue.unshift(...rest);
      continue;
    }

    // Index with maxObjectBytes so every object (including delta targets) is
    // checked against maxInflatedBlobBytes before inflating or allocating it.
    let name: string;
    try {
      name = await packs.index(pack, maxInflatedBlobBytes);
    } catch (error) {
      const oversizeBytes = packObjectTooLargeSize(error);
      if (oversizeBytes === undefined) throw error;
      if (oids.length === 1) {
        await handleOversize(oids[0], oversizeBytes);
        continue;
      }
      // Identify oversize blobs locally from the already-downloaded pack
      // instead of halving and re-downloading the batch per oversize file.
      const left = new Set(oids);
      const oversizeOids = new Set<string>();
      await readStream(packToV2Stream(pack), left, {
        deliverBlobs: !options.keepPacks,
        onOversizeOid: (oid) => oversizeOids.add(oid),
      });
      const rest = oids.filter((oid) => left.has(oid));
      if (oversizeOids.size === 0) {
        // Fallback if a delta's base wasn't available in-stream: split in half.
        batchSize = Math.max(1, Math.floor(rest.length / 2));
      }
      if (rest.length > 0) queue.unshift(...rest);
      continue;
    }

    // Gently grow batchSize up to MAX_BATCH_FILES when packs are well under ceiling.
    if (
      oids.length >= batchSize &&
      batchSize < MAX_BATCH_FILES &&
      pack.byteLength < FILTERED_BATCH_RESPONSE_BYTES / 4
    ) {
      batchSize = Math.min(MAX_BATCH_FILES, batchSize * 2);
    }

    try {
      const cache = {};
      for (const oid of oids) {
        const { blob } = await git.readBlob({ fs: packs.fs, cache, dir, oid });
        const named = byOid.get(oid);
        if (named) await onBlob(blob, named);
      }
    } finally {
      await packs.release(name);
    }
  }
}

export interface FilteredShallowCloneOptions {
  git: FilteredCloneGitClient;
  /** The repository's fs, in isomorphic-git's promise form. */
  fs: FilteredCloneFs;
  /** Sends every HTTP request the clone makes. */
  fetch: typeof globalThis.fetch;
  url: string;
  /** Branch, tag, full ref, or 40-char commit SHA. Defaults to the remote's default branch. */
  ref?: string;
  dir: string;
  /** Optional subset of working-tree paths (files or directories) to check out. */
  paths?: string[];
  /** Sent with every request. */
  headers?: Record<string, string>;
  /**
   * Leave file contents out of `.git/objects/pack`: the working tree has them,
   * and blobs are streamed one at a time without holding packs in memory.
   * Commands that read committed blob contents (such as `git diff` or `git show`)
   * need blob packs kept (`discardBlobPacks: false`, the default).
   */
  discardBlobPacks?: boolean;
  /** Maximum compressed pack bytes for a single blob. Default: 26 MiB. */
  maxBlobBytes?: number;
  /** Maximum inflated bytes for a single blob. Default: 64 MiB. */
  maxInflatedBlobBytes?: number;
  /** Progress callback. */
  onProgress?: (event: { phase: string; loaded: number; total?: number }) => void;
  /** Progress message callback. */
  onMessage?: (text: string) => void;
  /**
   * Called for a file over the size limit, already checked out empty at
   * `path`, before it is staged; `size` is its real size. Without it, such a
   * file fails the clone.
   */
  onOversize?: (path: string, size: number) => Promise<void>;
}

/**
 * Clones `url` at depth 1 into `dir` using protocol-v2 object filtering.
 * Returns false, having written nothing, when the remote does not offer
 * object filtering or when metadata exceeds the filtered clone's ceiling, so
 * the caller can fall back to isomorphic-git's clone.
 */
export async function filteredShallowClone(options: FilteredShallowCloneOptions): Promise<boolean> {
  const { git, fs, ref, dir, paths, onProgress, onMessage, onOversize } = options;
  const maxBlobResponseBytes = options.maxBlobBytes ?? MAX_FILE_RESPONSE_BYTES;
  const maxInflatedBlobBytes = options.maxInflatedBlobBytes ?? MAX_INFLATED_FILE_BYTES;

  // Credentials in the URL are sent as Basic auth rather than in request
  // URLs, as isomorphic-git's clone sends them; origin keeps the URL as given.
  const parsed = new URL(options.url);
  const inUrl =
    parsed.username || parsed.password
      ? {
          username: decodeURIComponent(parsed.username),
          password: decodeURIComponent(parsed.password),
        }
      : null;
  parsed.username = "";
  parsed.password = "";
  const url = inUrl ? parsed.toString() : options.url;
  const authorization = inUrl ? `Basic ${btoa(`${inUrl.username}:${inUrl.password}`)}` : undefined;
  const fetchWithHeaders: typeof globalThis.fetch = (input, init) =>
    options.fetch(input, {
      ...init,
      headers: { ...options.headers, ...(init?.headers as Record<string, string>) },
    });
  const uploadPack: UploadPackFn = (args) =>
    uploadPackWithFetch({ ...args, authorization }, fetchWithHeaders);

  const advertised = await advertiseWithFetch({ url, authorization }, fetchWithHeaders);
  if (!advertised || !supportsObjectFilter(advertised.capabilities)) {
    return false;
  }
  const remoteUrl = advertised.url;
  const remote = await resolveRemoteCommit(uploadPack, remoteUrl, ref);

  const gitDir = joinPath(dir, ".git");
  const existed = await fs.promises.stat(dir).then(
    () => true,
    () => false,
  );
  const gitDirExisted = await fs.promises.stat(gitDir).then(
    () => true,
    () => false,
  );
  const createdPaths: string[] = [];
  const cleanup = async () => {
    const wrapped = new git.FileSystem(fs);
    if (!existed && dir !== "/") {
      await wrapped.rmdir(dir, { recursive: true }).catch(() => undefined);
    } else {
      for (let i = createdPaths.length - 1; i >= 0; i--) {
        await fs.promises.unlink(createdPaths[i]).catch(() => undefined);
      }
      if (!gitDirExisted) {
        await wrapped.rmdir(gitDir, { recursive: true }).catch(() => undefined);
      }
    }
  };

  try {
    await git.init({ fs, dir, defaultBranch: remote.branch ?? "main" });
    const target = { git, fs, dir, url: remoteUrl, uploadPack, keepPacks: true };
    let allEntries: FilteredFile[];
    try {
      allEntries = await fetchCommitTree({ ...target, commit: remote.oid });
    } catch (error) {
      if (error instanceof TransferCeilingError) {
        await cleanup();
        return false;
      }
      throw error;
    }

    // When blob packs are kept, `.git/` is documented to hold every blob
    // reachable from the tip tree even when `paths` narrows the working tree.
    // When `discardBlobPacks` is true, skip fetching blobs outside `paths`.
    const worktreeEntries = paths ? filterByPaths(allEntries, paths) : allEntries;
    const worktreeSet = paths ? new Set(worktreeEntries.map((entry) => entry.rel)) : null;
    const entriesToFetch = options.discardBlobPacks ? worktreeEntries : allEntries;

    await fs.promises.writeFile(joinPath(dir, ".git/shallow"), `${remote.oid}\n`);
    await writeRefs(git, fs, dir, options.url, remote, ref === undefined);

    const index: { filepath: string; oid: string; stats: unknown }[] = [];
    for (const entry of worktreeEntries) {
      if (entry.mode !== GITLINK) continue;
      const parts = assertSafeTreePath(entry.rel);
      await assertNoSymlinkInPath(fs, dir, parts);
      await fs.promises.mkdir(joinPath(dir, entry.rel), { recursive: true });
      index.push({ filepath: entry.rel, oid: entry.oid, stats: { ...UNSTATTED, mode: 0o160000 } });
    }
    const files = entriesToFetch.filter((entry) => entry.mode !== GITLINK);
    let written = 0;
    const unreadable = new Set<string>();
    onProgress?.({ phase: "Receiving objects", loaded: 0, total: files.length });

    await fetchBlobs({
      ...target,
      keepPacks: !options.discardBlobPacks,
      uploadPackStream: (args) =>
        uploadPackStreamWithFetch({ ...args, authorization }, fetchWithHeaders),
      readBlob: async (named) => {
        const file = named.find(
          (candidate) =>
            !unreadable.has(candidate.rel) && (!worktreeSet || worktreeSet.has(candidate.rel)),
        );
        if (!file) return undefined;
        const path = joinPath(dir, file.rel);
        if (file.mode === SYMLINK) {
          const targetLink = await fs.promises.readlink(path);
          return typeof targetLink === "string" ? encoder.encode(targetLink) : targetLink;
        }
        const raw = await fs.promises.readFile(path);
        return typeof raw === "string" ? encoder.encode(raw) : raw;
      },
      files,
      maxBlobResponseBytes,
      maxInflatedBlobBytes,
      tooLarge: (file) =>
        new GitError(
          "EFILETOOLARGE",
          `${file.rel} exceeds the maximum cloneable file size (${maxBlobResponseBytes} compressed / ${maxInflatedBlobBytes} inflated bytes)`,
        ),
      onOversize: onOversize
        ? async (named, size) => {
            for (const file of named) {
              const path = joinPath(dir, file.rel);
              if (!worktreeSet || worktreeSet.has(file.rel)) {
                const created = await writeEntry(fs, dir, path, file, new Uint8Array(0));
                if (created) createdPaths.push(path);
                await onOversize(path, size);
                index.push({
                  filepath: file.rel,
                  oid: file.oid,
                  stats: indexStats(await fs.promises.lstat(path)),
                });
                unreadable.add(file.rel);
              } else {
                await onOversize(path, size);
              }
              written++;
              onProgress?.({ phase: "Receiving objects", loaded: written, total: files.length });
            }
          }
        : undefined,
      onBlob: async (blob, named) => {
        for (const file of named) {
          if (!worktreeSet || worktreeSet.has(file.rel)) {
            const path = joinPath(dir, file.rel);
            const created = await writeEntry(fs, dir, path, file, blob);
            if (created) createdPaths.push(path);
            index.push({
              filepath: file.rel,
              oid: file.oid,
              stats: indexStats(await fs.promises.lstat(path)),
            });
          }
          written++;
          onProgress?.({ phase: "Receiving objects", loaded: written, total: files.length });
        }
      },
    });
    await git.GitIndexManager.acquire(
      { fs: new git.FileSystem(fs), gitdir: gitDir, cache: {} },
      (gitIndex) => {
        for (const entry of index) gitIndex.insert(entry);
      },
    );
    onMessage?.(`Receiving objects: 100% (${written}/${files.length}), done.\n`);
    return true;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function filterByPaths(entries: readonly FilteredFile[], paths: readonly string[]): FilteredFile[] {
  const normalized = paths.map((p) => p.replace(/^\/+/, "").replace(/\/+$/, "")).filter(Boolean);
  if (normalized.length === 0) return [...entries];
  return entries.filter((entry) =>
    normalized.some((prefix) => entry.rel === prefix || entry.rel.startsWith(`${prefix}/`)),
  );
}

/**
 * What git's index keeps of a file's stat, without the stat object itself:
 * every file's entry is held until the index is written, and a stat carries a
 * closure for each of its seven is*() methods.
 */
function indexStats({ ctimeMs, mtimeMs, dev, ino, mode, uid, gid, size }: StatLike) {
  return { ctimeMs, mtimeMs, dev, ino, mode, uid, gid, size };
}

/** Returns true if `path` was newly created (did not exist before writing). */
async function writeEntry(
  fs: FilteredCloneFs,
  dir: string,
  path: string,
  file: FilteredFile,
  blob: Uint8Array,
): Promise<boolean> {
  const parts = assertSafeTreePath(file.rel);
  await assertNoSymlinkInPath(fs, dir, parts);
  const existed = await fs.promises.lstat(path).then(
    () => true,
    () => false,
  );
  const parent = parentDir(path);
  if (parent !== "/") {
    await fs.promises.mkdir(parent, { recursive: true });
  }
  if (file.mode === SYMLINK) {
    await fs.promises.symlink(decoder.decode(blob), path);
    return !existed;
  }
  await fs.promises.writeFile(path, blob, { mode: file.mode === "100755" ? 0o755 : 0o644 });
  return !existed;
}

/**
 * The refs and config a single-branch clone leaves: origin fetching only the
 * cloned branch, that branch checked out and tracking it, and origin/HEAD when
 * the remote's default branch was cloned. A tag or detached HEAD is checked
 * out detached without inventing a local branch.
 */
async function writeRefs(
  git: FilteredCloneGitClient,
  fs: FilteredCloneFs,
  dir: string,
  url: string,
  remote: RemoteCommit,
  defaultBranch: boolean,
): Promise<void> {
  await git.setConfig({ fs, dir, path: "remote.origin.url", value: url });
  if (remote.tag) {
    await git.setConfig({
      fs,
      dir,
      path: "remote.origin.fetch",
      value: "+refs/heads/*:refs/remotes/origin/*",
    });
    await git.writeRef({ fs, dir, ref: `refs/tags/${remote.tag}`, value: remote.oid });
    await git.writeRef({ fs, dir, ref: "HEAD", value: remote.oid, force: true });
    return;
  }
  if (!remote.branch) {
    await git.setConfig({
      fs,
      dir,
      path: "remote.origin.fetch",
      value: "+refs/heads/*:refs/remotes/origin/*",
    });
    await git.writeRef({ fs, dir, ref: "HEAD", value: remote.oid, force: true });
    return;
  }
  const branch = remote.branch;
  await git.setConfig({
    fs,
    dir,
    path: "remote.origin.fetch",
    value: `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  });
  await git.writeRef({ fs, dir, ref: `refs/remotes/origin/${branch}`, value: remote.oid });
  if (defaultBranch) {
    await git.writeRef({
      fs,
      dir,
      ref: "refs/remotes/origin/HEAD",
      value: `refs/remotes/origin/${branch}`,
      symbolic: true,
    });
  }
  await git.writeRef({ fs, dir, ref: `refs/heads/${branch}`, value: remote.oid });
  await git.setConfig({ fs, dir, path: `branch.${branch}.remote`, value: "origin" });
  await git.setConfig({
    fs,
    dir,
    path: `branch.${branch}.merge`,
    value: `refs/heads/${branch}`,
  });
}

/**
 * Writes fetched packs and indexes them, serving each active pack and its
 * index directly from memory and scoping `readdir(packDir)` to the active pack
 * so `isomorphic-git` does not re-parse every earlier pack index on every batch.
 */
class PackReader {
  readonly fs: FilteredCloneFs;
  private readonly resident = new Map<string, Uint8Array>();
  private readonly packDir: string;
  private activePack: string | null = null;

  constructor(private readonly options: FilteredCloneOptions) {
    const { fs, dir } = options;
    this.packDir = joinPath(dir, ".git/objects/pack");
    this.fs = {
      ...fs,
      promises: {
        ...fs.promises,
        readdir: async (path) => {
          if (this.activePack && path === this.packDir) {
            return [`${this.activePack}.pack`, `${this.activePack}.idx`];
          }
          return fs.promises.readdir(path);
        },
        readFile: async (path, opts) => this.resident.get(path) ?? fs.promises.readFile(path, opts),
        writeFile: async (path, data, opts) => {
          if (
            this.activePack &&
            path === `${this.packDir}/${this.activePack}.idx` &&
            data instanceof Uint8Array
          ) {
            this.resident.set(path, data);
          }
          await fs.promises.writeFile(path, data, opts);
        },
      },
    };
  }

  /** Writes and indexes `pack`, named as git names it, by its trailing checksum. */
  async index(pack: Uint8Array, maxObjectBytes?: number): Promise<string> {
    if (pack.byteLength < 32 || decoder.decode(pack.subarray(0, 4)) !== "PACK") {
      throw new GitError("EREMOTE", "the remote sent no usable clone pack");
    }
    const name = `pack-${[...pack.subarray(-20)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    const path = `${this.packDir}/${name}.pack`;
    await this.fs.promises.mkdir(this.packDir, { recursive: true });
    if (this.options.keepPacks) await this.options.fs.promises.writeFile(path, pack);
    this.activePack = name;
    this.resident.set(path, pack);
    try {
      await this.options.git.indexPack({
        fs: this.fs,
        dir: this.options.dir,
        filepath: `.git/objects/pack/${name}.pack`,
        maxObjectBytes,
      });
    } catch (error) {
      if (this.activePack === name) this.activePack = null;
      this.resident.delete(path);
      this.resident.delete(`${this.packDir}/${name}.idx`);
      await this.options.fs.promises.unlink(path).catch(() => undefined);
      await this.options.fs.promises.unlink(`${this.packDir}/${name}.idx`).catch(() => undefined);
      throw error;
    }
    return name;
  }

  /** Stops serving the pack from memory, and deletes it unless packs are kept. */
  async release(name: string): Promise<void> {
    if (this.activePack === name) this.activePack = null;
    this.resident.delete(`${this.packDir}/${name}.pack`);
    this.resident.delete(`${this.packDir}/${name}.idx`);
    if (this.options.keepPacks) return;
    for (const extension of ["pack", "idx"]) {
      try {
        await this.options.fs.promises.unlink(`${this.packDir}/${name}.${extension}`);
      } catch {}
    }
  }
}

async function walkGitTree(
  git: FilteredCloneGitClient,
  fs: FilteredCloneFs,
  cache: object,
  dir: string,
  oid: string,
  prefix: string,
  entries: FilteredFile[],
): Promise<void> {
  const { tree } = await git.readTree({ fs, cache, dir, oid });
  for (const entry of tree) {
    const rel = prefix ? `${prefix}/${entry.path}` : entry.path;
    if (entry.type === "tree") await walkGitTree(git, fs, cache, dir, entry.oid, rel, entries);
    else entries.push({ rel, oid: entry.oid, mode: entry.mode });
  }
}
