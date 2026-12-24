// `interceptPack`: the fetch response isomorphic-git sees once the pack
// has been taken off it, and the responses it refuses.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { GitHttpClient } from "../http";
import { interceptPack } from "./fetch";
import { promiseFiles } from "./files";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: tmpdir(),
};

function pkt(payload: Uint8Array | string): Buffer {
  const bytes = typeof payload === "string" ? Buffer.from(payload) : Buffer.from(payload);
  return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, "0")), bytes]);
}

function sideband(band: number, data: Uint8Array): Buffer[] {
  const out: Buffer[] = [];
  for (let at = 0; at < data.length; at += 1000) {
    out.push(pkt(Buffer.concat([Buffer.from([band]), data.subarray(at, at + 1000)])));
  }
  return out;
}

/** An HTTP client that answers every request with `body`, in 333-byte chunks. */
function answering(body: Buffer): GitHttpClient {
  return {
    async request({ url, method }) {
      const chunks: Uint8Array[] = [];
      for (let at = 0; at < body.length; at += 333) chunks.push(body.subarray(at, at + 333));
      return {
        url,
        method,
        statusCode: 200,
        headers: {},
        body: (async function* () {
          yield* chunks;
        })(),
      };
    },
  };
}

async function readAll(body: unknown): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const part of body as AsyncIterable<Uint8Array>) parts.push(part);
  return Buffer.concat(parts);
}

const FETCH = { url: "https://example.test/repo.git/git-upload-pack", method: "POST" };

