// Tests for protocol-v2 filtered and streaming shallow clones
// (`filtered-clone.ts` and `pack-stream.ts`), wired into
// `createGitClient()` and `cloneWith()`.

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

import { SQLiteTestStorage } from "@cloudflare/dofs/testing";
import git from "isomorphic-git";
import { Volume, createFsFromVolume } from "memfs";
import { describe, expect, it, vi } from "vitest";

import { Workspace } from "../workspace";
import { cloneWith } from "./clone";
import { type FilteredCloneGitClient, filteredShallowClone, pktLines } from "./filtered-clone";
import { createGitClient } from "./index";
import { type ApplyDeltaFn, streamBlobs } from "./pack-stream";

const REMOTE = "https://git.example.test/owner/repo.git";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function pkt(line: string | Uint8Array): Uint8Array {
  const body = typeof line === "string" ? encoder.encode(line) : line;
  return new Uint8Array([
    ...encoder.encode((body.byteLength + 4).toString(16).padStart(4, "0")),
    ...body,
  ]);
}

const FLUSH = encoder.encode("0000");
const MAX_BAND_BYTES = 65_515;

function packResponse(pack: Uint8Array): Uint8Array {
  const lines = [pkt("packfile\n")];
  for (let at = 0; at < pack.byteLength; at += MAX_BAND_BYTES) {
    const data = pack.subarray(at, at + MAX_BAND_BYTES);
    const band = new Uint8Array(data.byteLength + 1);
    band[0] = 1;
    band.set(data, 1);
    lines.push(pkt(band));
  }
  lines.push(FLUSH);
  const response = new Uint8Array(lines.reduce((total, line) => total + line.byteLength, 0));
  let offset = 0;
  for (const line of lines) {
    response.set(line, offset);
    offset += line.byteLength;
  }
  return response;
}

function chunkedStream(bytes: Uint8Array, chunkSize = 16_384): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.byteLength) {
        controller.close();
        return;
      }
      const chunk = bytes.slice(at, at + chunkSize);
      at += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
}

type RemoteEntry = { content: string | Uint8Array; mode?: string } | { submodule: string };

/** Build an in-memory protocol-v2 smart-HTTP remote that advertises `fetch=shallow filter`. */
async function filteringRemote(
  files: Record<string, RemoteEntry>,
  options: {
    url?: string;
    advertiseFilter?: boolean;
    advertiseStatus?: number;
    symrefBranch?: string | null;
  } = {},
) {
  const remoteUrl = options.url ?? REMOTE;
  const advertiseFilter = options.advertiseFilter ?? true;
  const advertiseStatus = options.advertiseStatus ?? 200;
  const symrefBranch = options.symrefBranch === undefined ? "main" : options.symrefBranch;
  const fs = createFsFromVolume(new Volume());
  const dir = "/remote";
  await git.init({ fs, dir, defaultBranch: "main" });
  const blobsByPath = new Map<string, string>();
  const writeTree = async (prefix: string): Promise<string> => {
    const entries: Array<{
      mode: string;
      path: string;
      oid: string;
      type: "blob" | "tree" | "commit";
    }> = [];
    const dirs = new Set<string>();
    for (const [path, entry] of Object.entries(files)) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      if (rest.includes("/")) {
        dirs.add(rest.slice(0, rest.indexOf("/")));
        continue;
      }
      if ("submodule" in entry) {
        entries.push({ mode: "160000", path: rest, oid: entry.submodule, type: "commit" });
        continue;
      }
      const blob =
        typeof entry.content === "string" ? encoder.encode(entry.content) : entry.content;
      const oid = await git.writeBlob({ fs, dir, blob });
      blobsByPath.set(path, oid);
      entries.push({ mode: entry.mode ?? "100644", path: rest, oid, type: "blob" });
    }
    for (const name of dirs) {
      entries.push({
        mode: "040000",
        path: name,
        oid: await writeTree(`${prefix}${name}/`),
        type: "tree",
      });
    }
    return git.writeTree({ fs, dir, tree: entries });
  };
  const tree = await writeTree("");
  const who = { name: "A", email: "a@example.com", timestamp: 1_700_000_000, timezoneOffset: 0 };
  const commit = await git.writeCommit({
    fs,
    dir,
    commit: { tree, parent: [], author: who, committer: who, message: "initial\n" },
  });

  const fetches: string[][] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === `${remoteUrl}/info/refs?service=git-upload-pack`) {
      if (advertiseStatus !== 200) return new Response("not found", { status: advertiseStatus });
      const caps = advertiseFilter ? "fetch=shallow filter\n" : "fetch=shallow\n";
      return new Response(
        new Uint8Array([...pkt("version 2\n"), ...pkt("ls-refs\n"), ...pkt(caps), ...FLUSH]),
      );
    }
    const lines = pktLines(new Uint8Array(await request.arrayBuffer()))
      .filter((line): line is Uint8Array => line !== null)
      .map((line) => decoder.decode(line));
    if (lines[0] === "command=ls-refs\n") {
      const refLines: Uint8Array[] = [];
      if (symrefBranch !== null) {
        refLines.push(pkt(`${commit} HEAD symref-target:refs/heads/${symrefBranch}\n`));
        refLines.push(pkt(`${commit} refs/heads/${symrefBranch}\n`));
      } else {
        refLines.push(pkt(`${commit} HEAD\n`));
      }
      return new Response(new Uint8Array([...refLines.flatMap((l) => [...l]), ...FLUSH]));
    }
    const args = lines.slice(2);
    fetches.push(args);
    const wants = args.filter((arg) => arg.startsWith("want ")).map((arg) => arg.slice(5).trim());
    const oids = args.includes("filter blob:none\n")
      ? ((
          await git.walk({
            fs,
            dir,
            trees: [git.TREE({ ref: commit })],
            map: async (_path, [e]) => ((await e?.type()) === "tree" ? e?.oid() : undefined),
          })
        )
          .filter(Boolean)
          .concat(commit) as string[])
      : wants;
    const { packfile } = await git.packObjects({ fs, dir, oids, write: false });
    if (!packfile) throw new Error("packObjects returned no packfile");
    return new Response(chunkedStream(packResponse(packfile)));
  };

  return { commit, blobsByPath, fetches, fetch: fetchImpl };
}

