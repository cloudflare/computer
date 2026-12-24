// A Git smart HTTP server for the workerd git suite, run in Node as the
// test Worker's outbound service so its memory is not the Durable
// Object's.
//
// Its repositories are generated on the fly rather than committed, from
// AES-256-CTR over zeros with a fixed key, so their files are
// incompressible, the same on every run, and never held whole: each
// file is hashed once, a megabyte at a time, and generated again while
// a pack streams.
//
//   /small.git  a README and one 16 MiB file, to warm the process up.
//   /large.git  a README and one 256 MiB file. `POST /large/advance`
//               adds a commit that changes 4 KiB in the middle of it,
//               and `POST /large/reset` takes it away again.
//   /many.git   a README and 96 files of 0.5 to 2 MiB, 120 MiB in all.
//   /real.git   the repository at `GIT_BENCH_REPO`, if that is set,
//               served by `git upload-pack`, for benchmarks with real
//               history.
//
// It speaks enough of protocol v0 for isomorphic-git: one ref, `have`
// lines, and `thin-pack`. Asked for a thin pack by a client that has
// the version before, it sends the changed file as a delta of that
// version, about 4 KiB, the way Git's own server would.
//
// `GET http://git.test/<name>/expected` describes what a clone of the
// current version should produce, so the test, which runs in workerd,
// needn't generate the bytes itself.
//
// It also answers `http://memory.test/*`, which reports the resident
// memory and CPU time of the workerd process running the tests, so a
// test can measure what a clone cost. See `workerdMemory()`.