describe("interceptPack", () => {
  let root: string;
  let gitdir: string;
  let pack: Buffer;
  const files = promiseFiles(fs.promises);

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "computer-intercept-"));
    const source = join(root, "source");
    fs.mkdirSync(source);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: source, env: ENV });
    fs.writeFileSync(join(source, "a.txt"), "a\n");
    execFileSync("git", ["add", "-A"], { cwd: source, env: ENV });
    execFileSync("git", ["commit", "-q", "-m", "a"], { cwd: source, env: ENV });
    const revs = execFileSync("git", ["rev-list", "--objects", "--all"], { cwd: source, env: ENV });
    pack = execFileSync("git", ["pack-objects", "--stdout"], {
      cwd: source,
      env: ENV,
      input: revs,
    });
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function freshGitdir(): string {
    gitdir = join(root, `git-${Math.random().toString(16).slice(2)}`);
    fs.mkdirSync(join(gitdir, "objects/pack"), { recursive: true });
    return gitdir;
  }

  it("stores the pack and hands on the response with an empty pack", async () => {
    const response = Buffer.concat([
      pkt("NAK\n"),
      ...sideband(2, Buffer.from("Counting objects: 3, done.\nCompressing objects: 100% (2/2)\r")),
      ...sideband(1, pack),
      Buffer.from("0000"),
    ]);
    const messages: string[] = [];
    const phases: string[] = [];
    const intercepted = interceptPack(answering(response), {
      files,
      gitdir: freshGitdir(),
      onMessage: (message) => {
        messages.push(message);
      },
      onProgress: ({ phase }) => {
        phases.push(phase);
      },
    });

    const result = (await intercepted.http.request(FETCH)) as { body: unknown };

    const empty = Buffer.from("5041434b0000000200000000", "hex");
    const replayed = await readAll(result.body);
    expect(replayed.subarray(0, 8).toString()).toBe("0008NAK\n");
    expect(replayed.includes(empty)).toBe(true);
    expect(replayed.subarray(-4).toString()).toBe("0000");
    const packs = intercepted.stored()?.packs ?? [];
    expect(packs).toHaveLength(1);
    expect(fs.readFileSync(packs[0])).toEqual(pack);
    expect(messages).toEqual(["Counting objects: 3, done.\n", "Compressing objects: 100% (2/2)\r"]);
    expect(phases).toContain("Compressing objects");
    expect(phases).toContain("Indexing objects");
  });

  it("passes other requests through untouched", async () => {
    const body = Buffer.concat([pkt("# service=git-upload-pack\n"), Buffer.from("0000")]);
    const intercepted = interceptPack(answering(body), { files, gitdir: freshGitdir() });

    const result = (await intercepted.http.request({
      url: "https://example.test/repo.git/info/refs?service=git-upload-pack",
      method: "GET",
    })) as { body: unknown };

    expect(await readAll(result.body)).toEqual(body);
    expect(intercepted.stored()).toBeUndefined();
  });

  it("refuses a pack whose checksum doesn't match, and leaves nothing behind", async () => {
    const corrupt = Buffer.from(pack);
    corrupt[corrupt.length - 1] ^= 0xff;
    const response = Buffer.concat([pkt("NAK\n"), ...sideband(1, corrupt), Buffer.from("0000")]);
    const intercepted = interceptPack(answering(response), { files, gitdir: freshGitdir() });

    await expect(intercepted.http.request(FETCH)).rejects.toThrow(/checksum/);
    expect(fs.readdirSync(join(gitdir, "objects/pack"))).toEqual([]);
  });

  it("reports the server's error", async () => {
    const response = Buffer.concat([
      pkt("NAK\n"),
      ...sideband(1, pack.subarray(0, 100)),
      ...sideband(3, Buffer.from("upload-pack: out of memory\n")),
    ]);
    const intercepted = interceptPack(answering(response), { files, gitdir: freshGitdir() });

    await expect(intercepted.http.request(FETCH)).rejects.toThrow("upload-pack: out of memory");
    expect(fs.readdirSync(join(gitdir, "objects/pack"))).toEqual([]);
  });

  it("leaves the response to isomorphic-git where the pack can't be written in pieces", async () => {
    const response = Buffer.concat([pkt("NAK\n"), ...sideband(1, pack), Buffer.from("0000")]);
    const unsupported = {
      ...files,
      async create(): Promise<void> {
        throw Object.assign(new Error("not supported in a passthrough mount"), { code: "ENOTSUP" });
      },
    };
    const intercepted = interceptPack(answering(response), {
      files: unsupported,
      gitdir: freshGitdir(),
    });

    const result = (await intercepted.http.request(FETCH)) as { body: unknown };

    expect(await readAll(result.body)).toEqual(response);
    expect(intercepted.stored()).toBeUndefined();
  });

  it("streams a fetch through a proxy that carries the remote in its query", async () => {
    const response = Buffer.concat([pkt("NAK\n"), ...sideband(1, pack), Buffer.from("0000")]);
    const intercepted = interceptPack(answering(response), { files, gitdir: freshGitdir() });

    await intercepted.http.request({
      url: `https://proxy.test/?url=${encodeURIComponent(FETCH.url)}`,
      method: "POST",
    });

    expect(intercepted.stored()?.packs).toHaveLength(1);
  });

  it("asks for no thin pack when it leaves the fetch to isomorphic-git", async () => {
    const response = Buffer.concat([pkt("NAK\n"), ...sideband(1, pack), Buffer.from("0000")]);
    const oid = "1".repeat(40);
    const advertisement = Buffer.concat([
      pkt("# service=git-upload-pack\n"),
      Buffer.from("0000"),
      pkt(`${oid} HEAD\0side-band-64k thin-pack ofs-delta\n`),
      Buffer.from("0000"),
    ]);
    const want = Buffer.concat([
      pkt(`want ${oid} side-band-64k ofs-delta\n`),
      Buffer.from("0000"),
      pkt("done\n"),
    ]);
    const sent: Buffer[] = [];
    const server: GitHttpClient = {
      async request(request) {
        if (request.method === "POST") {
          sent.push(Buffer.from(await readAll(request.body)));
          return answering(response).request(request);
        }
        return answering(advertisement).request(request);
      },
    };
    const unsupported = {
      ...files,
      async create(): Promise<void> {
        throw Object.assign(new Error("not supported in a passthrough mount"), { code: "ENOTSUP" });
      },
    };
    const intercepted = interceptPack(server, { files: unsupported, gitdir: freshGitdir() });

    await intercepted.http.request({
      url: "https://example.test/repo.git/info/refs?service=git-upload-pack",
      method: "GET",
    });
    await intercepted.http.request({ ...FETCH, body: [want] });

    expect(sent).toEqual([want]);
  });
});