function encodePackObjHeader(type: number, size: number): Uint8Array {
  const bytes: number[] = [];
  let byte = (type << 4) | (size & 0x0f);
  let rest = Math.floor(size / 16);
  while (rest > 0) {
    bytes.push(byte | 0x80);
    byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }
  bytes.push(byte);
  return new Uint8Array(bytes);
}

function encodeVarint(value: number): Uint8Array {
  const bytes: number[] = [];
  let n = value;
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    bytes.push(b);
  } while (n > 0);
  return new Uint8Array(bytes);
}

function encodeOfsDistance(distance: number): Uint8Array {
  const bytes = [distance & 0x7f];
  let n = Math.floor(distance / 128);
  while (n > 0) {
    n -= 1;
    bytes.unshift(0x80 | (n & 0x7f));
    n = Math.floor(n / 128);
  }
  return new Uint8Array(bytes);
}

function buildPack(entries: Uint8Array[]): Uint8Array {
  const header = new Uint8Array(12);
  header.set(encoder.encode("PACK"), 0);
  new DataView(header.buffer).setUint32(4, 2, false);
  new DataView(header.buffer).setUint32(8, entries.length, false);
  const body = Buffer.concat([header, ...entries]);
  const trailer = createHash("sha1").update(body).digest();
  return Buffer.concat([body, trailer]);
}

function blobSha(data: Uint8Array): string {
  return createHash("sha1").update(`blob ${data.byteLength}\0`).update(data).digest("hex");
}