import { execFileSync, spawn } from "node:child_process";
import { createCipheriv, createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { createDeflate, deflateSync } from "node:zlib";

const MiB = 1024 * 1024;
const STEP = MiB;
const KEY = Buffer.alloc(32, 7);

const COMMIT = 1;
const TREE = 2;
const BLOB = 3;
const REF_DELTA = 7;

/** A generated file: `size` bytes of keystream from `seed`, with an optional patch. */
interface FileSpec {
  path: string;
  seed: number;
  size: number;
  /** Bytes that replace the generated ones at `at`. */
  patch?: { at: number; bytes: Buffer };
}

const README = "A repository of large, generated files.\n";

function keystream(seed: number, size: number): Generator<Buffer> {
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(seed, 0);
  const cipher = createCipheriv("aes-256-ctr", KEY, iv);
  const zeros = Buffer.alloc(STEP);
  return (function* () {
    for (let done = 0; done < size; done += STEP) {
      yield cipher.update(zeros.subarray(0, Math.min(STEP, size - done)));
    }
  })();
}

/**
 * A file's bytes.
 *
 * @yields The file, a megabyte at a time.
 */
function* fileBytes(spec: FileSpec): Generator<Buffer> {
  let at = 0;
  for (const chunk of keystream(spec.seed, spec.size)) {
    const { patch } = spec;
    if (patch && patch.at < at + chunk.length && patch.at + patch.bytes.length > at) {
      const start = Math.max(patch.at, at);
      const end = Math.min(patch.at + patch.bytes.length, at + chunk.length);
      patch.bytes.copy(chunk, start - at, start - patch.at, end - patch.at);
    }
    at += chunk.length;
    yield chunk;
  }
}

function objectId(type: string, size: number, chunks: Iterable<Uint8Array>): string {
  const hash = createHash("sha1").update(`${type} ${size}\0`);
  for (const chunk of chunks) hash.update(chunk);
  return hash.digest("hex");
}

interface Blob {
  oid: string;
  sha1: string;
  spec: FileSpec;
}

const blobs = new Map<string, Blob>();

/** A file's blob, hashed once. */
function blobOf(spec: FileSpec): Blob {
  const key = `${spec.seed}:${spec.size}:${spec.patch?.at ?? ""}:${spec.patch?.bytes.toString("hex") ?? ""}`;
  const known = blobs.get(key);
  if (known) return known;
  const object = createHash("sha1").update(`blob ${spec.size}\0`);
  const plain = createHash("sha1");
  for (const chunk of fileBytes(spec)) {
    object.update(chunk);
    plain.update(chunk);
  }
  const blob = { oid: object.digest("hex"), sha1: plain.digest("hex"), spec };
  blobs.set(key, blob);
  return blob;
}

/** An object the server can send: small ones whole, blobs by spec. */
type Entry =
  | { oid: string; type: number; body: Buffer }
  | { oid: string; type: typeof BLOB; blob: Blob };

interface Version {
  commit: string;
  /** Every object in the commit and its history, by object ID. */
  objects: Map<string, Entry>;
  files: FileSpec[];
}

/** The tree objects for `files` plus the README, in a map; returns the root's ID. */
function buildTrees(files: FileSpec[], objects: Map<string, Entry>): string {
  const readme = Buffer.from(README);
  const readmeId = objectId("blob", readme.length, [readme]);
  objects.set(readmeId, { oid: readmeId, type: BLOB, body: readme });
  interface Dir {
    files: Map<string, string>;
    dirs: Map<string, Dir>;
  }
  const root: Dir = { files: new Map([["README.md", readmeId]]), dirs: new Map() };
  for (const spec of files) {
    const blob = blobOf(spec);
    objects.set(blob.oid, { oid: blob.oid, type: BLOB, blob });
    const parts = spec.path.split("/");
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      let next = dir.dirs.get(part);
      if (!next) {
        next = { files: new Map(), dirs: new Map() };
        dir.dirs.set(part, next);
      }
      dir = next;
    }
    dir.files.set(parts[parts.length - 1], blob.oid);
  }
  const write = (dir: Dir): string => {
    const entries: { name: string; mode: string; oid: string }[] = [];
    for (const [name, oid] of dir.files) entries.push({ name, mode: "100644", oid });
    for (const [name, sub] of dir.dirs) entries.push({ name, mode: "40000", oid: write(sub) });
    // Git sorts a tree's entries by name, a directory's as if it ended in "/".
    const key = (entry: { name: string; mode: string }) =>
      entry.mode === "40000" ? `${entry.name}/` : entry.name;
    entries.sort((a, b) => Buffer.compare(Buffer.from(key(a)), Buffer.from(key(b))));
    const body = Buffer.concat(
      entries.map((entry) =>
        Buffer.concat([
          Buffer.from(`${entry.mode} ${entry.name}\0`),
          Buffer.from(entry.oid, "hex"),
        ]),
      ),
    );
    const oid = objectId("tree", body.length, [body]);
    objects.set(oid, { oid, type: TREE, body });
    return oid;
  };
  return write(root);
}

/** A repository's linear history, one list of files per commit. */
const HISTORIES: Record<string, () => FileSpec[][]> = {
  small: () => [[{ path: "large.bin", seed: 1, size: 16 * MiB }]],
  large: () => {
    const first: FileSpec = { path: "large.bin", seed: 0, size: 256 * MiB };
    const patch = { at: 100 * MiB + 12345, bytes: Buffer.concat([...keystream(9, 4096)]) };
    return [[first], [{ ...first, patch }]];
  },
  many: () => [
    Array.from({ length: 96 }, (_, index) => ({
      path: `data/${String(index).padStart(3, "0")}.bin`,
      seed: 100 + index,
      size: ((index % 4) + 1) * 512 * 1024,
    })),
  ],
};

const versions = new Map<string, Version[]>();

function history(name: string): Version[] {
  const known = versions.get(name);
  if (known) return known;
  const list: Version[] = [];
  let parent: string | undefined;
  const objects = new Map<string, Entry>();
  for (const [index, files] of HISTORIES[name]().entries()) {
    const tree = buildTrees(files, objects);
    const lines = [
      `tree ${tree}`,
      ...(parent ? [`parent ${parent}`] : []),
      `author Test <test@example.com> ${1700000000 + index} +0000`,
      `committer Test <test@example.com> ${1700000000 + index} +0000`,
      "",
      `Commit ${index + 1}`,
    ];
    const body = Buffer.from(`${lines.join("\n")}\n`);
    const commit = objectId("commit", body.length, [body]);
    objects.set(commit, { oid: commit, type: COMMIT, body });
    list.push({ commit, objects: new Map(objects), files });
    parent = commit;
  }
  versions.set(name, list);
  return list;
}

