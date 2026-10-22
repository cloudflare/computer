// Clones through the workspace FsClient adapter against an in-process
// smart HTTP remote, so isomorphic-git's fetch path runs on the dofs
// provider rather than on memfs. The remote serves the deltified.pack
// fixture, whose tip commit holds a.txt and b.bin.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SQLiteTestStorage } from "@cloudflare/dofs/testing";
import git, { type FsClient, type HttpClient } from "isomorphic-git";
import { describe, expect, it } from "vitest";

import { Workspace } from "../workspace.js";
import { workspaceIsomorphicGitClient } from "./adapter.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const TIP = "91de1934bd91b8bb8b845826ba9df86cb1937b43";
const A_TXT = "ad2ee65797220e167f69128e183acd598f545498";

function pkt(data: string | Uint8Array): Buffer {
  const bytes = typeof data === "string" ? Buffer.from(data) : Buffer.from(data);
  return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, "0")), bytes]);
}

async function smartHttpRemote(): Promise<HttpClient> {
  const pack = await readFile(join(fixtures, "deltified.pack"));
  const advertisement = Buffer.concat([
    pkt("# service=git-upload-pack\n"),
    Buffer.from("0000"),
    pkt(`${TIP} HEAD\0side-band-64k symref=HEAD:refs/heads/main\n`),
    pkt(`${TIP} refs/heads/main\n`),
    Buffer.from("0000"),
  ]);
  const result = Buffer.concat([
    pkt("NAK\n"),
    pkt(Buffer.concat([Buffer.from([1]), pack])),
    Buffer.from("0000"),
  ]);
  return {
    async request({ url, method = "GET" }) {
      const post = method === "POST";
      return {
        url,
        method,
        statusCode: 200,
        statusMessage: "OK",
        headers: {
          "content-type": post
            ? "application/x-git-upload-pack-result"
            : "application/x-git-upload-pack-advertisement",
        },
        body: (async function* () {
          yield new Uint8Array(post ? result : advertisement);
        })(),
      };
    },
  };
}

describe("clone into a workspace", () => {
  it("writes the remote's tip tree through the dofs provider", async () => {
    const ws = new Workspace({ storage: new SQLiteTestStorage() });
    await ws.ready();
    const fs = (await workspaceIsomorphicGitClient(ws.provider())) as unknown as FsClient;

    await git.clone({
      fs,
      http: await smartHttpRemote(),
      dir: "/repo",
      url: "https://example.test/r.git",
    });

    const text = Buffer.from(await ws.fs.readFile("/repo/a.txt", "utf8"));
    const sha = createHash("sha1").update(`blob ${text.byteLength}\0`).update(text).digest("hex");
    expect(sha).toBe(A_TXT);
    expect(await git.resolveRef({ fs, dir: "/repo", ref: "HEAD" })).toBe(TIP);
  });
});
