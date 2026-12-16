import { compileFunction } from "node:vm";
import { describe, expect, it } from "vitest";
import { buildModuleGraph } from "../backends/codemode/module-graph";
import type { WorkspaceRuntimeCapability } from "../runtime/capability";

import { codemodeModuleDefinition } from "../runtime/codemode-module";
import type { WorkspaceModuleCallContext, WorkspaceRuntimeValue } from "../runtime/types";
import type { SyncFs } from "./fs";
import { createExecModule } from "./module";

describe("codemode:exec", () => {
  it("gives up on a start still waiting for its container when its call is aborted", async () => {
    const definition = codemodeModuleDefinition(
      createExecModule({
        // A container that never comes up, such as one stuck starting.
        target: () => new Promise(() => undefined),
        fs: () => ({}) as SyncFs,
      }),
    );
    if (definition === undefined) throw new Error("not a codemode module");
    const controller = new AbortController();
    const context = {
      signal: controller.signal,
      deadline: Date.now() + 60_000,
      access: "read-write",
      callId: "run:1",
      resolvePath: async (path: string) => path,
      interrupt: async () => Promise.reject(new Error("no")),
    } as unknown as WorkspaceModuleCallContext;
    const exec = definition.functions.exec as (
      args: WorkspaceRuntimeValue[],
      context: WorkspaceModuleCallContext,
    ) => Promise<unknown>;

    const starting = exec([["true"], null], context);
    setTimeout(() => controller.abort(new Error("cancelled")), 50);
    await expect(starting).rejects.toMatchObject({ name: "AbortError" });
  });
});

// Run the isolate's export against byte streams like the bridge's, without a container.
async function client(
  start: (namespace: string, name: string, args: unknown[]) => Promise<unknown>,
) {
  const module = createExecModule({ target: () => Promise.reject(), fs: () => ({}) as SyncFs });
  const definition = codemodeModuleDefinition(module);
  if (!definition) throw new Error("not a codemode module");
  const graph = await buildModuleGraph({
    source: "export default async () => null;",
    cwd: "/workspace",
    capability: {
      resolveConfined: async (path: string) => path,
    } as unknown as WorkspaceRuntimeCapability,
    configuredModules: {},
    hostModules: new Map([["codemode:custom", module.exports]]),
    codemodeModules: new Map([["codemode:custom", { definition, connection: new Map() }]]),
    nodeModules: false,
    maxSourceBytes: 1024 * 1024,
    maxCapabilityBytes: 1024,
  });
  const source = (graph.modules["__modules__/codemode:custom"] as { js: string }).js;
  const body = source
    .replace(/import .*;/, "")
    .replace(/export \{ (\w+) as exec \};/, "return $1;");
  return compileFunction(body, ["call"])(start);
}

function pipe(...chunks: number[][]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });
}

describe("codemode:exec in the isolate", () => {
  it("forwards output to the same process without opening its pipes", async () => {
    let starts = 0;
    let reads = 0;
    const exec = await client(async () => {
      starts++;
      return {
        get stdout() {
          throw new Error("opened stdout");
        },
        async output() {
          if (reads++) throw new Error("already read");
          return {
            stdout: new TextEncoder().encode("héllo").buffer,
            stderr: new Uint8Array([33]).buffer,
            exitCode: 2,
          };
        },
      };
    });
    const pending = exec(["test"]);
    expect(await pending.output()).toEqual({ stdout: "héllo", stderr: "!", exitCode: 2 });
    await expect((await pending).output()).rejects.toThrow("already read");
    expect(starts).toBe(1);
  });

  it("decodes split characters independently and flushes incomplete UTF-8 at EOF", async () => {
    const exec = await client(async () => ({
      stdout: pipe([0xe2], [0x82], [0xac], [0xc3]),
      stderr: pipe([0xc3], [0xa9]),
    }));
    const proc = await exec(["test"], { encoding: "utf8" });
    expect(proc.stdout).toBe(proc.stdout);
    expect(await Promise.all([Array.fromAsync(proc.stdout), Array.fromAsync(proc.stderr)])).toEqual(
      [["€", "�"], ["é"]],
    );
  });

  it("does not pull just because code accessed stdout, and forwards cancellation", async () => {
    let cancelled: unknown;
    let reads = 0;
    const exec = await client(async () => ({
      stdout: new ReadableStream(
        {
          pull() {
            reads++;
          },
          cancel(reason) {
            cancelled = reason;
          },
        },
        { highWaterMark: 0 },
      ),
      stderr: null,
    }));
    const proc = await exec(["test"]);
    const stdout = proc.stdout;
    await Promise.resolve();
    expect(reads).toBe(0);
    expect(proc.stderr).toBeNull();
    await stdout.cancel("done");
    expect(cancelled).toBe("done");
  });

  it("encodes text piped into another command before crossing the byte-only boundary", async () => {
    const exec = await client(async (_namespace, _name, [, options]) => {
      if (!options) return { stdout: pipe([0x68, 0xc3], [0xa9]) };
      const { stdin } = options as { stdin: ReadableStream<Uint8Array> };
      return { output: async () => Array.fromAsync(stdin) };
    });
    const source = await exec(["printf", "hé"]);
    const pending = exec(["cat"], { stdin: source.stdout, encoding: null });
    expect(source.stdout.locked).toBe(false);
    expect(await pending.output()).toEqual([new Uint8Array([0x68]), new Uint8Array([0xc3, 0xa9])]);
    const bytes = await exec(["cat"], { stdin: pipe([0, 255]), encoding: null }).output();
    expect(bytes).toEqual([new Uint8Array([0, 255])]);
  });

  it("joins split surrogate pairs in stdin and flushes a lone high surrogate before bytes or EOF", async () => {
    const exec = await client(async (_namespace, _name, [, options]) => {
      const { stdin } = options as { stdin: ReadableStream<Uint8Array> };
      return { output: async () => new Response(stdin).arrayBuffer() };
    });
    const stdin = new ReadableStream({
      start(controller) {
        for (const chunk of ["a\ud83d", "", "\ude00", "\ud83d", new Uint8Array([255]), "\ud83d"]) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const bytes = await exec(["cat"], { stdin, encoding: null }).output();
    const replacement = [0xef, 0xbf, 0xbd];
    expect([...new Uint8Array(bytes)]).toEqual([
      97,
      0xf0,
      0x9f,
      0x98,
      0x80,
      ...replacement,
      255,
      ...replacement,
    ]);
  });

  it("keeps bytes with encoding: null and propagates start failures", async () => {
    const raw = {
      stdout: pipe([255]),
      stderr: null,
      output: async () => ({ stdout: new ArrayBuffer(0) }),
    };
    const exec = await client(async () => raw);
    expect(await exec(["test"], { encoding: null })).toBe(raw);
    expect((await exec(["test"], { encoding: null }).output()).stdout).toBeInstanceOf(ArrayBuffer);
    const fail = await client(async () => {
      throw new Error("not started");
    });
    await expect(fail(["test"]).output()).rejects.toThrow("not started");
  });
});