describe("filteredShallowClone through Workspace", () => {
  it("clones depth-1 with kept blob packs so status and diff work", async () => {
    const remote = await filteringRemote({
      "README.md": { content: "# hello\n" },
      "src/app.ts": { content: "export const x = 1;\n" },
      "bin/run.sh": { content: "#!/bin/sh\necho hi\n", mode: "100755" },
      "link.md": { content: "README.md", mode: "120000" },
      "vendor/sub": { submodule: "1111111111111111111111111111111111111111" },
    });

    const ws = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remote.fetch }),
    });
    await ws.ready();

    await ws.git.clone({ url: REMOTE, depth: 1 });

    expect(await ws.fs.readFile("/README.md", "utf8")).toBe("# hello\n");
    expect(await ws.fs.readFile("/src/app.ts", "utf8")).toBe("export const x = 1;\n");
    expect(await ws.fs.readlink("/link.md")).toBe("README.md");
    expect(await ws.fs.readFile("/.git/shallow", "utf8")).toBe(`${remote.commit}\n`);
    expect(await ws.git.currentBranch()).toBe("main");

    // Metadata fetch used `filter blob:none`, followed by blob batch fetch.
    expect(remote.fetches.length).toBe(2);
    expect(remote.fetches[0]).toContain("filter blob:none\n");

    // Modifying a file produces a real diff because blob packs were kept.
    await ws.fs.writeFile("/README.md", "# updated\n");
    const patch = await ws.git.diff();
    expect(patch).toContain("-# hello");
    expect(patch).toContain("+# updated");
  });

  it("streams blobs in one request without keeping blob packs when discardBlobPacks is true", async () => {
    const remote = await filteringRemote({
      "a.txt": { content: "alpha\n" },
      "dir/b.txt": { content: "beta\n" },
      "dir/c.txt": { content: "gamma\n" },
    });

    const ws = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remote.fetch }),
    });
    await ws.ready();

    await ws.git.clone({ url: REMOTE, depth: 1, discardBlobPacks: true });

    expect(await ws.fs.readFile("/a.txt", "utf8")).toBe("alpha\n");
    expect(await ws.fs.readFile("/dir/b.txt", "utf8")).toBe("beta\n");
    expect(await ws.fs.readFile("/dir/c.txt", "utf8")).toBe("gamma\n");

    // 1 commit/tree fetch + 1 single streaming blob fetch.
    expect(remote.fetches.length).toBe(2);
    // Only the commit/tree pack is kept in .git/objects/pack.
    const packFiles = (await ws.fs.readdir("/.git/objects/pack")).filter((f) =>
      (typeof f === "string" ? f : f.name).endsWith(".pack"),
    );
    expect(packFiles.length).toBe(1);
  });

  it("skips fetching blobs outside paths in both default and streaming modes", async () => {
    const remoteKeep = await filteringRemote({
      "keep/one.txt": { content: "one\n" },
      "skip/big.bin": { content: new Uint8Array(4096).fill(0x42) },
    });
    const wsKeep = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remoteKeep.fetch }),
    });
    await wsKeep.ready();

    await wsKeep.git.clone({ url: REMOTE, depth: 1, paths: ["keep"] });
    expect(await wsKeep.fs.readFile("/keep/one.txt", "utf8")).toBe("one\n");
    await expect(wsKeep.fs.readFile("/skip/big.bin")).rejects.toThrow("no such file");
    const skippedOidKeep = remoteKeep.blobsByPath.get("skip/big.bin");
    expect(skippedOidKeep).toBeDefined();
    expect(remoteKeep.fetches.slice(1).flat()).not.toContain(`want ${skippedOidKeep}\n`);
    // Kept pack still holds the checked-out file's blob so git diff on that path works.
    await wsKeep.fs.writeFile("/keep/one.txt", "two-updated\n");
    expect(await wsKeep.git.diff({ paths: ["keep"] })).toContain("+two-updated");

    const remoteDiscard = await filteringRemote({
      "keep/one.txt": { content: "one\n" },
      "skip/big.bin": { content: new Uint8Array(4096).fill(0x42) },
    });
    const wsDiscard = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remoteDiscard.fetch }),
    });
    await wsDiscard.ready();

    await wsDiscard.git.clone({
      url: REMOTE,
      depth: 1,
      paths: ["keep"],
      discardBlobPacks: true,
    });
    expect(await wsDiscard.fs.readFile("/keep/one.txt", "utf8")).toBe("one\n");
    const skippedOidDiscard = remoteDiscard.blobsByPath.get("skip/big.bin");
    expect(remoteDiscard.fetches.slice(1).flat()).not.toContain(`want ${skippedOidDiscard}\n`);
  });

  it("refuses to write through a pre-existing symlink in the destination", async () => {
    const remote = await filteringRemote({
      "a/pwn.txt": { content: "overwritten\n" },
    });
    const ws = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remote.fetch }),
    });
    await ws.ready();
    await ws.fs.mkdir("/victim", { recursive: true });
    await ws.fs.mkdir("/repo", { recursive: true });
    await ws.fs.symlink("/victim", "/repo/a");

    await expect(ws.git.clone({ url: REMOTE, dir: "/repo", depth: 1 })).rejects.toThrow(
      "symbolic link",
    );
    await expect(ws.fs.readFile("/victim/pwn.txt")).rejects.toThrow("no such file");
  });

  it("rejects branch names containing newlines before writing .git/config or HEAD", async () => {
    const remote = await filteringRemote(
      { "a.txt": { content: "a\n" } },
      { symrefBranch: "main\n[core]\n\tfsmonitor=evil" },
    );
    const ws = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remote.fetch }),
    });
    await ws.ready();

    await expect(ws.git.clone({ url: REMOTE, depth: 1 })).rejects.toThrow("unsafe ref name");
    await expect(ws.fs.readFile("/.git/config")).rejects.toThrow("no such file");
  });

  it("supports commit SHA and refs/heads/<name> as ref, and detached server HEAD without inventing main", async () => {
    const remote = await filteringRemote({ "a.txt": { content: "a\n" } });
    const wsSha = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remote.fetch }),
    });
    await wsSha.ready();
    await wsSha.git.clone({ url: REMOTE, depth: 1, ref: remote.commit });
    expect(await wsSha.fs.readFile("/a.txt", "utf8")).toBe("a\n");
    expect(await wsSha.fs.readFile("/.git/HEAD", "utf8")).toBe(`${remote.commit}\n`);

    const wsFullRef = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remote.fetch }),
    });
    await wsFullRef.ready();
    await wsFullRef.git.clone({ url: REMOTE, depth: 1, ref: "refs/heads/main" });
    expect(await wsFullRef.git.currentBranch()).toBe("main");

    const detachedRemote = await filteringRemote(
      { "a.txt": { content: "a\n" } },
      { symrefBranch: null },
    );
    const wsDetached = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: detachedRemote.fetch }),
    });
    await wsDetached.ready();
    await wsDetached.git.clone({ url: REMOTE, depth: 1 });
    expect(await wsDetached.fs.readFile("/.git/HEAD", "utf8")).toBe(`${detachedRemote.commit}\n`);
    await expect(wsDetached.fs.readFile("/.git/refs/remotes/origin/main")).rejects.toThrow(
      "no such file",
    );
  });

  it("does not append .git to URLs and falls back on 404 from /info/refs", async () => {
    const noGitUrl = "https://git.example.test/owner/repo";
    const remote = await filteringRemote({ "a.txt": { content: "ok\n" } }, { url: noGitUrl });
    const ws = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remote.fetch }),
    });
    await ws.ready();
    await ws.git.clone({ url: noGitUrl, depth: 1 });
    expect(await ws.fs.readFile("/a.txt", "utf8")).toBe("ok\n");

    const missing = await filteringRemote(
      { "a.txt": { content: "ok\n" } },
      { advertiseStatus: 404 },
    );
    const fs = createFsFromVolume(new Volume());
    const result = await filteredShallowClone({
      git: git as unknown as FilteredCloneGitClient,
      fs: fs as unknown as Parameters<typeof filteredShallowClone>[0]["fs"],
      fetch: missing.fetch,
      url: REMOTE,
      dir: "/repo",
    });
    expect(result).toBe(false);
  });

  it("cleans up .git on a failed clone into / so retries succeed", async () => {
    const remote = await filteringRemote({ "a.txt": { content: "ok\n" } });
    let fail = true;
    const flakyFetch: typeof globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (fail && req.method === "POST" && req.url.endsWith("/git-upload-pack")) {
        const body = await req.clone().text();
        if (body.includes("filter blob:none")) {
          fail = false;
          return new Response("boom", { status: 500 });
        }
      }
      return remote.fetch(input, init);
    };

    const ws = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: flakyFetch }),
    });
    await ws.ready();

    await expect(ws.git.clone({ url: REMOTE, depth: 1 })).rejects.toThrow("500");
    await expect(ws.fs.stat("/.git")).rejects.toThrow("no such path");

    // Retry into / succeeds cleanly.
    await ws.git.clone({ url: REMOTE, depth: 1 });
    expect(await ws.fs.readFile("/a.txt", "utf8")).toBe("ok\n");
  });

  it("checks uncompressed size against maxInflatedBlobBytes (not maxBlobBytes) in both modes and emits onProgress", async () => {
    const compressible = new Uint8Array(2000).fill(0x61);
    const remote = await filteringRemote({ "zeros.txt": { content: compressible } });

    const wsOk = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remote.fetch }),
    });
    await wsOk.ready();
    const oversized: string[] = [];
    const progress: Array<{ phase: string; loaded: number; total?: number }> = [];
    await wsOk.git.clone({
      url: REMOTE,
      depth: 1,
      maxBlobBytes: 512,
      maxInflatedBlobBytes: 4096,
      onOversize: async (path) => {
        oversized.push(path);
      },
      onProgress: (event) => {
        progress.push(event);
      },
    });
    expect(oversized).toEqual([]);
    expect((await wsOk.fs.readFile("/zeros.txt", "utf8")).length).toBe(2000);
    expect(progress.length).toBeGreaterThan(0);

    const wsFail = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remote.fetch }),
    });
    await wsFail.ready();
    await expect(
      wsFail.git.clone({
        url: REMOTE,
        depth: 1,
        maxBlobBytes: 512,
        maxInflatedBlobBytes: 1000,
      }),
    ).rejects.toThrow("maximum cloneable file size");
  });

  it("invokes onOversize for files above maxBlobBytes in streaming mode", async () => {
    const large = new Uint8Array(8192);
    for (let i = 0; i < large.length; i++) large[i] = (i * 37) & 0xff;
    const remote = await filteringRemote({
      "small.txt": { content: "ok\n" },
      "big.tar": { content: large },
    });

    const ws = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remote.fetch }),
    });
    await ws.ready();

    const oversized: Array<{ path: string; size: number }> = [];
    await ws.git.clone({
      url: REMOTE,
      depth: 1,
      discardBlobPacks: true,
      maxBlobBytes: 1024,
      maxInflatedBlobBytes: 1024,
      onOversize: async (path, size) => {
        oversized.push({ path, size });
      },
    });

    expect(await ws.fs.readFile("/small.txt", "utf8")).toBe("ok\n");
    expect(oversized).toEqual([{ path: "/big.tar", size: large.byteLength }]);
    expect(await ws.fs.readFile("/big.tar", "utf8")).toBe("");
  });

  it("falls back to isomorphic-git clone when remote does not advertise filter", async () => {
    const remote = await filteringRemote(
      { "a.txt": { content: "a\n" } },
      { advertiseFilter: false },
    );
    const cloneSpy = vi.fn<() => Promise<void>>(async () => {});
    const checkoutSpy = vi.fn<() => Promise<void>>(async () => {});

    const fs = createFsFromVolume(new Volume());
    const gitWithSpies = {
      ...(git as unknown as FilteredCloneGitClient),
      clone: cloneSpy,
      checkout: checkoutSpy,
    };

    await cloneWith({
      git: gitWithSpies,
      http: {},
      fs,
      fetch: remote.fetch,
      url: REMOTE,
      dir: "/repo",
      depth: 1,
    });

    expect(cloneSpy).toHaveBeenCalledTimes(1);
    expect(checkoutSpy).toHaveBeenCalledTimes(1);
  });

  it("returns false without touching fs when remote lacks filter capability", async () => {
    const remote = await filteringRemote(
      { "a.txt": { content: "a\n" } },
      { advertiseFilter: false },
    );
    const fs = createFsFromVolume(new Volume());
    const result = await filteredShallowClone({
      git: git as unknown as FilteredCloneGitClient,
      fs: fs as unknown as Parameters<typeof filteredShallowClone>[0]["fs"],
      fetch: remote.fetch,
      url: REMOTE,
      dir: "/repo",
    });
    expect(result).toBe(false);
    await expect(fs.promises.stat("/repo")).rejects.toThrow("ENOENT");
  });
});