/** How many of each repository's commits are served now. */
const served = new Map<string, number>();

function current(name: string): Version {
  const list = history(name);
  return list[(served.get(name) ?? 1) - 1];
}

function pktLine(text: string | Buffer): Buffer {
  const payload = typeof text === "string" ? Buffer.from(text) : text;
  const length = Buffer.from((payload.length + 4).toString(16).padStart(4, "0"));
  return Buffer.concat([length, payload]);
}

const FLUSH = Buffer.from("0000");

// A pack entry's header: type and size, seven bits at a time.
function entryHeader(type: number, size: number): Buffer {
  const bytes: number[] = [];
  let byte = (type << 4) | (size & 0x0f);
  let rest = Math.floor(size / 16);
  while (rest > 0) {
    bytes.push(byte | 0x80);
    byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }
  bytes.push(byte);
  return Buffer.from(bytes);
}

function varint(value: number): number[] {
  const bytes: number[] = [];
  do {
    let byte = value & 0x7f;
    value = Math.floor(value / 128);
    if (value > 0) byte |= 0x80;
    bytes.push(byte);
  } while (value > 0);
  return bytes;
}

/** A delta that copies `base` but for `patch`, which it inserts. */
function patchDelta(size: number, patch: { at: number; bytes: Buffer }): Buffer {
  const out: number[] = [...varint(size), ...varint(size)];
  const copy = (offset: number, length: number) => {
    for (let done = 0; done < length;) {
      const step = Math.min(8 * MiB, length - done);
      const at = offset + done;
      let op = 0x80;
      const args: number[] = [];
      for (let byte = 0; byte < 4; byte++) {
        const value = Math.floor(at / 2 ** (8 * byte)) & 0xff;
        if (value) {
          op |= 1 << byte;
          args.push(value);
        }
      }
      for (let byte = 0; byte < 3; byte++) {
        const value = Math.floor(step / 2 ** (8 * byte)) & 0xff;
        if (value) {
          op |= 16 << byte;
          args.push(value);
        }
      }
      out.push(op, ...args);
      done += step;
    }
  };
  copy(0, patch.at);
  for (let done = 0; done < patch.bytes.length; done += 127) {
    const piece = patch.bytes.subarray(done, done + 127);
    out.push(piece.length, ...piece);
  }
  copy(patch.at + patch.bytes.length, size - patch.at - patch.bytes.length);
  return Buffer.from(out);
}

/**
 * The pack: header, entries, then the trailing SHA-1. A blob whose
 * unpatched version the client has goes as a delta of it when `thin`.
 *
 * @yields The pack, a piece at a time.
 */
async function* packBytes(
  entries: Entry[],
  has: Set<string>,
  thin: boolean,
): AsyncGenerator<Buffer> {
  const hash = createHash("sha1");
  const emit = (bytes: Buffer): Buffer => {
    hash.update(bytes);
    return bytes;
  };
  const header = Buffer.alloc(12);
  header.write("PACK", 0);
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(entries.length, 8);
  yield emit(header);
  for (const entry of entries) {
    if ("body" in entry) {
      yield emit(entryHeader(entry.type, entry.body.length));
      yield emit(deflateSync(entry.body));
      continue;
    }
    const { spec } = entry.blob;
    const base = spec.patch ? blobOf({ ...spec, patch: undefined }) : undefined;
    if (thin && spec.patch && base && has.has(base.oid)) {
      const delta = patchDelta(spec.size, spec.patch);
      yield emit(
        Buffer.concat([entryHeader(REF_DELTA, delta.length), Buffer.from(base.oid, "hex")]),
      );
      yield emit(deflateSync(delta));
      continue;
    }
    yield emit(entryHeader(BLOB, spec.size));
    // Random bytes don't compress; level 1 keeps the server quick while
    // still sending a real deflate stream.
    const deflate = Readable.from(fileBytes(spec)).pipe(createDeflate({ level: 1 }));
    for await (const chunk of deflate) yield emit(chunk as Buffer);
  }
  yield hash.digest();
}

