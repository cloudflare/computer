// Real Git for the streaming pack tests in Node: run it, make
// incompressible content, and serve a repository over smart HTTP with
// `git upload-pack`, as an isomorphic-git HTTP client.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GitHttpClient } from "../../src/git/http";

export const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: tmpdir(),
};

/** Run Git in `cwd` and return what it prints. */
export function run(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", maxBuffer: 1 << 26 });
}

/** Deterministic bytes that don't compress. */
export function noise(seed: string, size: number): Buffer {
  const out = Buffer.alloc(size);
  let block = createHash("sha256").update(seed).digest();
  for (let at = 0; at < size; at += block.length) {
    block.copy(out, at);
    block = createHash("sha256").update(block).digest();
  }
  return out;
}

export interface UploadPackClient extends GitHttpClient {
  /** How many packs it has sent. */
  packs: number;
  /** The upload-pack requests it got, as text. */
  requests: string[];
}

/** Serve `dir` over smart HTTP with `git upload-pack`, in uneven chunks. */
export function uploadPack(dir: string): UploadPackClient {
  const client: UploadPackClient = {
    packs: 0,
    requests: [],
    async request({ url, method = "GET", body }) {
      let output: Buffer;
      if (method === "GET") {
        const refs = execFileSync(
          "git",
          ["upload-pack", "--stateless-rpc", "--advertise-refs", dir],
          { env: GIT_ENV },
        );
        const banner = "# service=git-upload-pack\n";
        output = Buffer.concat([
          Buffer.from(`${(banner.length + 4).toString(16).padStart(4, "0")}${banner}0000`),
          refs,
        ]);
      } else {
        const parts: Uint8Array[] = [];
        if (body) for await (const part of body as AsyncIterable<Uint8Array>) parts.push(part);
        const input = Buffer.concat(parts);
        client.requests.push(input.toString("utf8"));
        output = execFileSync("git", ["upload-pack", "--stateless-rpc", dir], {
          env: GIT_ENV,
          input,
          maxBuffer: 1 << 28,
        });
        client.packs++;
      }
      // Odd chunk sizes, so pkt-lines straddle chunks.
      const chunks: Uint8Array[] = [];
      for (
        let at = 0, step = 1;
        at < output.length;
        at += step, step = (step * 7 + 3) % 9001 || 1
      ) {
        chunks.push(output.subarray(at, at + step));
      }
      return {
        url,
        method,
        statusCode: 200,
        statusMessage: "OK",
        headers: {},
        body: (async function* () {
          yield* chunks;
        })(),
      };
    },
  };
  return client;
}

/** The files under `dir`, but not `.git`, sorted. */
export async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (path === ".git") continue;
    if (entry.isDirectory()) out.push(...(await listFiles(dir, path)));
    else out.push(path);
  }
  return out.sort();
}