describe("streamBlobs", () => {
  it("resolves OFS_DELTA blobs with base evicted from cache via readBase, and steps over oversize blobs", async () => {
    const baseData = Buffer.from(`${"A".repeat(200)}base-content\n`);
    const baseOid = blobSha(baseData);

    // Oversize blob in the middle that should be stepped over without buffering.
    const oversizeData = Buffer.alloc(4096);
    for (let i = 0; i < oversizeData.length; i++) oversizeData[i] = (i * 17) & 0xff;
    const oversizeOid = blobSha(oversizeData);

    // Build an OFS_DELTA that copies the first 200 bytes of baseData and appends "delta!\n".
    const suffix = Buffer.from("delta!\n");
    const targetData = Buffer.concat([baseData.subarray(0, 200), suffix]);
    const targetOid = blobSha(targetData);
    const deltaInstructions = Buffer.concat([
      encodeVarint(baseData.byteLength),
      encodeVarint(targetData.byteLength),
      // Copy from offset 0, size 200 (0xc8): op = 0x80 | 0x10 (size byte 0 present)
      Buffer.from([0x80 | 0x10, 200]),
      // Insert suffix
      Buffer.from([suffix.byteLength]),
      suffix,
    ]);

    const entry1 = Buffer.concat([
      encodePackObjHeader(3, baseData.byteLength),
      deflateSync(baseData),
    ]);
    const entry2 = Buffer.concat([
      encodePackObjHeader(3, oversizeData.byteLength),
      deflateSync(oversizeData),
    ]);
    const deltaOffset = 12 + entry1.byteLength + entry2.byteLength;
    const distanceToBase = deltaOffset - 12;
    const entry3 = Buffer.concat([
      encodePackObjHeader(6, deltaInstructions.byteLength),
      encodeOfsDistance(distanceToBase),
      deflateSync(deltaInstructions),
    ]);

    const pack = buildPack([entry1, entry2, entry3]);
    const wanted = new Set([baseOid, oversizeOid, targetOid]);
    const received = new Map<string, Buffer>();
    const oversized: Array<{ oid: string; size: number }> = [];

    const applyDelta = (git as unknown as { applyDelta: ApplyDeltaFn }).applyDelta;

    await streamBlobs(
      chunkedStream(packResponse(pack), 128),
      wanted,
      async (oid, blob) => {
        received.set(oid, Buffer.from(blob));
      },
      {
        maxDeflatedBytes: 1024,
        maxInflatedBytes: 1024,
        // 0-byte base cache forces readBase to be exercised for entry3!
        baseCacheBytes: 0,
        applyDelta,
        readBase: async (oid) => received.get(oid),
        onOversize: async (oid, size) => {
          oversized.push({ oid, size });
        },
      },
    );

    expect(received.get(baseOid)?.equals(baseData)).toBe(true);
    expect(received.get(targetOid)?.equals(targetData)).toBe(true);
    expect(oversized).toEqual([{ oid: oversizeOid, size: oversizeData.byteLength }]);
  });

  it("follows GitLab-style 301 redirects from /repo to /repo.git for subsequent upload-pack requests", async () => {
    const noGitUrl = "https://git.example.test/owner/repo";
    const remote = await filteringRemote({ "a.txt": { content: "ok\n" } }, { url: REMOTE });
    const gitlabFetch: typeof globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.url === `${noGitUrl}/info/refs?service=git-upload-pack`) {
        const res = await remote.fetch(`${REMOTE}/info/refs?service=git-upload-pack`, init);
        // Simulate fetch following a 301 redirect to /owner/repo.git/info/refs?...
        Object.defineProperty(res, "url", {
          value: `${REMOTE}/info/refs?service=git-upload-pack`,
        });
        return res;
      }
      if (req.url === `${noGitUrl}/git-upload-pack`) {
        return new Response("Unprocessable Entity", { status: 422 });
      }
      return remote.fetch(input, init);
    };
    const ws = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: gitlabFetch }),
    });
    await ws.ready();
    await ws.git.clone({ url: noGitUrl, depth: 1 });
    expect(await ws.fs.readFile("/a.txt", "utf8")).toBe("ok\n");

    // Cross-origin redirect (including http -> https) returns false to fall back
    // without sending POST credentials to the redirect target.
    let postSent = false;
    const crossOriginFetch: typeof globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "POST") {
        postSent = true;
        return new Response("should not happen", { status: 500 });
      }
      return new Response(null, {
        status: 301,
        headers: {
          location: "https://evil.example.test/owner/repo.git/info/refs?service=git-upload-pack",
        },
      });
    };
    const fsCross = createFsFromVolume(new Volume());
    const crossResult = await filteredShallowClone({
      git: git as unknown as FilteredCloneGitClient,
      fs: fsCross as unknown as Parameters<typeof filteredShallowClone>[0]["fs"],
      fetch: crossOriginFetch,
      url: "https://user:secret@git.example.test/owner/repo",
      dir: "/repo",
    });
    expect(crossResult).toBe(false);
    expect(postSent).toBe(false);
  });

  it("catches an incompressible file over maxBlobBytes via onOversize with its real size, checks non-first files in a batch without halving storms, and catches oversize delta targets", async () => {
    // Pseudo-random incompressible bytes (~4 KiB compressed)
    const incompressible = new Uint8Array(4096);
    let x = 0x12345678;
    for (let i = 0; i < incompressible.length; i++) {
      x = (x * 1664525 + 1013904223) >>> 0;
      incompressible[i] = x >>> 24;
    }
    const remoteIncomp = await filteringRemote({ "rand.bin": { content: incompressible } });
    const wsIncomp = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remoteIncomp.fetch }),
    });
    await wsIncomp.ready();
    const oversizedIncomp: Array<{ path: string; size: number }> = [];
    await wsIncomp.git.clone({
      url: REMOTE,
      depth: 1,
      maxBlobBytes: 1024,
      maxInflatedBlobBytes: 10_000,
      onOversize: async (path, size) => {
        oversizedIncomp.push({ path, size });
      },
    });
    expect(oversizedIncomp).toEqual([{ path: "/rand.bin", size: 4096 }]);

    // Multi-file batch with multiple compressible oversize files: handled locally without halving storm.
    const compressible = new Uint8Array(3000).fill(0x61);
    const remoteMulti = await filteringRemote({
      "a.txt": { content: "small\n" },
      "big1.txt": { content: new Uint8Array(3000).fill(0x62) },
      "big2.txt": { content: compressible },
    });
    const wsMulti = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remoteMulti.fetch }),
    });
    await wsMulti.ready();
    const multiOversized: string[] = [];
    await wsMulti.git.clone({
      url: REMOTE,
      depth: 1,
      maxBlobBytes: 1024,
      maxInflatedBlobBytes: 1000,
      onOversize: async (path) => {
        multiOversized.push(path);
      },
    });
    expect(multiOversized.toSorted()).toEqual(["/big1.txt", "/big2.txt"]);
    expect(await wsMulti.fs.readFile("/a.txt", "utf8")).toBe("small\n");
    // 1 commit/tree fetch + 1 batch fetch (identifies both oversize files locally) + 1 refetch of a.txt.
    expect(remoteMulti.fetches.length).toBe(3);

    // Without onOversize, non-first oversize file fails loudly.
    const wsFail = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remoteMulti.fetch }),
    });
    await wsFail.ready();
    await expect(
      wsFail.git.clone({
        url: REMOTE,
        depth: 1,
        maxBlobBytes: 1024,
        maxInflatedBlobBytes: 1000,
      }),
    ).rejects.toThrow("maximum cloneable file size");

    // With paths in default mode (discardBlobPacks=false), excluded oversize files
    // are never fetched — neither failing the clone nor calling onOversize.
    const wsPathsDefault = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remoteMulti.fetch }),
    });
    await wsPathsDefault.ready();
    const excludedOversized: string[] = [];
    await wsPathsDefault.git.clone({
      url: REMOTE,
      depth: 1,
      paths: ["a.txt"],
      maxBlobBytes: 1024,
      maxInflatedBlobBytes: 1000,
      onOversize: async (path) => {
        excludedOversized.push(path);
      },
    });
    expect(await wsPathsDefault.fs.readFile("/a.txt", "utf8")).toBe("small\n");
    expect(excludedOversized).toEqual([]);
    await expect(wsPathsDefault.fs.readFile("/big1.txt")).rejects.toThrow("no such file");

    // Without onOversize, paths in default mode still succeeds when only excluded files are oversize.
    const wsPathsNoHook = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remoteMulti.fetch }),
    });
    await wsPathsNoHook.ready();
    await wsPathsNoHook.git.clone({
      url: REMOTE,
      depth: 1,
      paths: ["a.txt"],
      maxBlobBytes: 1024,
      maxInflatedBlobBytes: 1000,
    });
    expect(await wsPathsNoHook.fs.readFile("/a.txt", "utf8")).toBe("small\n");

    // With paths + discardBlobPacks=true, excluded oversize files are never fetched.
    const wsPaths = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remoteMulti.fetch }),
    });
    await wsPaths.ready();
    await wsPaths.git.clone({
      url: REMOTE,
      depth: 1,
      paths: ["a.txt"],
      discardBlobPacks: true,
      maxBlobBytes: 1024,
      maxInflatedBlobBytes: 1000,
    });
    expect(await wsPaths.fs.readFile("/a.txt", "utf8")).toBe("small\n");

    // Direct indexPack check: a tiny delta whose rebuilt target exceeds maxObjectBytes is rejected.
    const baseData = Buffer.alloc(600, 0x41);
    const suffix = Buffer.from("delta!\n");
    const targetData = Buffer.concat([baseData, baseData, suffix]); // 1207 bytes > 1000
    const deltaInstructions = Buffer.concat([
      encodeVarint(baseData.byteLength),
      encodeVarint(targetData.byteLength),
      Buffer.from([0x80 | 0x10 | 0x20, 0x58, 0x02]),
      Buffer.from([0x80 | 0x10 | 0x20, 0x58, 0x02]),
      Buffer.from([suffix.byteLength]),
      suffix,
    ]);
    const e1 = Buffer.concat([encodePackObjHeader(3, baseData.byteLength), deflateSync(baseData)]);
    const e2 = Buffer.concat([
      encodePackObjHeader(6, deltaInstructions.byteLength),
      encodeOfsDistance(e1.byteLength),
      deflateSync(deltaInstructions),
    ]);
    const deltaPack = buildPack([e1, e2]);
    const mem = createFsFromVolume(new Volume());
    await git.init({ fs: mem, dir: "/d" });
    await mem.promises.mkdir("/d/.git/objects/pack", { recursive: true });
    await mem.promises.writeFile("/d/.git/objects/pack/p.pack", deltaPack);
    await expect(
      (git as unknown as FilteredCloneGitClient).indexPack({
        fs: mem,
        dir: "/d",
        filepath: ".git/objects/pack/p.pack",
        maxObjectBytes: 1000,
      }),
    ).rejects.toMatchObject({ code: "PackObjectTooLargeError", data: { size: 1207 } });
  });

  it("cleans up symlinks written before a failure in / without deleting pre-existing user files", async () => {
    const remote = await filteringRemote({
      "a-link": { content: "target.txt", mode: "120000" },
      "target.txt": { content: "ok\n" },
    });
    let failOnSecondBlob = true;
    const ws = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remote.fetch }),
    });
    await ws.ready();
    await ws.fs.writeFile("/keep-me.txt", "user data\n");

    await expect(
      ws.git.clone({
        url: REMOTE,
        depth: 1,
        onProgress: (e) => {
          if (failOnSecondBlob && e.loaded === 1) {
            failOnSecondBlob = false;
            throw new Error("simulated mid-clone failure");
          }
        },
      }),
    ).rejects.toThrow("simulated mid-clone failure");

    // Pre-existing user file survived cleanup; retry into / succeeds cleanly.
    expect(await ws.fs.readFile("/keep-me.txt", "utf8")).toBe("user data\n");
    await ws.git.clone({ url: REMOTE, depth: 1 });
    expect(await ws.fs.readlink("/a-link")).toBe("target.txt");
    expect(await ws.fs.readFile("/target.txt", "utf8")).toBe("ok\n");
  });

  it("rejects branch names containing quotes before writing .git/config", async () => {
    const remote = await filteringRemote(
      { "a.txt": { content: "a\n" } },
      { symrefBranch: 'main"]\n[core]' },
    );
    const ws = new Workspace({
      storage: new SQLiteTestStorage(),
      git: createGitClient({ fetch: remote.fetch }),
    });
    await ws.ready();
    await expect(ws.git.clone({ url: REMOTE, depth: 1 })).rejects.toThrow("unsafe ref name");
  });

  it("skips a delta whose combined base + target exceeds maxInflatedBytes without falsely marking it oversize", async () => {
    const baseData = Buffer.alloc(600, 0x41);
    const baseOid = blobSha(baseData);
    const suffix = Buffer.from("delta!\n");
    const targetData = Buffer.concat([baseData.subarray(0, 600), suffix]);
    const targetOid = blobSha(targetData);
    const deltaInstructions = Buffer.concat([
      encodeVarint(baseData.byteLength),
      encodeVarint(targetData.byteLength),
      Buffer.from([0x80 | 0x10 | 0x20, 0x58, 0x02]),
      Buffer.from([suffix.byteLength]),
      suffix,
    ]);
    const entry1 = Buffer.concat([
      encodePackObjHeader(3, baseData.byteLength),
      deflateSync(baseData),
    ]);
    const deltaOffset = 12 + entry1.byteLength;
    const entry2 = Buffer.concat([
      encodePackObjHeader(6, deltaInstructions.byteLength),
      encodeOfsDistance(deltaOffset - 12),
      deflateSync(deltaInstructions),
    ]);
    const pack = buildPack([entry1, entry2]);

    const wanted = new Set([baseOid, targetOid]);
    const received = new Map<string, Buffer>();
    const oversized: Array<{ oid: string; size: number }> = [];
    const applyDelta = (git as unknown as { applyDelta: ApplyDeltaFn }).applyDelta;

    await streamBlobs(
      chunkedStream(packResponse(pack), 128),
      wanted,
      async (oid, blob) => {
        received.set(oid, Buffer.from(blob));
      },
      {
        maxDeflatedBytes: 1024,
        maxInflatedBytes: 1000,
        baseCacheBytes: 1024,
        applyDelta,
        onOversize: async (oid, size) => {
          oversized.push({ oid, size });
        },
      },
    );

    expect(received.has(baseOid)).toBe(true);
    expect(received.has(targetOid)).toBe(false);
    // Not marked oversize — caller can refetch targetOid undeltified.
    expect(oversized).toEqual([]);
  });
});