async function write(res: ServerResponse, bytes: Buffer): Promise<void> {
  if (!res.write(bytes)) await new Promise<void>((resolve) => res.once("drain", resolve));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Serve the repository at `GIT_BENCH_REPO` with `git upload-pack`. */
async function serveReal(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const dir = process.env.GIT_BENCH_REPO;
  if (!dir) {
    res.writeHead(404).end("set GIT_BENCH_REPO to a repository to serve it here");
    return;
  }
  if (req.method === "GET" && url.pathname === "/real/expected") {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ commit: commit.trim() }));
    return;
  }
  const advertise = req.method === "GET" && url.pathname.endsWith("/info/refs");
  if (!advertise && !(req.method === "POST" && url.pathname.endsWith("/git-upload-pack"))) {
    res.writeHead(404).end();
    return;
  }
  const args = ["upload-pack", "--stateless-rpc", ...(advertise ? ["--advertise-refs"] : []), dir];
  const child = spawn("git", args, { stdio: ["pipe", "pipe", "inherit"] });
  res.writeHead(200, {
    "content-type": `application/x-git-upload-pack-${advertise ? "advertisement" : "result"}`,
  });
  if (advertise) {
    res.write(Buffer.concat([pktLine("# service=git-upload-pack\n"), FLUSH]));
    child.stdin.end();
  } else {
    req.pipe(child.stdin);
  }
  for await (const chunk of child.stdout) await write(res, chunk as Buffer);
  res.end();
}

async function serveGit(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const name = /^\/(\w+)(\.git)?(\/|$)/.exec(url.pathname)?.[1] ?? "";
  if (name === "real") {
    await serveReal(req, res, url);
    return;
  }
  if (!(name in HISTORIES)) {
    res.writeHead(404).end();
    return;
  }
  if (req.method === "POST" && url.pathname === `/${name}/advance`) {
    served.set(name, Math.min((served.get(name) ?? 1) + 1, history(name).length));
    res.writeHead(204).end();
    return;
  }
  if (req.method === "POST" && url.pathname === `/${name}/reset`) {
    served.set(name, 1);
    res.writeHead(204).end();
    return;
  }
  const version = current(name);
  if (req.method === "GET" && url.pathname === `/${name}/expected`) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        commit: version.commit,
        readme: README,
        files: Object.fromEntries(
          version.files.map((spec) => [spec.path, { size: spec.size, sha1: blobOf(spec).sha1 }]),
        ),
      }),
    );
    return;
  }
  if (req.method === "GET" && url.pathname.endsWith("/info/refs")) {
    res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
    const capabilities =
      "side-band-64k ofs-delta thin-pack shallow no-progress " +
      "symref=HEAD:refs/heads/main agent=large-git-server";
    res.end(
      Buffer.concat([
        pktLine("# service=git-upload-pack\n"),
        FLUSH,
        pktLine(Buffer.from(`${version.commit} HEAD\0${capabilities}\n`)),
        pktLine(`${version.commit} refs/heads/main\n`),
        FLUSH,
      ]),
    );
    return;
  }
  if (req.method === "POST" && url.pathname.endsWith("/git-upload-pack")) {
    const request = await readBody(req);
    if (!request.includes(`want ${version.commit}`)) {
      res.writeHead(400).end("unexpected want");
      return;
    }
    const thin = /want [0-9a-f]{40} [^\n]*\bthin-pack\b/.test(request);
    // What the client has: every object of the newest version it names.
    const haves = new Set([...request.matchAll(/have ([0-9a-f]{40})/g)].map((match) => match[1]));
    const common = history(name)
      .filter((candidate) => haves.has(candidate.commit))
      .pop();
    const has = new Set(common?.objects.keys() ?? []);
    const entries = [...version.objects.values()].filter((entry) => !has.has(entry.oid));
    res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
    await write(res, pktLine(common ? `ACK ${common.commit}\n` : "NAK\n"));
    await write(res, pktLine(Buffer.from(`\x02Counting objects: ${entries.length}, done.\n`)));
    for await (const piece of packBytes(entries, has, thin)) {
      for (let offset = 0; offset < piece.length; offset += 65515) {
        const data = piece.subarray(offset, offset + 65515);
        await write(res, pktLine(Buffer.concat([Buffer.from([1]), data])));
      }
    }
    res.end(FLUSH);
    return;
  }
  res.writeHead(404).end();
}

