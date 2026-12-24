// Cloning and pulling repositories with large files into a Workspace in
// a Durable Object, whose memory limit is 128 MiB.
//
// The repositories come from tests/utilities/large-git-server.ts, which
// runs in Node as the Worker's outbound service. Local workerd enforces
// no memory limit, so a clone that holds the pack or a file in memory
// would pass here and fail deployed. The tests measure instead: each
// resets the workerd process's peak resident memory before the work and
// reads it after, and bounds the difference by the 128 MiB a deployed
// Durable Object gets in all.
//
// A process's memory grows the first time it does anything big,
// whatever the size, as V8's heap and the allocator warm up. So first a
// 16 MiB clone warms the same paths, and only what comes after it is
// measured.
//
// Each measurement is also logged as a line starting `git-bench`, with
// its CPU and wall time, for script/git-clone-bench.sh.

import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import type { CloneHost, Env } from "./git-clone-worker";

declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {}
}

const MiB = 1024 * 1024;

// How much an operation may grow the workerd process: no more than a
// deployed Durable Object gets in all.
const MEMORY_BUDGET = 128 * MiB;

interface Expected {
  commit: string;
  readme: string;
  files: Record<string, { size: number; sha1: string }>;
}

function host(name: string): DurableObjectStub<CloneHost> {
  return env.HOST.get(env.HOST.idFromName(`${name}-${crypto.randomUUID()}`));
}

interface Probe {
  supported: boolean;
  rssBytes?: number[];
  peakBytes?: number[];
  cpuMs?: number[];
  now?: number;
}

async function probe(action: "reset" | "peak"): Promise<Probe> {
  return (await fetch(`http://memory.test/${action}`)).json();
}

async function expected(name: string): Promise<Expected> {
  return (await fetch(`http://git.test/${name}/expected`)).json();
}

/**
 * Run `work`, then check it grew workerd's peak resident memory by less
 * than the budget. A failure is held back until the memory is measured:
 * work that runs out of memory deployed may fail differently, or not at
 * all, where nothing enforces the limit.
 */
async function withinBudget(label: string, work: () => Promise<unknown>): Promise<void> {
  const before = await probe("reset");
  const started = Date.now();
  const failure = await work().then(
    () => undefined,
    (error: unknown) => error,
  );
  const wall = Date.now() - started;
  const after = await probe("peak");
  let grown = 0;
  if (!before.supported || !after.supported) {
    console.warn(`Not bounding ${label}'s memory: workerd's memory can only be read on Linux.`);
  } else {
    grown = Math.max(
      ...(after.peakBytes ?? []).map((peak, index) => peak - (before.rssBytes ?? [])[index]),
    );
    const cpuMs = Math.max(
      ...(after.cpuMs ?? []).map((ms, index) => ms - (before.cpuMs ?? [])[index]),
    );
    const grownMiB = Number((grown / MiB).toFixed(1));
    console.log(`${label} grew workerd's peak resident memory by ${grownMiB} MiB`);
    const ok = failure === undefined;
    console.log(`git-bench ${JSON.stringify({ label, grownMiB, cpuMs, wallMs: wall, ok })}`);
  }
  expect(grown).toBeLessThan(MEMORY_BUDGET);
  if (failure !== undefined) throw failure instanceof Error ? failure : new Error(String(failure));
}

/** Log how much the repository's packs take, for script/git-clone-bench.sh. */
async function logStored(label: string, ws: DurableObjectStub<CloneHost>): Promise<void> {
  const bytes = (await ws.packs()).reduce((sum, pack) => sum + pack.size, 0);
  console.log(
    `git-bench-stored ${JSON.stringify({ label, storedMiB: Number((bytes / MiB).toFixed(1)) })}`,
  );
}

async function checkTree(ws: DurableObjectStub<CloneHost>, want: Expected, dirs: string[]) {
  expect(await ws.list("/")).toEqual([".git", "README.md", ...dirs].sort());
  expect(await ws.read("/README.md")).toBe(want.readme);
  for (const [path, file] of Object.entries(want.files)) {
    expect(await ws.summarize(`/${path}`)).toEqual(file);
  }
  expect(await ws.revParse("HEAD")).toBe(want.commit);
  expect(await ws.status()).toEqual([]);
}

describe("git in a Durable Object, with large files", () => {
  beforeAll(async () => {
    await fetch("http://git.test/large/reset", { method: "POST" });
    await host("warm-up").clone("http://git.test/small.git");
  });

  it("clones a 256 MiB file within a Durable Object's memory", async () => {
    const want = await expected("large");
    const ws = host("large");
    // Wake the Durable Object first, so its start-up isn't counted.
    expect(await ws.list("/")).toEqual([]);

    await withinBudget("clone 256 MiB file", () => ws.clone("http://git.test/large.git"));
    await logStored("clone 256 MiB file", ws);

    await checkTree(ws, want, ["large.bin"]);
  });

  it("pulls a change to the 256 MiB file as a delta of the old one", async () => {
    const ws = host("pull");
    await ws.clone("http://git.test/large.git");
    const before = await ws.revParse("HEAD");
    await fetch("http://git.test/large/advance", { method: "POST" });
    try {
      const want = await expected("large");
      expect(want.commit).not.toBe(before);

      await withinBudget("pull change to 256 MiB file", () => ws.pull());
      await logStored("pull change to 256 MiB file", ws);

      await checkTree(ws, want, ["large.bin"]);
    } finally {
      await fetch("http://git.test/large/reset", { method: "POST" });
    }
  });

  // Only for benchmarks: set GIT_BENCH_REPO to a repository to clone.
  it("clones a real repository's history", async (context) => {
    const response = await fetch("http://git.test/real/expected");
    if (response.status === 404) {
      await response.body?.cancel();
      context.skip();
    }
    const want: { commit: string } = await response.json();
    const ws = host("real");
    expect(await ws.list("/")).toEqual([]);

    await withinBudget("clone real repository", () => ws.clone("http://git.test/real.git"));

    expect(await ws.revParse("HEAD")).toBe(want.commit);
    expect(await ws.status()).toEqual([]);
  });

  it("clones 120 MiB of smaller files into packs of a bounded size", async () => {
    const want = await expected("many");
    const ws = host("many");
    expect(await ws.list("/")).toEqual([]);

    await withinBudget("clone 120 MiB of small files", () => ws.clone("http://git.test/many.git"));
    await logStored("clone 120 MiB of small files", ws);

    await checkTree(ws, want, ["data"]);
    const packs = await ws.packs();
    // About 8 MiB each, so isomorphic-git never holds much to read a file.
    expect(packs.length).toBeGreaterThan(12);
    for (const pack of packs) expect(pack.size).toBeLessThan(9 * MiB);
  });
});
