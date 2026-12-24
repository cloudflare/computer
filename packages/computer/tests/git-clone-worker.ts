// Workerd harness for the git suite.
//
// CloneHost owns a real Workspace whose git client sends its requests
// through the Worker's fetch, which the test's outbound service answers
// (tests/utilities/large-git-server.ts). Its methods clone and pull,
// then read back what they left, without holding a large file in
// memory.

import { DurableObject } from "cloudflare:workers";
import { createHash } from "node:crypto";

import { createGitClient } from "../src/git/index";
import { Workspace } from "../src/workspace";

export interface Env {
  HOST: DurableObjectNamespace<CloneHost>;
}

export interface FileSummary {
  size: number;
  sha1: string;
}

const READ_STEP = 512 * 1024;

export class CloneHost extends DurableObject<Env> {
  readonly #ws: Workspace;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#ws = new Workspace({
      storage: ctx.storage,
      git: createGitClient({ fetch: (input, init) => fetch(input, init) }),
    });
  }

  async clone(url: string): Promise<void> {
    await this.#ws.git.clone({ url });
  }

  async pull(): Promise<void> {
    await this.#ws.git.pull({ author: { name: "Test", email: "test@example.com" } });
  }

  /** The packs in the repository, with their sizes. */
  async packs(): Promise<{ name: string; size: number }[]> {
    const provider = this.#ws.provider();
    const dir = "/.git/objects/pack";
    return (provider.readdirSync(dir) as string[])
      .filter((name) => name.endsWith(".pack"))
      .map((name) => ({ name, size: provider.statSync(`${dir}/${name}`).size }));
  }

  // A file's size and the SHA-1 of its bytes, read a piece at a time.
  async summarize(path: string): Promise<FileSummary> {
    const provider = this.#ws.provider();
    const size = provider.statSync(path).size;
    const hash = createHash("sha1");
    for (let offset = 0; offset < size; offset += READ_STEP) {
      hash.update(provider.readRangeSync(path, offset, Math.min(READ_STEP, size - offset)));
    }
    return { size, sha1: hash.digest("hex") };
  }

  async read(path: string): Promise<string> {
    return this.#ws.fs.readFile(path, "utf8");
  }

  async list(path: string): Promise<string[]> {
    return (this.#ws.provider().readdirSync(path) as string[]).sort();
  }

  async revParse(ref: string): Promise<string> {
    return this.#ws.git.revParse({ ref });
  }

  async status(): Promise<{ path: string; status: string }[]> {
    return (await this.#ws.git.status()).map(({ path, status }) => ({ path, status }));
  }
}

export default {
  async fetch(): Promise<Response> {
    return new Response("computer-git-clone test worker", { status: 404 });
  },
};
