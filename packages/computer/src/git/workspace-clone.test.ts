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
  const bytes = Buffer.from(data);
  return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, "0")), bytes]);
}

// `nak: false` leaves out the NAK line, and `packetSize` splits the
// pack across many side-band packets.
async function smartHttpRemote({ nak = true, packetSize = Infinity } = {}): Promise<HttpClient> {
  const pack = await readFile(join(fixtures, "deltified.pack"));
  const packets: Buffer[] = [];
  for (let at = 0; at < pack.length; at += packetSize) {
    packets.push(pkt(Buffer.concat([Buffer.from([1]), pack.subarray(at, at + packetSize)])));
  }
  const advertisement = Buffer.concat([
    pkt("# service=git-upload-pack\n"),
    Buffer.from("0000"),
    pkt(`${TIP} HEAD\0side-band-64k symref=HEAD:refs/heads/main\n`),
    pkt(`${TIP} refs/heads/main\n`),
    Buffer.from("0000"),
  ]);
  const result = Buffer.concat([...(nak ? [pkt("NAK\n")] : []), ...packets, Buffer.from("0000")]);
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

type Promises = Record<string, (...args: never[]) => Promise<unknown>>;

async function workspaceFs(): Promise<{ ws: Workspace; fs: FsClient; promises: Promises }> {
  const ws = new Workspace({ storage: new SQLiteTestStorage() });
  await ws.ready();
  const client = (await workspaceIsomorphicGitClient(ws.provider())) as unknown as {
    promises: Promises;
  };
  return { ws, fs: client as unknown as FsClient, promises: client.promises };
}

describe("clone into a workspace", () => {
  it("writes the remote's tip tree through the dofs provider", async () => {
    const { ws, fs } = await workspaceFs();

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

  it("writes the working tree one file at a time", async () => {
    const { promises } = await workspaceFs();
    let writing = 0;
    let mostAtOnce = 0;
    const writeFile = promises.writeFile;
    const fs = {
      promises: {
        ...promises,
        async writeFile(...args: never[]) {
          mostAtOnce = Math.max(mostAtOnce, ++writing);
          try {
            return await writeFile(...args);
          } finally {
            writing--;
          }
        },
      },
    } as unknown as FsClient;

    await git.clone({
      fs,
      http: await smartHttpRemote(),
      dir: "/repo",
      url: "https://example.test/r.git",
    });

    expect(mostAtOnce).toBe(1);
  });

  it("clones a reply whose pack spans many packets and has no NAK", async () => {
    const { fs } = await workspaceFs();

    await git.clone({
      fs,
      http: await smartHttpRemote({ nak: false, packetSize: 64 }),
      dir: "/repo",
      url: "https://example.test/r.git",
    });

    expect(await git.resolveRef({ fs, dir: "/repo", ref: "HEAD" })).toBe(TIP);
  });

  it("keeps cloning after another repository's pack index fails to load", async () => {
    const { fs, promises } = await workspaceFs();
    const cache = {};
    const http = await smartHttpRemote();
    await git.clone({ fs, http, dir: "/bad", url: "https://example.test/r.git", cache });
    const packDir = "/bad/.git/objects/pack";
    const idx = ((await promises.readdir(packDir as never)) as string[]).find((name) =>
      name.endsWith(".idx"),
    );
    await promises.writeFile(`${packDir}/${idx}` as never, new Uint8Array(0) as never);
    await expect(git.readBlob({ fs, dir: "/bad", oid: A_TXT, cache })).rejects.toThrow(
      "Cannot read",
    );

    await git.clone({ fs, http, dir: "/good", url: "https://example.test/r.git", cache });

    expect(await git.resolveRef({ fs, dir: "/good", ref: "HEAD" })).toBe(TIP);
  });

  it.each([false, true])(
    "reports checkout progress in order up to the total (nonBlocking: %s)",
    async (nonBlocking) => {
      const { fs, promises } = await workspaceFs();
      const author = { name: "a", email: "a@example.test" };
      await git.init({ fs, dir: "/repo", defaultBranch: "main" });
      for (const name of ["root", "gone"]) {
        await promises.writeFile(`/repo/${name}.txt` as never, name as never);
        await git.add({ fs, dir: "/repo", filepath: `${name}.txt` });
      }
      await git.commit({ fs, dir: "/repo", message: "root", author });
      await git.branch({ fs, dir: "/repo", ref: "more", checkout: true });
      await git.remove({ fs, dir: "/repo", filepath: "gone.txt" });
      await promises.mkdir("/repo/d" as never);
      for (const name of ["x", "y", "z"]) {
        await promises.writeFile(`/repo/d/${name}.txt` as never, name as never);
        await git.add({ fs, dir: "/repo", filepath: `d/${name}.txt` });
      }
      await git.commit({ fs, dir: "/repo", message: "more", author });
      await git.checkout({ fs, dir: "/repo", ref: "main" });
      const events: { loaded: number; total?: number }[] = [];

      await git.checkout({
        fs,
        dir: "/repo",
        ref: "more",
        nonBlocking,
        onProgress: (event) => {
          if (event.phase === "Updating workdir") events.push(event);
        },
      });

      const loaded = events.map((event) => event.loaded);
      expect(loaded).toEqual(loaded.map((_, i) => i + 1));
      expect(events.at(-1)?.loaded).toBe(events.at(-1)?.total);
    },
  );

  it("leaves other repositories' cached index in place after a checkout", async () => {
    const { fs } = await workspaceFs();
    const cache: Record<symbol, { map: Map<string, unknown> }> = {};
    const http = await smartHttpRemote();
    for (const dir of ["/a", "/b"]) {
      await git.clone({ fs, http, dir, url: "https://example.test/r.git", cache });
    }
    await git.listFiles({ fs, dir: "/b", cache });

    await git.checkout({ fs, dir: "/a", ref: "main", force: true, cache });

    const indexCache = Object.getOwnPropertySymbols(cache).find(
      (key) => key.description === "IndexCache",
    );
    expect(indexCache && cache[indexCache].map.has("/b/.git/index")).toBe(true);
  });
});