// -- workerd's memory -------------------------------------------------

/** The workerd processes started by this Node process, newest last. */
function workerdProcesses(): number[] {
  const parents = new Map<number, number>();
  const names = new Map<number, string>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      // The name is in parentheses and may hold spaces; the parent pid follows it.
      const close = stat.lastIndexOf(")");
      const name = stat.slice(stat.indexOf("(") + 1, close);
      const fields = stat.slice(close + 2).split(" ");
      names.set(Number(entry), name);
      parents.set(Number(entry), Number(fields[1]));
    } catch {
      // The process ended while we looked.
    }
  }
  const descends = (pid: number): boolean => {
    for (let at = parents.get(pid); at !== undefined && at > 1; at = parents.get(at)) {
      if (at === process.pid) return true;
    }
    return false;
  };
  return [...names]
    .filter(([pid, name]) => name === "workerd" && descends(pid))
    .map(([pid]) => pid)
    .sort((a, b) => a - b);
}

// User and system CPU time the process has used, in milliseconds.
function cpuMs(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // utime and stime, fields 14 and 15 of stat(5), in clock ticks of 10 ms.
  return (Number(fields[11]) + Number(fields[12])) * 10;
}

function statusKiB(pid: number, field: "VmRSS" | "VmHWM"): number {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const match = new RegExp(`^${field}:\\s+(\\d+) kB`, "m").exec(status);
  if (!match) throw new Error(`no ${field} for process ${pid}`);
  return Number(match[1]);
}

/**
 * `reset` clears the workerd processes' peak resident memory and
 * returns their current resident memory; `peak` returns the peak since
 * the last reset. Both also return the CPU time each process has used
 * and the time now, in milliseconds. Both answer `{ supported: false }`
 * where /proc can't say, which is anywhere but Linux.
 */
export function workerdMemory(action: "reset" | "peak"): Record<string, unknown> {
  if (process.platform !== "linux") return { supported: false };
  const pids = workerdProcesses();
  // On Linux this should always find workerd: fail rather than skip the bound.
  if (pids.length === 0) throw new Error("found no workerd process to measure");
  if (action === "reset") {
    // Writing 5 to clear_refs resets VmHWM to the current VmRSS.
    for (const pid of pids) writeFileSync(`/proc/${pid}/clear_refs`, "5");
    return {
      supported: true,
      pids,
      rssBytes: pids.map((pid) => statusKiB(pid, "VmRSS") * 1024),
      cpuMs: pids.map(cpuMs),
      now: performance.now(),
    };
  }
  return {
    supported: true,
    pids,
    peakBytes: pids.map((pid) => statusKiB(pid, "VmHWM") * 1024),
    cpuMs: pids.map(cpuMs),
    now: performance.now(),
  };
}

/** The outbound service: the Git server and the memory probe. */
export async function largeGitServer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  try {
    if (url.hostname === "memory.test") {
      const action = url.pathname === "/reset" ? "reset" : "peak";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(workerdMemory(action)));
      return;
    }
    if (url.hostname === "git.test") {
      await serveGit(req, res, url);
      return;
    }
    res.writeHead(502).end(`no outbound route to ${url.hostname}`);
  } catch (error) {
    if (!res.headersSent) res.writeHead(500);
    res.end(String(error));
  }
}
