import { Database, initializeSchema, WorkspaceFilesystem } from "@cloudflare/dofs";
import { SQLiteTestStorage } from "@cloudflare/dofs/testing";
import { describe, expect, it, vi } from "vitest";

import { createGitModule } from "../../modules/git";
import { codemodeError } from "../../runtime/codemode-error";
import {
  type CodemodeModule,
  createCodemodeModule,
  field,
  type WorkspaceModuleScopeEnd,
} from "../../runtime/codemode-module";
import type {
  WorkspaceModule,
  WorkspaceModuleExecution,
  WorkspaceRuntimeExecExit,
  WorkspaceRuntimeLoader,
} from "../../runtime/types";
import { defineExec, type ExecWorkspaceLike } from "../../tools/common/exec";
import { createPiTools } from "../../tools/pi-ai";
import { Workspace } from "../../workspace";
import { runtimeCode, CodemodeBackend, type CodemodeBackendOptions } from "./codemode";
import {
  ExecutionJournal,
  fingerprint,
  loadResume,
  REPLAY_VERSION,
  type ResumeStart,
  saveResume,
} from "./journal";

function throwingLoader(message: string) {
  return {
    load() {
      throw new Error(message);
    },
  };
}

// Drive a successful result the way the real runner does: validate
// through the bridge, frame result + exit, hand the readable to
// attachOutput, and stay "in flight" until the host finishes draining.
async function evaluateResult(
  host: {
    assertResult(value: unknown): Promise<void>;
    attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
  },
  value: unknown,
  stdout?: string,
): Promise<void> {
  const frames: string[] = [];
  if (stdout !== undefined) {
    const bytes = new TextEncoder().encode(stdout);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    frames.push(JSON.stringify({ name: "stdout", b64: btoa(binary) }));
  }
  try {
    await host.assertResult(value);
    frames.push(JSON.stringify({ name: "exit", code: 0, result: value }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    frames.push(JSON.stringify({ name: "stderr", b64: btoa(`${message}\n`) }));
    frames.push(JSON.stringify({ name: "exit", code: 1 }));
  }
  const encoder = new TextEncoder();
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(`${frame}\n`));
      controller.close();
    },
  });
  await host.attachOutput(readable);
}

describe("CodemodeBackend", () => {
  it("blocks ambient egress by default", async () => {
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>(() => ({
      getEntrypoint() {
        return {
          evaluate: (
            _input: unknown,
            host: {
              assertResult(value: unknown): Promise<void>;
              attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
            },
          ) => evaluateResult(host, null),
        };
      },
    }));
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [new CodemodeBackend({ loader: { load } })],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });

    await (await workspace.runtime.exec("export default null")).result();

    expect(load.mock.calls[0]?.[0]).toMatchObject({ globalOutbound: null });
  });

  it("omits globalOutbound for direct egress", async () => {
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>(() => ({
      getEntrypoint() {
        return {
          evaluate: (
            _input: unknown,
            host: {
              assertResult(value: unknown): Promise<void>;
              attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
            },
          ) => evaluateResult(host, null),
        };
      },
    }));
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [
        new CodemodeBackend({
          loader: { load },
          egress: { mode: "direct" },
        }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });

    await (await workspace.runtime.exec("export default null")).result();

    expect(load.mock.calls[0]?.[0]).not.toHaveProperty("globalOutbound");
  });

  it("routes ambient egress through an HTTP gateway", async () => {
    const gateway = { fetch: vi.fn<Fetcher["fetch"]>() } as unknown as Fetcher;
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>(() => ({
      getEntrypoint() {
        return {
          evaluate: (
            _input: unknown,
            host: {
              assertResult(value: unknown): Promise<void>;
              attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
            },
          ) => evaluateResult(host, null),
        };
      },
    }));
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [
        new CodemodeBackend({
          loader: { load },
          egress: { mode: "http-gateway", gateway },
        }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });

    await (await workspace.runtime.exec("export default null")).result();

    expect(load.mock.calls[0]?.[0]).toMatchObject({ globalOutbound: gateway });
  });

  it("picks the gateway for each run from its execution", async () => {
    const gateways = new Map<string, Fetcher>();
    const choose = vi.fn<(execution: WorkspaceModuleExecution) => Fetcher>((execution) => {
      const gateway = { fetch: vi.fn<Fetcher["fetch"]>() } as unknown as Fetcher;
      gateways.set(execution.metadata.tenant ?? "", gateway);
      return gateway;
    });
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>(() => ({
      getEntrypoint() {
        return {
          evaluate: (
            _input: unknown,
            host: {
              assertResult(value: unknown): Promise<void>;
              attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
            },
          ) => evaluateResult(host, null),
        };
      },
    }));
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [new CodemodeBackend({ loader: { load }, globalOutbound: choose })],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });

    for (const tenant of ["a", "b"]) {
      await (
        await workspace.runtime.exec("export default null", { id: tenant, metadata: { tenant } })
      ).result();
    }

    expect(choose.mock.calls).toEqual([
      [{ id: "a", metadata: { tenant: "a" } }],
      [{ id: "b", metadata: { tenant: "b" } }],
    ]);
    expect(load.mock.calls[0]?.[0]).toMatchObject({ globalOutbound: gateways.get("a") });
    expect(load.mock.calls[1]?.[0]).toMatchObject({ globalOutbound: gateways.get("b") });
  });

  it("sends a replayable run's fetch through the gateway picked for it", async () => {
    const seen: Array<{ tenant: string | undefined; url: string }> = [];
    const choose = (execution: WorkspaceModuleExecution) =>
      ({
        fetch: async (request: Request) => {
          seen.push({ tenant: execution.metadata.tenant, url: request.url });
          return new Response("ok");
        },
      }) as unknown as Fetcher;
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [
        new CodemodeBackend({
          onInterrupt: "replay",
          egress: { mode: "http-gateway", gateway: choose },
          loader: {
            load: () => ({
              getEntrypoint: () => ({
                async evaluate(
                  _input: unknown,
                  host: {
                    call(name: string, args: unknown[]): Promise<unknown>;
                    assertResult(value: unknown): Promise<void>;
                    attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
                  },
                ) {
                  const response = await host.call("net.fetch", [
                    { url: "https://example.test/a", method: "GET", headers: [] },
                  ]);
                  await evaluateResult(
                    host,
                    (response as { result: { status: number } }).result.status,
                  );
                },
              }),
            }),
          },
        }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });

    const result = await (
      await workspace.runtime.exec("export default null", { metadata: { tenant: "a" } })
    ).result();

    expect(result).toMatchObject({ status: "completed", value: 200 });
    expect(seen).toEqual([{ tenant: "a", url: "https://example.test/a" }]);
    await workspace.close();
  });

  it("fails a run whose gateway function throws", async () => {
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [
        new CodemodeBackend({
          loader: throwingLoader("unused"),
          globalOutbound: () => {
            throw new Error("no tenant for this run");
          },
        }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });

    const result = await (
      await workspace.runtime.exec("export default null", { encoding: "utf8" })
    ).result();

    expect(result).toMatchObject({
      status: "failed",
      stderr: expect.stringContaining("no tenant for this run"),
    });
  });

  it("uses a callable Fetcher as the gateway itself", async () => {
    const gateway = Object.assign(vi.fn<() => Fetcher>(), { fetch: vi.fn<Fetcher["fetch"]>() });
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>(() => ({
      getEntrypoint() {
        return {
          evaluate: (
            _input: unknown,
            host: {
              assertResult(value: unknown): Promise<void>;
              attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
            },
          ) => evaluateResult(host, null),
        };
      },
    }));
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [
        new CodemodeBackend({ loader: { load }, globalOutbound: gateway as unknown as Fetcher }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });

    await (await workspace.runtime.exec("export default null")).result();

    expect(gateway).not.toHaveBeenCalled();
    expect(load.mock.calls[0]?.[0]).toMatchObject({ globalOutbound: gateway });
  });

  it("rejects globalOutbound together with egress", () => {
    expect(
      () =>
        new CodemodeBackend({
          loader: throwingLoader("unused"),
          globalOutbound: null,
          egress: { mode: "none" },
        }),
    ).toThrow(/globalOutbound.*egress/);
  });

  it("validates timeout configuration", () => {
    expect(
      () =>
        new CodemodeBackend({
          loader: throwingLoader("unused"),
          maxTimeoutMs: Number.NaN,
        }),
    ).toThrow(/positive finite/);
    expect(
      () =>
        new CodemodeBackend({
          loader: throwingLoader("unused"),
          defaultTimeoutMs: -1,
        }),
    ).toThrow(/positive finite/);
  });

  it("validates maxFetchBufferBytes", () => {
    expect(
      () => new CodemodeBackend({ loader: throwingLoader("unused"), maxFetchBufferBytes: 0 }),
    ).toThrow("CodemodeBackend maxFetchBufferBytes must be a positive finite number.");
  });

  it("includes the configured capability byte limit in generated errors", async () => {
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>(() => ({
      getEntrypoint() {
        return {
          evaluate: (
            _input: unknown,
            host: {
              assertResult(value: unknown): Promise<void>;
              attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
            },
          ) => evaluateResult(host, null),
        };
      },
    }));
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [
        new CodemodeBackend({
          loader: { load },
          maxCapabilityBytes: 256,
        }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });

    await (await workspace.runtime.exec("export default null")).result();

    const capabilities = load.mock.calls[0]?.[0].modules["workspace-capabilities.js"];
    expect(capabilities).toEqual(expect.any(String));
    expect(capabilities).toContain("exceeds 256 bytes");
    expect(capabilities).not.toContain("maxCapabilityBytes");
  });

  it("disposes Loader resources when evaluate throws synchronously", async () => {
    let entrypointDisposals = 0;
    let workerDisposals = 0;
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [
        new CodemodeBackend({
          loader: {
            load() {
              return {
                getEntrypoint() {
                  return {
                    evaluate() {
                      throw new Error("evaluate failed");
                    },
                    [Symbol.dispose]() {
                      entrypointDisposals += 1;
                    },
                  };
                },
                [Symbol.dispose]() {
                  workerDisposals += 1;
                },
              };
            },
          },
        }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    const execution = await workspace.runtime.exec("export default 1", { encoding: "utf8" });
    await expect(execution.result()).resolves.toMatchObject({
      status: "failed",
      stderr: expect.stringContaining("evaluate failed"),
    });
    expect(entrypointDisposals).toBe(1);
    expect(workerDisposals).toBe(1);
  });

  describe("execs by id", () => {
    function workspaceWith(value: unknown) {
      const load = vi.fn<WorkspaceRuntimeLoader["load"]>(() => ({
        getEntrypoint() {
          return {
            evaluate: (
              _input: unknown,
              host: {
                assertResult(value: unknown): Promise<void>;
                attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
              },
            ) => evaluateResult(host, value),
          };
        },
      }));
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [new CodemodeBackend({ loader: { load } })],
      });
      return { workspace, load };
    }

    it("refuses an id that's starting, running or taken, with a code for each", async () => {
      const { workspace } = workspaceWith(1);
      await workspace.fs.mkdir("/workspace", { recursive: true });

      const first = workspace.runtime.exec("export default 1", { id: "run-1" });
      await expect(
        workspace.runtime.exec("export default 1", { id: "run-1" }),
      ).rejects.toMatchObject({ code: "EEXEC_BUSY" });
      await (await first).result();
      await expect(
        workspace.runtime.exec("export default 1", { id: "run-1" }),
      ).rejects.toMatchObject({ code: "EEXEC_EXISTS" });
      await expect(workspace.runtime.getExec("run-2")).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("finds an exec that's still starting, once it has started", async () => {
      const { workspace, load } = workspaceWith({ answer: 42 });
      await workspace.fs.mkdir("/workspace", { recursive: true });

      const started = workspace.runtime.exec("export default null", { id: "run-1" });
      const found = workspace.runtime.getExec("run-1");

      expect((await (await found).result()).value).toEqual({ answer: 42 });
      await (await started).result();
      expect(load).toHaveBeenCalledTimes(1);
    });

    it("runs an exec tool call once, however often it's made", async () => {
      const { workspace, load } = workspaceWith({ answer: 42 });
      await workspace.fs.mkdir("/workspace", { recursive: true });
      const tools = createPiTools({ workspace, exec: { id: ({ toolCallId }) => toolCallId } });
      const call = { id: "call-1", name: "exec", arguments: { command: "export default null" } };

      const together = await Promise.all([tools.execute(call), tools.execute(call)]);
      const later = await tools.execute(call);

      expect(load).toHaveBeenCalledTimes(1);
      for (const result of [...together, later]) {
        expect(result.isError).toBe(false);
        expect(result.details).toMatchObject({ exitCode: 0, result: { answer: 42 } });
      }
    });
  });

  describe("detaching", () => {
    // A loader whose runs print `stdout`, if given, and return `value`
    // once `release` is called, so a test can act while the run is still
    // going.
    function gatedLoader(value: unknown, stdout?: string) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const load = vi.fn<WorkspaceRuntimeLoader["load"]>(() => ({
        getEntrypoint() {
          return {
            evaluate: async (
              _input: unknown,
              host: {
                assertResult(value: unknown): Promise<void>;
                attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
              },
            ) => {
              await gate;
              await evaluateResult(host, value, stdout);
            },
          };
        },
      }));
      return { load, release: () => release() };
    }

    async function detachedWorkspace(
      value: unknown,
      detachable = true,
      maxExecutionSubscribers = 8,
      overrides: Partial<CodemodeBackendOptions> & { stdout?: string } = {},
    ) {
      const storage = new SQLiteTestStorage();
      const exits: WorkspaceRuntimeExecExit[] = [];
      const { stdout, ...options } = overrides;
      const { load, release } = gatedLoader(value, stdout);
      const workspace = new Workspace({
        storage,
        backends: [
          new CodemodeBackend({
            loader: { load },
            maxExecutionSubscribers,
            ...(detachable ? { onDetachedExit: (exec) => void exits.push(exec) } : {}),
            ...options,
          }),
        ],
        output: { dir: "/workspace/.output" },
      });
      await workspace.fs.mkdir("/workspace", { recursive: true });
      const savedExits = () =>
        new Database(storage).scalar<number>(
          "SELECT COUNT(*) FROM workspace_runtime_detached_exits",
        );
      return { workspace, exits, release, savedExits };
    }

    it("hands onDetachedExit a detached exec's exit, and keeps nothing once it returns", async () => {
      const { workspace, exits, release, savedExits } = await detachedWorkspace({ answer: 42 });

      const handle = await workspace.runtime.exec("export default null", {
        metadata: { who: "a" },
      });
      expect(await workspace.runtime.detachExec(handle.id)).toBe(true);
      release();
      await handle.result();
      await vi.waitFor(() => expect(exits).toHaveLength(1));

      expect(exits[0]).toMatchObject({
        id: handle.id,
        backend: "codemode",
        status: "completed",
        exitCode: 0,
        result: { answer: 42 },
        metadata: { who: "a" },
      });
      await vi.waitFor(() => expect(savedExits()).toBe(0));
    });

    it("keeps no exit for an exec nothing detached", async () => {
      const { workspace, exits, release, savedExits } = await detachedWorkspace(null);

      const handle = await workspace.runtime.exec("export default null");
      release();
      await handle.result();

      expect(exits).toEqual([]);
      expect(savedExits()).toBe(0);
    });

    it("won't detach an exec that has already exited", async () => {
      const { workspace, exits, release } = await detachedWorkspace(null);

      const handle = await workspace.runtime.exec("export default null");
      release();
      await handle.result();

      expect(await workspace.runtime.detachExec(handle.id)).toBe(false);
      expect(exits).toEqual([]);
    });

    it("won't reuse an id whose exit onDetachedExit hasn't taken yet", async () => {
      const storage = new SQLiteTestStorage();
      const exits: WorkspaceRuntimeExecExit[] = [];
      let away = true;
      const { load, release } = gatedLoader(null);
      const workspace = new Workspace({
        storage,
        backends: [
          new CodemodeBackend({
            loader: { load },
            onDetachedExit: (exec) => {
              if (away) throw new Error("the app is away");
              exits.push(exec);
            },
          }),
        ],
      });
      await workspace.fs.mkdir("/workspace", { recursive: true });
      const first = await workspace.runtime.exec("export default null", { id: "refund-42" });
      await workspace.runtime.detachExec(first.id);
      release();
      await first.result();
      await workspace.runtime.disposeExec("refund-42");

      await expect(
        workspace.runtime.exec("export default null", { id: "refund-42" }),
      ).rejects.toMatchObject({ code: "EEXEC_EXISTS" });

      away = false;
      await workspace.runtime.recover();
      expect(exits).toMatchObject([{ id: "refund-42", status: "completed" }]);
      const again = await workspace.runtime.exec("export default null", { id: "refund-42" });
      await again.result();
    });

    it("takes back a detached exec, so its exit goes to whoever reads it", async () => {
      const { workspace, exits, release, savedExits } = await detachedWorkspace({ answer: 42 });

      const handle = await workspace.runtime.exec("export default null");
      expect(await workspace.runtime.detachExec(handle.id)).toBe(true);
      expect(await workspace.runtime.attachExec(handle.id)).toBe(true);
      release();

      expect(await handle.result()).toMatchObject({ exitCode: 0, value: { answer: 42 } });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(exits).toEqual([]);
      expect(savedExits()).toBe(0);
    });

    it("won't take back an exec that exited detached, and hands its exit on once", async () => {
      const { workspace, exits, release } = await detachedWorkspace(null);

      const handle = await workspace.runtime.exec("export default null");
      await workspace.runtime.detachExec(handle.id);
      release();
      await vi.waitFor(() => expect(exits).toHaveLength(1));

      expect(await workspace.runtime.attachExec(handle.id)).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(exits).toMatchObject([{ id: handle.id, status: "completed" }]);
    });

    it("hands an exit that lands as an exec is taken back to exactly one of them", async () => {
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const { workspace, exits, release } = await detachedWorkspace({ attempt });
        const handle = await workspace.runtime.exec("export default null");
        await workspace.runtime.detachExec(handle.id);
        // The exit and the attach land in either order, closer together each time.
        release();
        for (let turn = 0; turn < 30 - attempt; turn += 1) await Promise.resolve();
        const attached = await workspace.runtime.attachExec(handle.id);
        await handle.result();
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(exits).toHaveLength(attached ? 0 : 1);
      }
    });

    it("leaves a detached exec's exit to onDetachedExit when the exec tool can't read it again", async () => {
      const { workspace, exits, release } = await detachedWorkspace({ answer: 7 }, true, 1);
      const { runtime } = workspace;
      // The first reader, left open by whoever started the run, takes the only slot.
      const handle = await runtime.exec("export default null");
      expect(await runtime.detachExec(handle.id)).toBe(true);
      // A host that makes the same call again reads the run it detached.
      const reattaching: ExecWorkspaceLike = {
        runtime: {
          exec: (_command, options) =>
            runtime.getExec(handle.id, { encoding: "utf8", backend: options.backend }),
          pending: () => runtime.pending(),
          detachExec: (id, options) => runtime.detachExec(id, options),
          attachExec: (id, options) => runtime.attachExec(id, options),
          backends: () => runtime.backends(),
        },
      };
      const tool = defineExec({ workspace: reattaching, detach: { reattach: "same-call" } });
      let reply: unknown;
      for await (const output of tool.execute({ command: "export default null" })) reply = output;
      expect(reply).toMatchObject({
        error: expect.stringContaining("too many active event subscribers"),
      });

      release();
      await vi.waitFor(() =>
        expect(exits).toMatchObject([{ id: handle.id, result: { answer: 7 } }]),
      );
    });

    // Finished runs, enough to push any run retention would drop out.
    async function runOthers(workspace: Workspace, count: number) {
      for (let index = 0; index < count; index += 1) {
        const other = await workspace.runtime.exec("export default null");
        await other.result();
      }
    }

    it("keeps a run detached to be kept, past retention, until it's taken back", async () => {
      const { workspace, exits, release } = await detachedWorkspace({ answer: 42 }, true, 8, {
        maxRetainedExecutions: 1,
        retentionMs: 1,
      });
      const { runtime } = workspace;
      const handle = await runtime.exec("export default null", { id: "kept" });
      expect(await runtime.detachExec(handle.id, { keepUntilAttached: true })).toBe(true);
      release();
      // Still told, so the host knows to come back for it.
      await vi.waitFor(() => expect(exits).toMatchObject([{ id: "kept", result: { answer: 42 } }]));
      await new Promise((resolve) => setTimeout(resolve, 5));
      await runOthers(workspace, 3);

      // As the exec tool does: the handle first, then the run taken back.
      const again = await runtime.getExec("kept");
      expect(await runtime.attachExec("kept")).toBe(true);
      expect(await again.result()).toMatchObject({ exitCode: 0, value: { answer: 42 } });
      // Taken back, it's kept no longer than any other run.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await runOthers(workspace, 1);
      await expect(runtime.getExec("kept")).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("doesn't tell onDetachedExit about a kept run taken back before it heard", async () => {
      const storage = new SQLiteTestStorage();
      const exits: WorkspaceRuntimeExecExit[] = [];
      let away = true;
      const { load, release } = gatedLoader(null);
      const workspace = new Workspace({
        storage,
        backends: [
          new CodemodeBackend({
            loader: { load },
            onDetachedExit: (exec) => {
              if (away) throw new Error("the app is away");
              exits.push(exec);
            },
          }),
        ],
      });
      await workspace.fs.mkdir("/workspace", { recursive: true });
      const handle = await workspace.runtime.exec("export default null", { id: "kept-early" });
      await workspace.runtime.detachExec(handle.id, { keepUntilAttached: true });
      release();
      await handle.result();

      expect(await workspace.runtime.attachExec("kept-early")).toBe(true);
      away = false;
      await workspace.runtime.recover();
      expect(exits).toEqual([]);
    });

    it("stops keeping a kept run once it's killed", async () => {
      const { workspace, exits, release } = await detachedWorkspace(null, true, 8, {
        maxRetainedExecutions: 1,
        retentionMs: 1,
      });
      const { runtime } = workspace;
      const handle = await runtime.exec("export default null", { id: "kept-killed" });
      await runtime.detachExec(handle.id, { keepUntilAttached: true });
      release();
      await vi.waitFor(() => expect(exits).toHaveLength(1));

      await runtime.killExec("kept-killed");
      await new Promise((resolve) => setTimeout(resolve, 5));
      await runOthers(workspace, 1);
      await expect(runtime.getExec("kept-killed")).rejects.toMatchObject({ code: "ENOENT" });
    });

    // A workspace whose runs each wait for their own release, in the
    // order they start, and keep at most one kept run.
    async function oneKeptWorkspace() {
      const gates: Array<() => void> = [];
      const load = vi.fn<WorkspaceRuntimeLoader["load"]>(() => {
        const gate = new Promise<void>((resolve) => gates.push(resolve));
        return {
          getEntrypoint() {
            return {
              evaluate: async (
                _input: unknown,
                host: {
                  assertResult(value: unknown): Promise<void>;
                  attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
                },
              ) => {
                await gate;
                await evaluateResult(host, null);
              },
            };
          },
        };
      });
      const exits: WorkspaceRuntimeExecExit[] = [];
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [
          new CodemodeBackend({
            loader: { load },
            maxRetainedExecutions: 1,
            onDetachedExit: (exec) => void exits.push(exec),
          }),
        ],
      });
      await workspace.fs.mkdir("/workspace", { recursive: true });
      const { runtime } = workspace;
      // A kept run that has ended, waiting to be taken back.
      const first = await runtime.exec("export default null", { id: "kept-first" });
      await runtime.detachExec(first.id, { keepUntilAttached: true });
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      gates[0]?.();
      await vi.waitFor(() => expect(exits).toHaveLength(1));
      const second = await runtime.exec("export default null", { id: "kept-second" });
      await runtime.detachExec(second.id, { keepUntilAttached: true });
      await vi.waitFor(() => expect(gates).toHaveLength(2));
      return { runtime, second, releaseSecond: () => gates[1]?.() };
    }

    it("doesn't keep a run taken back while it's still running", async () => {
      const { runtime, second, releaseSecond } = await oneKeptWorkspace();
      expect(await runtime.attachExec("kept-second")).toBe(true);
      releaseSecond();
      await second.result();
      // Reading a run drops what retention drops.
      await runtime.getExec("kept-second");
      // The run its reader already has takes no place from the one waiting.
      expect(await runtime.attachExec("kept-first")).toBe(true);
    });

    it("doesn't let a kept run killed while running push out another", async () => {
      const { runtime } = await oneKeptWorkspace();
      await runtime.killExec("kept-second");
      expect(await runtime.attachExec("kept-first")).toBe(true);
    });

    it("says a kept run taken back is still the caller's when it's taken back again", async () => {
      const { runtime } = await oneKeptWorkspace();
      expect(await runtime.attachExec("kept-first")).toBe(true);
      expect(await runtime.attachExec("kept-first")).toBe(true);
    });

    it("keeps at most maxRetainedExecutions kept runs, dropping the oldest", async () => {
      const { workspace, exits, release } = await detachedWorkspace(null, true, 8, {
        maxRetainedExecutions: 2,
      });
      const { runtime } = workspace;
      const handles = [];
      for (const id of ["kept-1", "kept-2", "kept-3"]) {
        const handle = await runtime.exec("export default null", { id });
        expect(await runtime.detachExec(handle.id, { keepUntilAttached: true })).toBe(true);
        handles.push(handle);
      }
      release();
      for (const handle of handles) await handle.result();
      await vi.waitFor(() => expect(exits).toHaveLength(3));
      await runOthers(workspace, 2);

      await expect(runtime.getExec("kept-1")).rejects.toMatchObject({ code: "ENOENT" });
      expect(await runtime.attachExec("kept-2")).toBe(true);
      expect(await runtime.attachExec("kept-3")).toBe(true);
    });

    it("gives a same-call exec tool a kept run's whole result, as reading it live would", async () => {
      const printed = `${"line of output\n".repeat(10_000)}done\n`;
      const { workspace, exits, release } = await detachedWorkspace({ answer: 42 }, true, 8, {
        maxRetainedExecutions: 1,
        retentionMs: 1,
        stdout: printed,
      });
      const { runtime } = workspace;
      const handle = await runtime.exec("export default null", { id: "kept-tool" });
      expect(await runtime.detachExec(handle.id, { keepUntilAttached: true })).toBe(true);
      release();
      await vi.waitFor(() => expect(exits).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 5));
      await runOthers(workspace, 2);

      // A host that makes the same call again reads the run it detached.
      const reattaching: ExecWorkspaceLike = {
        runtime: {
          exec: (_command, options) =>
            runtime.getExec("kept-tool", {
              encoding: "utf8",
              backend: options.backend,
              output: options.output,
            }),
          pending: () => runtime.pending(),
          detachExec: (id, options) => runtime.detachExec(id, options),
          attachExec: (id, options) => runtime.attachExec(id, options),
          backends: () => runtime.backends(),
        },
      };
      const tool = defineExec({ workspace: reattaching, detach: { reattach: "same-call" } });
      let reply: Record<string, unknown> | undefined;
      for await (const output of tool.execute({ command: "export default null" })) {
        reply = output as Record<string, unknown>;
      }
      expect(reply).toMatchObject({ exitCode: 0, result: { answer: 42 } });
      expect(reply).not.toHaveProperty("status");
      const stdout = String(reply?.stdout);
      expect(stdout).toContain("done\n");
      const path = /\/workspace\/\.output\/[^\s)]+\.stdout\.log/.exec(stdout)?.[0];
      expect(path).toBeDefined();
      expect(await workspace.fs.readFile(path ?? "", "utf8")).toBe(printed);
    });

    it("takes back an exec nothing detached without changing anything", async () => {
      const { workspace, exits, release } = await detachedWorkspace(null);

      const handle = await workspace.runtime.exec("export default null");
      expect(await workspace.runtime.attachExec(handle.id)).toBe(true);
      release();
      await handle.result();
      // Its exit went to whoever read it, as it always would have.
      expect(await workspace.runtime.attachExec(handle.id)).toBe(true);
      expect(exits).toEqual([]);
      await expect(workspace.runtime.attachExec("missing")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("refuses to detach without onDetachedExit", async () => {
      const { workspace, release } = await detachedWorkspace(null, false);

      const handle = await workspace.runtime.exec("export default null");

      await expect(workspace.runtime.detachExec(handle.id)).rejects.toThrow(/onDetachedExit/);
      await expect(workspace.runtime.attachExec(handle.id)).rejects.toThrow(/onDetachedExit/);
      expect(workspace.runtime.backends()[0]?.detachable).toBe(false);
      release();
      await handle.result();
    });
  });

  it("migrates the legacy execution journal schema", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    db.run(`CREATE TABLE workspace_runtime_executions (
      backend TEXT NOT NULL,
      id TEXT NOT NULL,
      status TEXT NOT NULL,
      PRIMARY KEY (backend, id)
    )`);
    db.run(
      `INSERT INTO workspace_runtime_executions (backend, id, status)
       VALUES ('isolate-javascript', 'legacy', 'completed')`,
    );
    const fs = new WorkspaceFilesystem(db);
    const backend = new CodemodeBackend({ loader: throwingLoader("unused") });
    await backend.connect({
      db,
      fs,
      git: undefined as never,
      artifacts: undefined as never,
      runtime: undefined as never,
    });
    const columns = db.all<{ name: string }>("PRAGMA table_info(workspace_runtime_executions)");
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining(["created_at", "finished_at"]),
    );
    expect(
      db.scalar<number>("SELECT finished_at FROM workspace_runtime_executions WHERE id = 'legacy'"),
    ).toBeTypeOf("number");
  });

  it("enforces finite input and result byte ceilings", async () => {
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>(() => ({
      getEntrypoint() {
        return {
          evaluate: (
            _input: unknown,
            host: {
              assertResult(value: unknown): Promise<void>;
              attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
            },
          ) => evaluateResult(host, "result-too-large"),
        };
      },
    }));
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [
        new CodemodeBackend({
          loader: { load },
          maxInputBytes: 8,
          maxResultBytes: 8,
        }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    await expect(
      workspace.runtime.exec("export default 1", { input: "input-too-large" }),
    ).rejects.toThrow("input exceeds 8 bytes");
    expect(load).not.toHaveBeenCalled();

    const execution = await workspace.runtime.exec("export default 1", { encoding: "utf8" });
    await expect(execution.result()).resolves.toMatchObject({
      status: "failed",
      stderr: expect.stringContaining("result exceeds 8 bytes"),
    });
  });

  it("rejects an execution whose module graph finishes after the handle closes", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    const fs = new WorkspaceFilesystem(db);
    await fs.mkdir("/workspace", { recursive: true });
    await fs.writeFile("/workspace/task.js", "export default 1");
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const readFile = fs.readFile.bind(fs);
    fs.readFile = (async (...args: Parameters<typeof fs.readFile>) => {
      await blocked;
      return readFile(...args);
    }) as typeof fs.readFile;
    const backend = new CodemodeBackend({ loader: throwingLoader("must not load") });
    const handle = await backend.connect({
      db,
      fs,
      git: undefined as never,
      artifacts: undefined as never,
      runtime: undefined as never,
    });
    const execution = handle.exec({
      source: `import task from "./task.js"; export default task;`,
      cwd: "/workspace",
    });
    await Promise.resolve();
    let closed = false;
    const closing = handle.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    release();
    await closing;
    await expect(execution).rejects.toMatchObject({ code: "ECLOSED" });
  });

  it("rejects stdin larger than the configured ceiling", async () => {
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>();
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [new CodemodeBackend({ loader: { load }, maxStdinBytes: 8 })],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    await expect(
      workspace.runtime.exec("export default 1", { stdin: "x".repeat(64) }),
    ).rejects.toThrow(/stdin exceeds 8 bytes/);
    expect(load).not.toHaveBeenCalled();
  });

  it("rejects env larger than the configured ceiling", async () => {
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>();
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [new CodemodeBackend({ loader: { load }, maxEnvBytes: 8 })],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    await expect(
      workspace.runtime.exec("export default 1", { env: { KEY: "x".repeat(64) } }),
    ).rejects.toThrow(/env exceeds 8 bytes/);
    expect(load).not.toHaveBeenCalled();
  });

  it("rejects non-string env values", async () => {
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>();
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [new CodemodeBackend({ loader: { load } })],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    await expect(
      workspace.runtime.exec("export default 1", {
        env: { KEY: 42 as unknown as string },
      }),
    ).rejects.toThrow(/env value for "KEY" must be a string/);
    expect(load).not.toHaveBeenCalled();
  });

  it("rejects metadata larger than 16 KiB", async () => {
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>();
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [new CodemodeBackend({ loader: { load } })],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    await expect(
      workspace.runtime.exec("export default 1", { metadata: { key: "x".repeat(16 * 1024) } }),
    ).rejects.toThrow(/metadata exceeds 16384 bytes/);
    expect(load).not.toHaveBeenCalled();
  });

  it("rejects metadata that isn't a string-to-string record", async () => {
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>();
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [new CodemodeBackend({ loader: { load } })],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    await expect(
      workspace.runtime.exec("export default 1", {
        metadata: { key: 42 as unknown as string },
      }),
    ).rejects.toThrow(/metadata value for "key" must be a string/);
    await expect(
      workspace.runtime.exec("export default 1", {
        metadata: ["a"] as unknown as Record<string, string>,
      }),
    ).rejects.toThrow(/metadata must be a string-to-string record/);
    expect(load).not.toHaveBeenCalled();
  });

  it("checks limits against the complete loader map including the runtime runner", async () => {
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>();
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [new CodemodeBackend({ loader: { load }, maxSourceBytes: 128 })],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    const execution = await workspace.runtime.exec("export default 1", { encoding: "utf8" });
    await expect(execution.result()).resolves.toMatchObject({
      status: "failed",
      stderr: expect.stringContaining("loader graph exceeds 128 source bytes"),
    });
    expect(load).not.toHaveBeenCalled();
  });

  it("records synchronous loader startup failure as a completed failed execution", async () => {
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [
        new CodemodeBackend({
          loader: throwingLoader("loader failed"),
        }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    const handle = await workspace.runtime.exec("export default () => 1", {
      backend: "codemode",
      id: "startup-failure",
      encoding: "utf8",
    });
    await expect(handle.result()).resolves.toMatchObject({
      status: "failed",
      exitCode: 1,
      stderr: expect.stringContaining("loader failed"),
    });
    const replay = await workspace.runtime.getExec("startup-failure", {
      backend: "codemode",
      encoding: "utf8",
    });
    await expect(replay.result()).resolves.toMatchObject({ status: "failed", exitCode: 1 });
  });

  it("replays a coherent failure after backend recreation interrupts a run", async () => {
    const storage = new SQLiteTestStorage();
    const dispose = vi.fn<() => void>();
    const loader = {
      load() {
        return {
          getEntrypoint() {
            return { evaluate: () => new Promise(() => undefined) };
          },
          [Symbol.dispose]: dispose,
        };
      },
    };
    const first = new Workspace({
      storage,
      backends: [new CodemodeBackend({ loader })],
    });
    await first.fs.mkdir("/workspace", { recursive: true });
    await first.runtime.exec("export default async () => new Promise(() => {})", {
      backend: "codemode",
      id: "interrupted",
    });

    const recreated = new Workspace({
      storage,
      backends: [new CodemodeBackend({ loader })],
    });
    const replay = await recreated.runtime.getExec("interrupted", {
      backend: "codemode",
      encoding: "utf8",
    });
    await expect(replay.result()).resolves.toMatchObject({
      status: "failed",
      exitCode: 1,
      stderr: expect.stringContaining("runtime restarted"),
    });
    await first.close();
  });

  it("reserves an explicit execution id while module construction is in flight", async () => {
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [
        new CodemodeBackend({
          loader: {
            load() {
              return {
                getEntrypoint() {
                  return { evaluate: () => new Promise(() => undefined) };
                },
              };
            },
          },
        }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    const [first, second] = await Promise.allSettled([
      workspace.runtime.exec("export default async () => new Promise(() => {})", {
        id: "shared-id",
      }),
      workspace.runtime.exec("export default 2", { id: "shared-id" }),
    ]);
    expect([first.status, second.status].sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = first.status === "rejected" ? first.reason : second.reason;
    expect(rejected).toMatchObject({ code: "EEXEC_BUSY" });
    await workspace.close();
  });

  it("waits for accepted host calls before reporting successful completion", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    const fs = new WorkspaceFilesystem(db);
    await fs.mkdir("/workspace", { recursive: true });
    let releaseWrite!: () => void;
    const writeReleased = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const originalWrite = fs.writeFile.bind(fs);
    fs.writeFile = (async (...args: Parameters<typeof fs.writeFile>) => {
      await writeReleased;
      return originalWrite(...args);
    }) as typeof fs.writeFile;
    const backend = new CodemodeBackend({
      loader: {
        load() {
          return {
            getEntrypoint() {
              return {
                evaluate(
                  _input: unknown,
                  host: {
                    call(name: string, args: string): Promise<string>;
                    assertResult(value: unknown): Promise<void>;
                    attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
                  },
                ) {
                  void host.call("fs.writeFile", ["/workspace/output.txt", "done"]);
                  return evaluateResult(host, 1);
                },
              };
            },
          };
        },
      },
    });
    const handle = await backend.connect({
      db,
      fs,
      git: undefined as never,
      artifacts: undefined as never,
      runtime: undefined as never,
    });
    const execution = await handle.exec({ id: "successful-host-call", source: "export default 1" });
    let settled = false;
    const terminal = (async () => {
      const events = [];
      for await (const event of execution.events) events.push(event);
      settled = true;
      return events;
    })();
    await Promise.resolve();
    expect(settled).toBe(false);
    releaseWrite();
    const events = await terminal;
    expect(await fs.readFile("/workspace/output.txt", "utf8")).toBe("done");
    expect(events.at(-1)).toMatchObject({ name: "exit", code: 0 });
  });

  it("streams stdout before user code returns", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    const fs = new WorkspaceFilesystem(db);
    await fs.mkdir("/workspace", { recursive: true });
    let releaseExit!: () => void;
    const exitReleased = new Promise<void>((resolve) => {
      releaseExit = resolve;
    });
    const encoder = new TextEncoder();
    const backend = new CodemodeBackend({
      loader: {
        load() {
          return {
            getEntrypoint() {
              return {
                async evaluate(
                  _input: unknown,
                  host: { attachOutput(readable: ReadableStream<Uint8Array>): Promise<void> },
                ) {
                  const readable = new ReadableStream<Uint8Array>({
                    async start(controller) {
                      controller.enqueue(
                        encoder.encode(
                          `${JSON.stringify({ name: "stdout", b64: btoa("live\n") })}\n`,
                        ),
                      );
                      await exitReleased;
                      controller.enqueue(
                        encoder.encode(`${JSON.stringify({ name: "exit", code: 0 })}\n`),
                      );
                      controller.close();
                    },
                  });
                  await host.attachOutput(readable);
                },
              };
            },
          };
        },
      },
    });
    const handle = await backend.connect({
      db,
      fs,
      git: undefined as never,
      artifacts: undefined as never,
      runtime: undefined as never,
    });
    const execution = await handle.exec({ id: "live-stream", source: "export default 1" });
    const reader = execution.events.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ name: "stdout" });
    expect(new TextDecoder().decode((first.value as { value: Uint8Array }).value)).toBe("live\n");
    releaseExit();
    reader.releaseLock();
    await handle.close();
  });

  it("stops draining and settles with the kill exit when cancelled mid-stream", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    const fs = new WorkspaceFilesystem(db);
    await fs.mkdir("/workspace", { recursive: true });
    const encoder = new TextEncoder();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const backend = new CodemodeBackend({
      loader: {
        load() {
          return {
            getEntrypoint() {
              return {
                async evaluate(
                  _input: unknown,
                  host: { attachOutput(readable: ReadableStream<Uint8Array>): Promise<void> },
                ) {
                  const readable = new ReadableStream<Uint8Array>({
                    start(controller) {
                      streamController = controller;
                      controller.enqueue(
                        encoder.encode(
                          `${JSON.stringify({ name: "stdout", b64: btoa("live\n") })}\n`,
                        ),
                      );
                      // Stays open with no exit frame: the run is torn down
                      // by cancellation rather than finishing on its own.
                    },
                  });
                  await host.attachOutput(readable);
                },
              };
            },
          };
        },
      },
    });
    const handle = await backend.connect({
      db,
      fs,
      git: undefined as never,
      artifacts: undefined as never,
      runtime: undefined as never,
    });
    const execution = await handle.exec({ id: "kill-mid-stream", source: "export default 1" });
    const reader = execution.events.getReader();
    const first = await reader.read();
    expect(first.value).toMatchObject({ name: "stdout" });
    reader.releaseLock();
    await handle.killExec({ id: execution.id });
    // Cancellation disposes the Dynamic Worker, which errors the transferred
    // output stream. Mirror that so the live pump's pending read rejects
    // after the record has already settled.
    streamController.error(new Error("worker disposed"));
    const events = [];
    for await (const event of execution.events) events.push(event);
    const exitIndex = events.findIndex((event) => event.name === "exit");
    expect(exitIndex).toBeGreaterThanOrEqual(0);
    expect(events[exitIndex]).toMatchObject({ name: "exit", code: 130 });
    // The exit event is terminal: no stdout, stderr, or result follows it.
    expect(events.slice(exitIndex + 1)).toEqual([]);
    await handle.close();
  });

  it("settles as failed when the output stream closes without an exit frame", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    const fs = new WorkspaceFilesystem(db);
    await fs.mkdir("/workspace", { recursive: true });
    const encoder = new TextEncoder();
    const backend = new CodemodeBackend({
      loader: {
        load() {
          return {
            getEntrypoint() {
              return {
                async evaluate(
                  _input: unknown,
                  host: { attachOutput(readable: ReadableStream<Uint8Array>): Promise<void> },
                ) {
                  // Emit stdout, then close the stream with no result or
                  // exit frame, mimicking a dropped terminal write.
                  const readable = new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.enqueue(
                        encoder.encode(
                          `${JSON.stringify({ name: "stdout", b64: btoa("partial\n") })}\n`,
                        ),
                      );
                      controller.close();
                    },
                  });
                  await host.attachOutput(readable);
                },
              };
            },
          };
        },
      },
    });
    const handle = await backend.connect({
      db,
      fs,
      git: undefined as never,
      artifacts: undefined as never,
      runtime: undefined as never,
    });
    const execution = await handle.exec({ id: "no-exit", source: "export default 1" });
    const events = [];
    for await (const event of execution.events) events.push(event);
    const exit = events.find((event) => event.name === "exit");
    expect(exit).toMatchObject({ name: "exit", code: 1 });
    expect(events.some((event) => event.name === "result")).toBe(false);
    await handle.close();
  });

  it("aborts cooperative host module calls at their deadline", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    const fs = new WorkspaceFilesystem(db);
    await fs.mkdir("/workspace", { recursive: true });
    let aborted = false;
    const backend = new CodemodeBackend({
      maxHostCallMs: 5,
      modules: {
        "codemode:test": {
          run(_args, context) {
            return new Promise((_resolve, reject) => {
              context.signal.addEventListener("abort", () => {
                aborted = true;
                reject(context.signal.reason);
              });
            });
          },
        },
      },
      loader: {
        load() {
          return {
            getEntrypoint() {
              return {
                async evaluate(
                  _input: unknown,
                  host: { call(name: string, args: unknown[]): Promise<unknown> },
                ) {
                  await host.call("host/codemode:test.run", []);
                },
              };
            },
          };
        },
      },
    });
    const handle = await backend.connect({
      db,
      fs,
      git: undefined as never,
      artifacts: undefined as never,
      runtime: undefined as never,
    });
    const execution = await handle.exec({ id: "trusted-timeout", source: "export default 1" });
    const events = [];
    for await (const event of execution.events) events.push(event);
    expect(aborted).toBe(true);
    expect(events.at(-1)).toMatchObject({ name: "exit", code: 1 });
  });

  it("waits for accepted host calls before reporting cancellation", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    const fs = new WorkspaceFilesystem(db);
    await fs.mkdir("/workspace", { recursive: true });
    let releaseWrite!: () => void;
    const writeReleased = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let callStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      callStarted = resolve;
    });
    const originalWrite = fs.writeFile.bind(fs);
    fs.writeFile = (async (...args: Parameters<typeof fs.writeFile>) => {
      callStarted();
      await writeReleased;
      return originalWrite(...args);
    }) as typeof fs.writeFile;
    const backend = new CodemodeBackend({
      loader: {
        load() {
          return {
            getEntrypoint() {
              return {
                evaluate(
                  _input: unknown,
                  host: { call(name: string, args: unknown[]): Promise<unknown> },
                ) {
                  void host.call("fs.writeFile", ["/workspace/output.txt", "done"]);
                  return new Promise(() => undefined);
                },
              };
            },
          };
        },
      },
    });
    const handle = await backend.connect({
      db,
      fs,
      git: undefined as never,
      artifacts: undefined as never,
      runtime: undefined as never,
    });
    const execution = await handle.exec({ id: "cancel-host-call", source: "export default 1" });
    await started;
    let killed = false;
    const kill = handle.killExec({ id: execution.id }).then(() => {
      killed = true;
    });
    let secondKilled = false;
    const secondKill = handle.killExec({ id: execution.id }).then(() => {
      secondKilled = true;
    });
    let closed = false;
    const closing = handle.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(killed).toBe(false);
    expect(secondKilled).toBe(false);
    expect(closed).toBe(false);
    releaseWrite();
    await Promise.all([kill, secondKill, closing]);
    expect(await fs.readFile("/workspace/output.txt", "utf8")).toBe("done");
    const events = [];
    for await (const event of execution.events) events.push(event);
    expect(events.at(-1)).toMatchObject({ name: "exit", code: 130 });
  });

  it("settles subscribers when terminal persistence fails and repairs on reconnect", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    const fs = new WorkspaceFilesystem(db);
    await fs.mkdir("/workspace", { recursive: true });
    let finish!: (value: { result: number }) => void;
    const evaluation = new Promise<{ result: number }>((resolve) => {
      finish = resolve;
    });
    const backend = new CodemodeBackend({
      loader: {
        load() {
          return {
            getEntrypoint() {
              return {
                evaluate: (
                  _input: unknown,
                  bridge: {
                    assertResult(value: unknown): Promise<void>;
                    attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
                  },
                ) => evaluation.then((outcome) => evaluateResult(bridge, outcome.result)),
              };
            },
          };
        },
      },
    });
    const host = { db, fs, git: undefined as never, artifacts: undefined as never };
    const handle = await backend.connect(host);
    const execution = await handle.exec({ id: "storage-failure", source: "export default 1" });
    const originalRun = db.run.bind(db);
    db.run = ((query: string, ...bindings: unknown[]) => {
      if (query.includes("UPDATE workspace_runtime_executions")) {
        throw new Error("storage unavailable");
      }
      return originalRun(query, ...bindings);
    }) as typeof db.run;
    finish({ result: 1 });
    const events = [];
    for await (const event of execution.events) events.push(event);
    expect(events.at(-1)).toMatchObject({ name: "exit", code: 1 });
    const sameSessionReplay = await handle.getExec({ id: "storage-failure" });
    const sameSessionEvents = [];
    for await (const event of sameSessionReplay.events) sameSessionEvents.push(event);
    expect(sameSessionEvents.at(-1)).toMatchObject({ name: "exit", code: 1 });
    db.run = originalRun as typeof db.run;

    const reconnected = await backend.connect(host);
    const replay = await reconnected.getExec({ id: "storage-failure" });
    const repaired = [];
    for await (const event of replay.events) repaired.push(event);
    expect(repaired.at(-1)).toMatchObject({ name: "exit", code: 1 });
  });

  it("bounds durable completed-execution retention", async () => {
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [
        new CodemodeBackend({
          loader: throwingLoader("finished"),
          maxRetainedExecutions: 1,
        }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    for (const id of ["one", "two"]) {
      const execution = await workspace.runtime.exec("export default 1", { id });
      await execution.result();
    }
    const third = await workspace.runtime.exec("export default 1", { id: "three" });
    await third.result();
    await expect(workspace.runtime.getExec("one")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(workspace.runtime.getExec("two")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(workspace.runtime.getExec("three")).resolves.toBeDefined();
  });

  it("rejects cwd and execution ids outside their configured bounds", async () => {
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>();
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [new CodemodeBackend({ loader: { load } })],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    await expect(workspace.runtime.exec("export default 1", { cwd: "/outside" })).rejects.toThrow(
      /stay under \/workspace/,
    );
    await expect(
      workspace.runtime.exec("export default 1", { id: "x".repeat(257) }),
    ).rejects.toThrow(/id exceeds 256 bytes/);
    expect(load).not.toHaveBeenCalled();
  });

  it("caps unconsumed event subscribers per execution", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    const fs = new WorkspaceFilesystem(db);
    await fs.mkdir("/workspace", { recursive: true });
    const backend = new CodemodeBackend({
      maxExecutionSubscribers: 2,
      loader: {
        load() {
          return {
            getEntrypoint() {
              return { evaluate: () => new Promise(() => undefined) };
            },
          };
        },
      },
    });
    const handle = await backend.connect({
      db,
      fs,
      git: undefined as never,
      artifacts: undefined as never,
      runtime: undefined as never,
    });
    await handle.exec({ id: "subscribers", source: "export default 1" });
    await handle.getExec({ id: "subscribers", after: "tail" });
    // Refused before it hands out a handle, so nobody takes a run back for a read that can't work.
    await expect(handle.getExec({ id: "subscribers", after: "tail" })).rejects.toMatchObject({
      code: "EEXEC_BUSY",
    });
    await handle.close();
  });

  it.each([
    [
      "a host module with a path",
      { "codemode:bad/path": { run: async () => null } },
      /simple codemode:\*/,
    ],
    [
      "a host module outside codemode:*",
      { container: { run: async () => null } },
      /simple codemode:\*/,
    ],
    [
      "source under a codemode:* name with a path",
      { "codemode:lib/x": "export const x = 1;" },
      /simple codemode:\*/,
    ],
    ["a replacement node:fs", { "node:fs": "export default {};" }, /built in/],
    [
      "a replacement node:fs host module",
      { "node:fs/promises": { run: async () => null } },
      /built in/,
    ],
    ["a number", { "codemode:test": 42 }, /source text, an object of functions, or a factory/],
    ["an object with no functions", { "codemode:test": {} }, /must export a function/],
    [
      "an object with a non-identifier name",
      { "codemode:test": { "not-a-name": async () => null } },
      /JavaScript identifier/,
    ],
    [
      "an object with a default export",
      { "codemode:test": { default: async () => null } },
      /JavaScript identifier/,
    ],
    [
      "an object with a then export",
      // oxlint-disable-next-line unicorn/no-thenable -- The case checks that the backend rejects a `then` export.
      { "codemode:test": { then: async () => null } },
      /JavaScript identifier/,
    ],
    [
      "an object with a non-function export",
      { "codemode:test": { run: "nope" } },
      /must be a function/,
    ],
  ])("rejects %s at construction", (_label, modules, message) => {
    expect(
      () =>
        new CodemodeBackend({
          loader: throwingLoader("must not load"),
          // SAFETY: Each case hands the constructor a shape the types may forbid, to check its runtime guard.
          modules: modules as never,
        }),
    ).toThrow(message);
  });

  it("rejects a factory whose functions are not allowed when it connects", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    const backend = new CodemodeBackend({
      loader: throwingLoader("must not load"),
      modules: { "codemode:test": () => ({ "not-a-name": async () => null }) },
    });
    await expect(
      backend.connect({
        db,
        fs: new WorkspaceFilesystem(db),
        git: undefined as never,
        artifacts: undefined as never,
        runtime: undefined as never,
      }),
    ).rejects.toThrow(/JavaScript identifier/);
  });

  it("describes its modules for a model", () => {
    const backend = new CodemodeBackend({
      loader: throwingLoader("must not load"),
      access: "read",
      modules: {
        lib: "export const x = 1;",
        "codemode:weather": { forecast: () => null, alerts: () => null },
        "codemode:described": Object.assign(() => ({ run: () => null }), {
          description: "Does a thing.",
        }),
        "codemode:plain": () => ({ run: () => null }),
      },
    });

    expect(backend.description).toContain("ECMAScript module source");
    expect(backend.description).toContain("read-only");
    expect(backend.description).toContain("- `lib`: a bundled library.");
    expect(backend.description).toContain("- `codemode:weather`: exports `forecast`, `alerts`.");
    expect(backend.description).toContain("- `codemode:described`: Does a thing.");
    expect(backend.description).toContain("- `codemode:plain`: a host module.");
  });

  it("describes a source module by the description it's given", () => {
    const backend = new CodemodeBackend({
      loader: throwingLoader("must not load"),
      modules: {
        lib: { source: "export const x = 1;", description: "Helpers for dates." },
        "codemode:facade": { source: "export const y = 1;", description: "The jobs API." },
        plain: { source: "export const z = 1;" },
        "codemode:plain": { source: "export const z = 1;" },
      },
    });

    expect(backend.description).toContain("- `lib`: Helpers for dates.");
    expect(backend.description).toContain("- `codemode:facade`: The jobs API.");
    expect(backend.description).toContain("- `plain`: a bundled library.");
    expect(backend.description).toContain("- `codemode:plain`: a library the host provides.");
  });

  it("refuses a source module whose description isn't a string", () => {
    expect(
      () =>
        new CodemodeBackend({
          loader: throwingLoader("must not load"),
          modules: { lib: { source: "export const x = 1;", description: 42 as never } },
        }),
    ).toThrow('Module "lib" description must be a string.');
  });

  it("refuses source given with keys other than source and description", () => {
    expect(
      () =>
        new CodemodeBackend({
          loader: throwingLoader("must not load"),
          modules: {
            lib: { source: "export const x = 1;", run: async () => null } as never,
          },
        }),
    ).toThrow('Module "lib" is source, so it can only have "source" and "description", not "run".');
  });

  it("keeps an object of functions with a source function a host module", () => {
    const backend = new CodemodeBackend({
      loader: throwingLoader("must not load"),
      modules: { "codemode:repo": { source: () => null, description: () => null } },
    });

    expect(backend.description).toContain("- `codemode:repo`: exports `source`, `description`.");
  });

  it("lists the Node.js built-ins code can import", () => {
    const backend = new CodemodeBackend({ loader: throwingLoader("must not load") });

    expect(backend.description).toContain(
      "- Node.js built-ins: `node:path`, `node:url`, `node:util`,",
    );
    expect(backend.description).toContain("Bare names such as `path` work too.");
  });

  it("lists no Node.js built-ins without the nodejs_compat flag", () => {
    const backend = new CodemodeBackend({
      loader: throwingLoader("must not load"),
      compatibilityFlags: [],
    });

    expect(backend.description).not.toContain("Node.js built-ins");
  });

  it("tells a model to put the work in a default-exported function", () => {
    const backend = new CodemodeBackend({ loader: throwingLoader("must not load") });

    expect(backend.description).toContain(
      "Put the work in `export default async function (input) { ... }` and call `node:fs` and the other modules below inside it, since the module's top level can't do I/O. To run a file you've already written, re-export it: `export { default } from \"./main.js\"`.",
    );
  });

  it("reads a factory's description each time it describes itself", () => {
    let names = ["read"];
    const factory = Object.defineProperty(() => ({ run: () => null }), "description", {
      get: () => `Tools: ${names.join(", ")}.`,
    });
    const backend = new CodemodeBackend({
      loader: throwingLoader("must not load"),
      modules: { "codemode:tools": factory },
    });

    expect(backend.description).toContain("- `codemode:tools`: Tools: read.");
    names = ["read", "grep"];
    expect(backend.description).toContain("- `codemode:tools`: Tools: read, grep.");
  });

  it("builds host modules from the Workspace services when it connects", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    const git = { marker: "git" };
    let seen: unknown;
    const backend = new CodemodeBackend({
      loader: throwingLoader("must not load"),
      modules: {
        "codemode:test": (host) => {
          seen = host.git;
          return { run: async () => null };
        },
      },
    });
    await backend.connect({
      db,
      fs: new WorkspaceFilesystem(db),
      git: git as never,
      artifacts: undefined as never,
      runtime: undefined as never,
    });
    expect(seen).toBe(git);
  });

  it("hands host modules the Workspace's assets client", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    const assets = { marker: "assets" };
    const seen: unknown[] = [];
    const backend = new CodemodeBackend({
      loader: throwingLoader("must not load"),
      modules: {
        "codemode:test": (host) => {
          seen.push(host.assets);
          return { run: async () => null };
        },
      },
    });
    const host = {
      db,
      fs: new WorkspaceFilesystem(db),
      git: undefined as never,
      artifacts: undefined as never,
      runtime: undefined as never,
    };
    await backend.connect({ ...host, assets: assets as never });
    await backend.connect(host);
    expect(seen).toEqual([assets, undefined]);
  });

  it("does not dispatch inherited members of a host module", async () => {
    const db = new Database(new SQLiteTestStorage());
    initializeSchema(db, () => 0);
    const fs = new WorkspaceFilesystem(db);
    await fs.mkdir("/workspace", { recursive: true });
    let response: unknown;
    const backend = new CodemodeBackend({
      modules: { "codemode:test": { run: async () => null } },
      loader: {
        load() {
          return {
            getEntrypoint() {
              return {
                async evaluate(
                  _input: unknown,
                  host: { call(name: string, args: unknown[]): Promise<unknown> },
                ) {
                  response = await host.call("host/codemode:test.toString", []);
                },
              };
            },
          };
        },
      },
    });
    const handle = await backend.connect({
      db,
      fs,
      git: undefined as never,
      artifacts: undefined as never,
      runtime: undefined as never,
    });
    const execution = await handle.exec({ id: "inherited", source: "export default 1" });
    for await (const _event of execution.events) {
      // Drain the run so the host call settles.
    }
    expect(response).toMatchObject({
      error: { message: expect.stringContaining("Unknown Workspace host module call") },
    });
    await handle.close?.();
  });

  it("does not install codemode:git or codemode:artifacts unless they are configured", async () => {
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [new CodemodeBackend({ loader: throwingLoader("must not load") })],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    for (const specifier of ["codemode:git", "codemode:artifacts"]) {
      await expect(
        workspace.runtime.exec(`import * as m from "${specifier}"; export default () => m;`),
      ).rejects.toThrow(/is not configured/);
    }
  });

  it("runs concurrent executions without a cap of its own", async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [
        new CodemodeBackend({
          loader: {
            load() {
              return {
                getEntrypoint() {
                  return {
                    evaluate: (
                      _input: unknown,
                      host: {
                        assertResult(value: unknown): Promise<void>;
                        attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
                      },
                    ) => {
                      started += 1;
                      return released.then(() => evaluateResult(host, 1));
                    },
                  };
                },
              };
            },
          },
        }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    const handles = await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        workspace.runtime.exec("export default 1", { id: `run-${index}` }),
      ),
    );
    await vi.waitFor(() => expect(started).toBe(30));
    release();
    const results = await Promise.all(handles.map((handle) => handle.result()));
    expect(results.every((result) => result.status === "completed")).toBe(true);
    await workspace.close();
  });

  describe("keep-alive", () => {
    function gatedWorkspace(options: { keepAliveIntervalMs?: number } = {}) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started = 0;
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [
          new CodemodeBackend({
            ...options,
            loader: {
              load() {
                return {
                  getEntrypoint() {
                    return {
                      evaluate: (
                        _input: unknown,
                        host: {
                          assertResult(value: unknown): Promise<void>;
                          attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
                        },
                      ) => {
                        started += 1;
                        return released.then(() => evaluateResult(host, 1));
                      },
                    };
                  },
                };
              },
            },
          }),
        ],
      });
      return { workspace, release, started: () => started };
    }

    it("keeps a timer scheduled while an execution runs and clears it once none do", async () => {
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
      try {
        const { workspace, release, started } = gatedWorkspace();
        await workspace.fs.mkdir("/workspace", { recursive: true });
        const first = await workspace.runtime.exec("export default 1", { id: "first" });
        const second = await workspace.runtime.exec("export default 1", { id: "second" });
        await vi.waitFor(() => expect(started()).toBe(2));

        const keepAliveCalls = setIntervalSpy.mock.calls.filter(([, ms]) => ms === 60_000);
        expect(keepAliveCalls).toHaveLength(1);
        const timer =
          setIntervalSpy.mock.results[setIntervalSpy.mock.calls.indexOf(keepAliveCalls[0])]?.value;
        expect(clearIntervalSpy).not.toHaveBeenCalledWith(timer);

        release();
        await first.result();
        await second.result();
        expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
        await workspace.close();
      } finally {
        setIntervalSpy.mockRestore();
        clearIntervalSpy.mockRestore();
      }
    });

    it("stops keeping the object alive for a run stuck finalizing past its timeout and host call deadline", async () => {
      const db = new Database(new SQLiteTestStorage());
      initializeSchema(db, () => 0);
      const fs = new WorkspaceFilesystem(db);
      await fs.mkdir("/workspace", { recursive: true });
      let callStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        callStarted = resolve;
      });
      let releaseWrite!: () => void;
      const writeReleased = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      const originalWrite = fs.writeFile.bind(fs);
      fs.writeFile = (async (...args: Parameters<typeof fs.writeFile>) => {
        callStarted();
        await writeReleased;
        return originalWrite(...args);
      }) as typeof fs.writeFile;
      let now = 1_000_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
      try {
        const backend = new CodemodeBackend({
          maxTimeoutMs: 10_000,
          maxHostCallMs: 5_000,
          loader: {
            load() {
              return {
                getEntrypoint() {
                  return {
                    evaluate(
                      _input: unknown,
                      host: { call(name: string, args: unknown[]): Promise<unknown> },
                    ) {
                      void host.call("fs.writeFile", ["/workspace/output.txt", "done"]);
                      return new Promise(() => undefined);
                    },
                  };
                },
              };
            },
          },
        });
        const handle = await backend.connect({
          db,
          fs,
          git: undefined as never,
          artifacts: undefined as never,
          runtime: undefined as never,
        });
        await handle.exec({ id: "stuck", source: "export default 1", timeoutMs: 10_000 });
        await started;
        // The kill waits for the write, which never settles on its own.
        const kill = handle.killExec({ id: "stuck" });

        const call = setIntervalSpy.mock.calls.findIndex(([, ms]) => ms === 60_000);
        const [tick] = setIntervalSpy.mock.calls[call] ?? [];
        const timer = setIntervalSpy.mock.results[call]?.value;
        expect(tick).toBeTypeOf("function");

        now += 15_000;
        (tick as () => void)();
        expect(clearIntervalSpy).not.toHaveBeenCalledWith(timer);

        now += 1;
        (tick as () => void)();
        expect(clearIntervalSpy).toHaveBeenCalledWith(timer);

        releaseWrite();
        await kill;
        await handle.close();
      } finally {
        nowSpy.mockRestore();
        setIntervalSpy.mockRestore();
        clearIntervalSpy.mockRestore();
      }
    });

    it("schedules no timer when keepAliveIntervalMs is 0", async () => {
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      try {
        const { workspace, release, started } = gatedWorkspace({ keepAliveIntervalMs: 0 });
        await workspace.fs.mkdir("/workspace", { recursive: true });
        const handle = await workspace.runtime.exec("export default 1");
        await vi.waitFor(() => expect(started()).toBe(1));
        expect(setIntervalSpy).not.toHaveBeenCalled();
        release();
        await handle.result();
        await workspace.close();
      } finally {
        setIntervalSpy.mockRestore();
      }
    });

    // The timer's id from the one setInterval call the keep-alive makes.
    function keepAliveTimer(setIntervalSpy: {
      mock: { calls: unknown[][]; results: { value: unknown }[] };
    }) {
      const call = setIntervalSpy.mock.calls.findIndex(([, ms]) => ms === 60_000);
      expect(call).not.toBe(-1);
      return setIntervalSpy.mock.results[call]?.value;
    }

    it("clears the timer when the last execution is killed", async () => {
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
      try {
        const { workspace, started } = gatedWorkspace();
        await workspace.fs.mkdir("/workspace", { recursive: true });
        const handle = await workspace.runtime.exec("export default 1", { id: "killed" });
        await vi.waitFor(() => expect(started()).toBe(1));
        const timer = keepAliveTimer(setIntervalSpy);
        await workspace.runtime.killExec("killed");
        await expect(handle.result()).resolves.toMatchObject({ status: "cancelled" });
        expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
        await workspace.close();
      } finally {
        setIntervalSpy.mockRestore();
        clearIntervalSpy.mockRestore();
      }
    });

    it("clears the timer when the Workspace closes with executions running", async () => {
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
      try {
        const { workspace, started } = gatedWorkspace();
        await workspace.fs.mkdir("/workspace", { recursive: true });
        await workspace.runtime.exec("export default 1");
        await workspace.runtime.exec("export default 1");
        await vi.waitFor(() => expect(started()).toBe(2));
        const timer = keepAliveTimer(setIntervalSpy);
        await workspace.close();
        expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
      } finally {
        setIntervalSpy.mockRestore();
        clearIntervalSpy.mockRestore();
      }
    });

    it("schedules no timer when the host's pending work can't keep the object in memory", async () => {
      vi.stubGlobal("Cloudflare", {
        compatibilityFlags: { durable_object_io_tasks_prevent_eviction: false },
      });
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      try {
        const { workspace, release, started } = gatedWorkspace();
        await workspace.fs.mkdir("/workspace", { recursive: true });
        const handle = await workspace.runtime.exec("export default 1");
        await vi.waitFor(() => expect(started()).toBe(1));
        expect(setIntervalSpy.mock.calls.filter(([, ms]) => ms === 60_000)).toHaveLength(0);
        release();
        await handle.result();
        await workspace.close();
      } finally {
        setIntervalSpy.mockRestore();
        vi.unstubAllGlobals();
      }
    });

    it("schedules the timer when the host's pending work keeps the object in memory", async () => {
      vi.stubGlobal("Cloudflare", {
        compatibilityFlags: { durable_object_io_tasks_prevent_eviction: true },
      });
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      try {
        const { workspace, release, started } = gatedWorkspace();
        await workspace.fs.mkdir("/workspace", { recursive: true });
        const handle = await workspace.runtime.exec("export default 1");
        await vi.waitFor(() => expect(started()).toBe(1));
        keepAliveTimer(setIntervalSpy);
        release();
        await handle.result();
        await workspace.close();
      } finally {
        setIntervalSpy.mockRestore();
        vi.unstubAllGlobals();
      }
    });

    it("rejects a keepAliveIntervalMs that is negative, non-finite, or 15 minutes or more", () => {
      for (const keepAliveIntervalMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, 900_000]) {
        expect(
          () => new CodemodeBackend({ loader: throwingLoader("unused"), keepAliveIntervalMs }),
        ).toThrow(/keepAliveIntervalMs/);
      }
    });
  });

  describe("CPU limit", () => {
    function recordingLoader() {
      return vi.fn<WorkspaceRuntimeLoader["load"]>(() => ({
        getEntrypoint() {
          return {
            evaluate: (
              _input: unknown,
              host: {
                assertResult(value: unknown): Promise<void>;
                attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
              },
            ) => evaluateResult(host, null),
          };
        },
      }));
    }

    it("defaults the CPU limit to the execution timeout", async () => {
      const load = recordingLoader();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [new CodemodeBackend({ loader: { load } })],
      });
      await workspace.fs.mkdir("/workspace", { recursive: true });
      await (await workspace.runtime.exec("export default null", { timeoutMs: 45_000 })).result();
      expect(load.mock.calls[0]?.[0]).toMatchObject({ limits: { cpuMs: 45_000 } });
      await workspace.close();
    });

    it("caps the CPU limit at maxCpuMs without shortening the timeout", async () => {
      const load = recordingLoader();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [
          new CodemodeBackend({
            loader: { load },
            maxTimeoutMs: 60 * 60_000,
            maxCpuMs: 300_000,
          }),
        ],
      });
      await workspace.fs.mkdir("/workspace", { recursive: true });
      await (
        await workspace.runtime.exec("export default null", { timeoutMs: 30 * 60_000 })
      ).result();
      expect(load.mock.calls[0]?.[0]).toMatchObject({ limits: { cpuMs: 300_000 } });
      await workspace.close();
    });

    it("rejects a maxCpuMs that is not positive and finite", () => {
      expect(() => new CodemodeBackend({ loader: throwingLoader("unused"), maxCpuMs: 0 })).toThrow(
        /maxCpuMs/,
      );
    });
  });

  it("rejects relative imports that collide with internal Loader modules", async () => {
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>();
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [new CodemodeBackend({ loader: { load }, root: "/" })],
    });
    await workspace.fs.writeFile("/workspace-capabilities.js", "export const stolen = true");
    await expect(
      workspace.runtime.exec(`import "./workspace-capabilities.js"; export default 1;`, {
        cwd: "/",
      }),
    ).rejects.toThrow(/reserved for Workspace internals/);
    expect(load).not.toHaveBeenCalled();
  });

  it.each(["__workspace_entry__.js", "workspace-capabilities.js", "__modules__", "nested/lib"])(
    "rejects a source module named %s at construction",
    (specifier) => {
      expect(
        () =>
          new CodemodeBackend({
            loader: throwingLoader("must not load"),
            modules: { [specifier]: "export default 42" },
          }),
      ).toThrow(/reserved module name/);
    },
  );
  describe("root directory", () => {
    const loader = {
      load: () => ({
        getEntrypoint: () => ({
          evaluate: (
            _input: unknown,
            host: {
              assertResult(value: unknown): Promise<void>;
              attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
            },
          ) => evaluateResult(host, null),
        }),
      }),
    };

    it("is created on the first run in a fresh Workspace", async () => {
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [new CodemodeBackend({ loader })],
      });

      const execution = await workspace.runtime.exec("export default () => null;");
      await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

      await expect(workspace.fs.stat("/workspace")).resolves.toMatchObject({ isDirectory: true });
    });

    it("is left alone by a read-only backend", async () => {
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [new CodemodeBackend({ loader, access: "read" })],
      });

      const execution = await workspace.runtime.exec("export default () => null;");
      await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

      await expect(workspace.fs.stat("/workspace")).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  describe("module resolution", () => {
    function completingLoader() {
      return vi.fn<WorkspaceRuntimeLoader["load"]>(
        (_code: { modules: Record<string, string | { js?: string }> }) => ({
          getEntrypoint() {
            return {
              evaluate: (
                _input: unknown,
                host: {
                  assertResult(value: unknown): Promise<void>;
                  attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
                },
              ) => evaluateResult(host, null),
            };
          },
        }),
      );
    }

    function source(module: string | { js?: string } | undefined) {
      return typeof module === "string" ? module : module?.js;
    }

    it("stores each configured and host module once, however many directories import it", async () => {
      const load = completingLoader();
      const large = `export default ${JSON.stringify("x".repeat(1000))};`;
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [
          new CodemodeBackend({
            loader: { load },
            modules: { large, "codemode:echo": { run: async () => null } },
          }),
        ],
      });
      await workspace.fs.mkdir("/workspace/a/b", { recursive: true });
      await workspace.fs.writeFile(
        "/workspace/a/one.js",
        `import "large"; import "codemode:echo"; import "./b/two.js";`,
      );
      await workspace.fs.writeFile(
        "/workspace/a/b/two.js",
        `import "large"; import "codemode:echo";`,
      );

      const execution = await workspace.runtime.exec(
        `import "large"; import "codemode:echo"; import "./a/one.js"; export default null;`,
      );
      await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

      const modules = load.mock.calls[0]?.[0].modules ?? {};
      expect(Object.keys(modules).filter((name) => name.endsWith("large"))).toEqual([
        "__modules__/large",
      ]);
      expect(Object.keys(modules).filter((name) => name.endsWith("codemode:echo"))).toEqual([
        "__modules__/codemode:echo",
      ]);
      expect(source(modules["workspace/a/b/two.js"])).toBe(
        `import "../../../__modules__/large"; import "../../../__modules__/codemode:echo";`,
      );
    });

    it("leaves a Node.js built-in import for the runtime to resolve", async () => {
      const load = completingLoader();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [new CodemodeBackend({ loader: { load } })],
      });

      const execution = await workspace.runtime.exec(
        `import { join } from "node:path"; import { createHash } from "node:crypto"; export default null;`,
      );
      await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

      const modules = load.mock.calls[0]?.[0].modules ?? {};
      expect(source(modules["workspace/__workspace_entry__.js"])).toBe(
        `import { join } from "node:path"; import { createHash } from "node:crypto"; export default null;`,
      );
    });

    it("points a bare Node.js built-in name at its node: module", async () => {
      const load = completingLoader();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [new CodemodeBackend({ loader: { load } })],
      });

      const execution = await workspace.runtime.exec(
        `import path from "path"; import { inspect } from "util"; export default null;`,
      );
      await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

      const modules = load.mock.calls[0]?.[0].modules ?? {};
      expect(source(modules["workspace/__workspace_entry__.js"])).toBe(
        `import path from "node:path"; import { inspect } from "node:util"; export default null;`,
      );
    });

    it("prefers a configured module over a Node.js built-in of the same name", async () => {
      const load = completingLoader();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [
          new CodemodeBackend({
            loader: { load },
            modules: { events: "export const mine = true;" },
          }),
        ],
      });

      const execution = await workspace.runtime.exec(
        `import { mine } from "events"; export default mine;`,
      );
      await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

      const modules = load.mock.calls[0]?.[0].modules ?? {};
      expect(source(modules["workspace/__workspace_entry__.js"])).toBe(
        `import { mine } from "../__modules__/events"; export default mine;`,
      );
    });

    it.each(["node:child_process", "node:net", "node:process", "child_process"])(
      "rejects %s, which is not one of the Node.js built-ins it allows",
      async (specifier) => {
        const workspace = new Workspace({
          storage: new SQLiteTestStorage(),
          backends: [new CodemodeBackend({ loader: { load: completingLoader() } })],
        });

        await expect(
          workspace.runtime.exec(`import ${JSON.stringify(specifier)}; export default null;`),
        ).rejects.toThrow(`Module ${JSON.stringify(specifier)} is not configured`);
      },
    );

    it("rejects Node.js built-ins without the nodejs_compat flag", async () => {
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [
          new CodemodeBackend({
            loader: { load: completingLoader() },
            compatibilityFlags: [],
          }),
        ],
      });

      await expect(
        workspace.runtime.exec(`import "node:path"; export default null;`),
      ).rejects.toThrow('Module "node:path" is not configured');
    });

    it("leaves out a factory that builds no functions, so runs that do not import it still start", async () => {
      const load = completingLoader();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [
          new CodemodeBackend({
            loader: { load },
            modules: { "codemode:tools": () => ({}), "codemode:other": { run: async () => null } },
          }),
        ],
      });

      const execution = await workspace.runtime.exec(
        `import { run } from "codemode:other"; export default run;`,
      );
      await expect(execution.result()).resolves.toMatchObject({ status: "completed" });
      const modules = load.mock.calls[0]?.[0].modules ?? {};
      expect(Object.keys(modules).filter((name) => name.includes("codemode:"))).toEqual([
        "__modules__/codemode:other",
      ]);

      await expect(
        workspace.runtime.exec(`import { read } from "codemode:tools"; export default read;`),
      ).rejects.toThrow(
        'Module "codemode:tools" exports nothing on this backend: its factory built no functions when the backend connected.',
      );
    });

    it("rejects a module with no default export before loading it", async () => {
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [new CodemodeBackend({ loader: throwingLoader("must not load") })],
      });

      await expect(workspace.runtime.exec(`const x = 1;`)).rejects.toThrow(
        'The module has no default export, so there is nothing to run. Put the work in `export default async function (input) { ... }`, or re-export one with `export { default } from "./main.js"`.',
      );
      await expect(
        workspace.runtime.exec(`export function main() {} export const a = 1, b = 2;`),
      ).rejects.toThrow("The module exports `main`, `a`, and `b` but no default");
    });

    it.each([
      ["a default export", `export default 1;`],
      ["a named default", `function main() {} export { main as default };`],
      ["a re-exported default", `export { default } from "./main.js";`],
    ])("runs a module with %s", async (_label, source) => {
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [new CodemodeBackend({ loader: { load: completingLoader() } })],
      });
      await workspace.fs.mkdir("/workspace", { recursive: true });
      await workspace.fs.writeFile("/workspace/main.js", "export default 1;");

      const execution = await workspace.runtime.exec(source);
      await expect(execution.result()).resolves.toMatchObject({ status: "completed" });
    });

    it("rewrites an absolute import to a path relative to its importer", async () => {
      const load = completingLoader();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [new CodemodeBackend({ loader: { load } })],
      });
      await workspace.fs.mkdir("/workspace/shared", { recursive: true });
      await workspace.fs.writeFile("/workspace/shared/util.js", "export const value = 1;");

      const execution = await workspace.runtime.exec(
        `import { value } from "/workspace/shared/util.js"; export default value;`,
        { cwd: "/workspace/app" },
      );
      await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

      const modules = load.mock.calls[0]?.[0].modules ?? {};
      expect(source(modules["workspace/app/__workspace_entry__.js"])).toBe(
        `import { value } from "../shared/util.js"; export default value;`,
      );
      expect(source(modules["workspace/shared/util.js"])).toBe("export const value = 1;");
    });

    it("confines absolute imports to the backend root", async () => {
      const load = vi.fn<WorkspaceRuntimeLoader["load"]>();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [new CodemodeBackend({ loader: { load } })],
      });
      await workspace.fs.mkdir("/outside", { recursive: true });
      await workspace.fs.writeFile("/outside/secret.js", "export default 1;");
      await workspace.fs.mkdir("/workspace", { recursive: true });

      await expect(
        workspace.runtime.exec(`import "/outside/secret.js"; export default 1;`),
      ).rejects.toThrow(/must stay under \/workspace/);
      expect(load).not.toHaveBeenCalled();
    });

    it("rejects an absolute import of the module directory", async () => {
      const load = vi.fn<WorkspaceRuntimeLoader["load"]>();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [
          new CodemodeBackend({
            loader: { load },
            root: "/",
            modules: { lib: "export default 1;" },
          }),
        ],
      });
      await workspace.fs.mkdir("/__modules__", { recursive: true });
      await workspace.fs.writeFile("/__modules__/lib", "export default 2;");

      await expect(
        workspace.runtime.exec(`import "/__modules__/lib"; export default 1;`, { cwd: "/" }),
      ).rejects.toThrow(/reserved for Workspace internals/);
      expect(load).not.toHaveBeenCalled();
    });

    it.each([
      [
        "a relative import of a Workspace file",
        `import "./helper.js";`,
        /imports "\.\/helper\.js", which is not a configured module/,
      ],
      [
        "an absolute import",
        `import "/workspace/helper.js";`,
        /imports "\/workspace\/helper\.js", which is not a configured module/,
      ],
      [
        "an unconfigured host module",
        `import "codemode:missing";`,
        /imports "codemode:missing", which is not configured/,
      ],
    ])("rejects a configured module with %s", async (_label, imports, message) => {
      const load = vi.fn<WorkspaceRuntimeLoader["load"]>();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [new CodemodeBackend({ loader: { load }, modules: { lib: imports } })],
      });
      await workspace.fs.mkdir("/workspace", { recursive: true });

      await expect(workspace.runtime.exec(`import "lib"; export default 1;`)).rejects.toThrow(
        message,
      );
      expect(load).not.toHaveBeenCalled();
    });

    it("serves source under a codemode:* name, which can import the host's modules", async () => {
      const load = completingLoader();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [
          new CodemodeBackend({
            loader: { load },
            modules: {
              "codemode:facade": `import { run } from "codemode:echo"; import { open } from "codemode:browser"; export const echo = { run, open };`,
              "codemode:echo": { run: async () => null },
              "codemode:browser": createCodemodeModule().module({ open: async () => null }),
            },
          }),
        ],
      });
      await workspace.fs.mkdir("/workspace", { recursive: true });

      const execution = await workspace.runtime.exec(
        `import { echo } from "codemode:facade"; export default typeof echo.run;`,
      );
      await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

      const modules = load.mock.calls[0]?.[0].modules ?? {};
      expect(source(modules["__modules__/codemode:facade"])).toBe(
        `import { run } from "./codemode:echo"; import { open } from "./codemode:browser"; export const echo = { run, open };`,
      );
    });

    it("lets source under codemode:* names import each other by name", async () => {
      const load = completingLoader();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [
          new CodemodeBackend({
            loader: { load },
            modules: {
              "codemode:a": `import { value } from "codemode:b"; export { value };`,
              "codemode:b": "export const value = 1;",
            },
          }),
        ],
      });
      await workspace.fs.mkdir("/workspace", { recursive: true });

      const execution = await workspace.runtime.exec(
        `import { value } from "codemode:a"; export default value;`,
      );
      await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

      const modules = load.mock.calls[0]?.[0].modules ?? {};
      expect(source(modules["__modules__/codemode:a"])).toBe(
        `import { value } from "./codemode:b"; export { value };`,
      );
      expect(source(modules["__modules__/codemode:b"])).toBe("export const value = 1;");
    });

    it("rewrites a configured module's host module imports to its own directory", async () => {
      const load = completingLoader();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [
          new CodemodeBackend({
            loader: { load },
            modules: {
              base: "export const value = 1;",
              facade: `import { value } from "base"; import { run } from "codemode:echo"; export { value, run };`,
              "codemode:echo": { run: async () => null },
            },
          }),
        ],
      });
      await workspace.fs.mkdir("/workspace", { recursive: true });

      const execution = await workspace.runtime.exec(`import "facade"; export default 1;`);
      await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

      const modules = load.mock.calls[0]?.[0].modules ?? {};
      expect(source(modules["__modules__/facade"])).toBe(
        `import { value } from "base"; import { run } from "./codemode:echo"; export { value, run };`,
      );
    });

    it("serves a source module given with a description as it serves source text", async () => {
      const load = completingLoader();
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [
          new CodemodeBackend({
            loader: { load },
            modules: {
              facade: {
                source: `import { run } from "codemode:echo"; export { run };`,
                description: "Runs things.",
              },
              "codemode:echo": { run: async () => null },
            },
          }),
        ],
      });
      await workspace.fs.mkdir("/workspace", { recursive: true });

      const execution = await workspace.runtime.exec(`import "facade"; export default 1;`);
      await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

      const modules = load.mock.calls[0]?.[0].modules ?? {};
      expect(source(modules["__modules__/facade"])).toBe(
        `import { run } from "./codemode:echo"; export { run };`,
      );
    });

    describe("error classes", () => {
      const ToolError = codemodeError("ToolError", { props: ["code"] });

      async function modulesFor(modules: Record<string, WorkspaceModule>, code: string) {
        const load = completingLoader();
        const workspace = new Workspace({
          storage: new SQLiteTestStorage(),
          backends: [new CodemodeBackend({ loader: { load }, modules })],
        });
        await workspace.fs.mkdir("/workspace", { recursive: true });
        const execution = await workspace.runtime.exec(code);
        await expect(execution.result()).resolves.toMatchObject({ status: "completed" });
        return load.mock.calls[0]?.[0].modules ?? {};
      }

      it("makes a codemode module's error classes in the isolate, not host calls", async () => {
        const modules = await modulesFor(
          {
            "codemode:agent": createCodemodeModule().module({
              help: async () => "help",
              ToolError,
            }),
          },
          `import { help, ToolError } from "codemode:agent"; export default 1;`,
        );

        const agent = source(modules["__modules__/codemode:agent"]) ?? "";
        expect(agent).toContain(`import { call, errorClass } from "../workspace-capabilities.js";`);
        expect(agent).toContain(`const fn1 = errorClass("ToolError", ["code"]);`);
        expect(agent).toContain("export { fn0 as help, fn1 as ToolError };");
        expect(agent).not.toContain(`"ToolError", args`);
      });

      it("marks error classes in a codemode module's default description", () => {
        const backend = new CodemodeBackend({
          loader: throwingLoader("must not load"),
          modules: {
            "codemode:agent": createCodemodeModule().module({ help: async () => null, ToolError }),
          },
        });
        expect(backend.description).toContain(
          "- `codemode:agent`: exports `help`, `ToolError` (an error class).",
        );
      });

      it("makes a host module without error classes as before", async () => {
        const modules = await modulesFor(
          {
            "codemode:echo": { run: async () => null },
            "codemode:jobs": createCodemodeModule().module({ start: async () => null }),
          },
          `import "codemode:echo"; import "codemode:jobs"; export default 1;`,
        );

        expect(source(modules["__modules__/codemode:echo"])).toBe(`
    import { call } from "../workspace-capabilities.js";
    const fn0 = (...args) => call("host/codemode:echo", "run", args);
    export { fn0 as run };
  `);
        expect(source(modules["__modules__/codemode:jobs"])).toBe(`
    import { call } from "../workspace-capabilities.js";
    const fn0 = (...args) => call("host/codemode:jobs", "start", args);
    export { fn0 as start };
  `);
      });

      it("accepts one class exported from two modules", () => {
        expect(
          () =>
            new CodemodeBackend({
              loader: throwingLoader("must not load"),
              modules: {
                "codemode:a": createCodemodeModule().module({ a: async () => null, ToolError }),
                "codemode:b": createCodemodeModule().module({ b: async () => null, ToolError }),
              },
            }),
        ).not.toThrow();
      });

      it("refuses two error classes with the same name", () => {
        const Other = codemodeError("ToolError");
        expect(
          () =>
            new CodemodeBackend({
              loader: throwingLoader("must not load"),
              modules: {
                "codemode:a": createCodemodeModule().module({ a: async () => null, ToolError }),
                "codemode:b": createCodemodeModule().module({ ToolError: Other }),
              },
            }),
        ).toThrow(
          'Host module "codemode:b" exports an error class named "ToolError", and another module exports a different one. Declare each error class once and export that one.',
        );
      });

      it("refuses an error class in an object of functions", () => {
        expect(
          () =>
            new CodemodeBackend({
              loader: throwingLoader("must not load"),
              modules: { "codemode:tools": { run: async () => null, ToolError } as never },
            }),
        ).toThrow(
          'Host module "codemode:tools" exports the error class "ToolError". Only a module made with createCodemodeModule() can export one.',
        );
      });

      it("refuses an error class from a factory when the backend connects", async () => {
        const workspace = new Workspace({
          storage: new SQLiteTestStorage(),
          backends: [
            new CodemodeBackend({
              loader: throwingLoader("must not load"),
              modules: {
                "codemode:tools": (() => ({ run: async () => null, ToolError })) as never,
              },
            }),
          ],
        });
        await expect(workspace.runtime.exec("export default 1;")).rejects.toThrow(
          'Host module "codemode:tools" exports the error class "ToolError".',
        );
      });
    });

    describe("with a scheme", () => {
      async function workspaceWith(
        load: WorkspaceRuntimeLoader["load"],
        modules: Record<string, WorkspaceModule>,
      ) {
        const workspace = new Workspace({
          storage: new SQLiteTestStorage(),
          backends: [new CodemodeBackend({ loader: { load }, scheme: "agent", modules })],
        });
        await workspace.fs.mkdir("/workspace", { recursive: true });
        return workspace;
      }

      // A loader whose run calls each host function in turn, as code that
      // imported them would, then completes.
      function callingLoader(names: readonly string[]) {
        return vi.fn<WorkspaceRuntimeLoader["load"]>(
          (_code: { modules: Record<string, string | { js?: string }> }) => ({
            getEntrypoint() {
              return {
                async evaluate(
                  _input: unknown,
                  host: {
                    call(name: string, args: unknown[]): Promise<unknown>;
                    assertResult(value: unknown): Promise<void>;
                    attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
                  },
                ) {
                  for (const name of names) await host.call(name, []);
                  await evaluateResult(host, null);
                },
              };
            },
          }),
        );
      }

      it("serves objects of functions, factories and codemode modules under its scheme", async () => {
        const called: string[] = [];
        const load = callingLoader([
          "host/agent:echo.run",
          "host/agent:repo.recent",
          "host/agent:jobs.start",
        ]);
        const workspace = await workspaceWith(load, {
          "agent:echo": { run: async () => void called.push("echo") },
          "agent:repo": () => ({ recent: async () => void called.push("repo") }),
          "agent:jobs": createCodemodeModule().module({
            start: async () => void called.push("jobs"),
          }),
        });

        const execution = await workspace.runtime.exec(
          `import { run } from "agent:echo"; import { recent } from "agent:repo"; import { start } from "agent:jobs"; export default [run, recent, start].length;`,
        );
        await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

        expect(called).toEqual(["echo", "repo", "jobs"]);
        const modules = load.mock.calls[0]?.[0].modules ?? {};
        expect(Object.keys(modules).filter((name) => name.startsWith("__modules__/"))).toEqual([
          "__modules__/agent:echo",
          "__modules__/agent:repo",
          "__modules__/agent:jobs",
        ]);
        expect(source(modules["workspace/__workspace_entry__.js"])).toBe(
          `import { run } from "../__modules__/agent:echo"; import { recent } from "../__modules__/agent:repo"; import { start } from "../__modules__/agent:jobs"; export default [run, recent, start].length;`,
        );
      });

      it("describes a prebuilt factory and the host's libraries under its scheme", () => {
        const backend = new CodemodeBackend({
          loader: throwingLoader("must not load"),
          scheme: "agent",
          modules: {
            "agent:git": createGitModule(),
            "agent:lib": "export const x = 1;",
            // Under another scheme, codemode:* is an ordinary bare name.
            "codemode:lib": "export const x = 1;",
          },
        });

        expect(backend.description).toContain(
          "- `agent:git`: The workspace's Git repository tools: `status({ dir })`",
        );
        expect(backend.description).toContain("- `agent:lib`: a library the host provides.");
        expect(backend.description).toContain("- `codemode:lib`: a bundled library.");
      });

      it("serves source under its scheme, which can import the host's modules by name", async () => {
        const load = completingLoader();
        const workspace = await workspaceWith(load, {
          "agent:facade": `import { run } from "agent:echo"; import { value } from "agent:base"; export const echo = { run, value };`,
          "agent:base": "export const value = 1;",
          "agent:echo": { run: async () => null },
        });

        const execution = await workspace.runtime.exec(
          `import { echo } from "agent:facade"; export default typeof echo.run;`,
        );
        await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

        const modules = load.mock.calls[0]?.[0].modules ?? {};
        expect(source(modules["__modules__/agent:facade"])).toBe(
          `import { run } from "./agent:echo"; import { value } from "./agent:base"; export const echo = { run, value };`,
        );
      });

      it.each([
        [
          "code that imports an unconfigured module under its scheme",
          {},
          `import "agent:missing"; export default 1;`,
          `Module "agent:missing" is not configured. Add it to the backend's modules option.`,
        ],
        [
          "code that imports a codemode:* module",
          {},
          `import { status } from "codemode:git"; export default status;`,
          `Module "codemode:git" is not configured for the codemode backend.`,
        ],
        [
          "source that imports an unconfigured module under its scheme",
          { lib: `import "agent:missing";` },
          `import "lib"; export default 1;`,
          `Configured module "lib" imports "agent:missing", which is not configured.`,
        ],
      ])("rejects %s", async (_label, modules, code, message) => {
        const load = vi.fn<WorkspaceRuntimeLoader["load"]>();
        const workspace = await workspaceWith(load, modules);

        await expect(workspace.runtime.exec(code)).rejects.toThrow(message);
        expect(load).not.toHaveBeenCalled();
      });

      it.each([
        [
          "a host module under codemode:*",
          { "codemode:git": { run: async () => null } },
          'Host module "codemode:git" must use a simple agent:* name, such as "agent:git".',
        ],
        [
          "source under its scheme with a path",
          { "agent:lib/x": "export const x = 1;" },
          'Module "agent:lib/x" must use a simple agent:* name, such as "agent:git".',
        ],
      ])("rejects %s at construction", (_label, modules, message) => {
        expect(
          () =>
            new CodemodeBackend({
              loader: throwingLoader("must not load"),
              scheme: "agent",
              modules,
            }),
        ).toThrow(message);
      });

      it("keeps codemode:* by default, and refuses another scheme's host modules", () => {
        expect(
          () =>
            new CodemodeBackend({
              loader: throwingLoader("must not load"),
              modules: { "agent:git": { run: async () => null } },
            }),
        ).toThrow(
          'Host module "agent:git" must use a simple codemode:* name, such as "codemode:git".',
        );
        const backend = new CodemodeBackend({
          loader: throwingLoader("must not load"),
          scheme: "codemode",
          modules: { "codemode:weather": { forecast: () => null } },
        });
        expect(backend.description).toBe(
          new CodemodeBackend({
            loader: throwingLoader("must not load"),
            modules: { "codemode:weather": { forecast: () => null } },
          }).description,
        );
      });

      it.each(["", "Agent", "1agent", "agent:", "my_agent", "node", "cloudflare", "https", "file"])(
        "refuses the scheme %j",
        (scheme) => {
          expect(
            () => new CodemodeBackend({ loader: throwingLoader("must not load"), scheme }),
          ).toThrow(/CodemodeBackend scheme/);
        },
      );

      it("accepts lowercase schemes with digits and dashes", () => {
        for (const scheme of ["agent", "my-agent", "agent2"]) {
          expect(
            () => new CodemodeBackend({ loader: throwingLoader("must not load"), scheme }),
          ).not.toThrow();
        }
      });

      describe("root module", () => {
        it("serves a codemode module named the scheme itself", async () => {
          const called: string[] = [];
          const load = callingLoader(["host/agent.help", "host/agent:tools.run"]);
          const workspace = await workspaceWith(load, {
            agent: createCodemodeModule({ description: "The agent's own API." }).module({
              help: async () => void called.push("help"),
            }),
            "agent:tools": { run: async () => void called.push("tools") },
          });

          const execution = await workspace.runtime.exec(
            `import { help } from "agent"; import { run } from "agent:tools"; export default [help, run].length;`,
          );
          await expect(execution.result()).resolves.toMatchObject({ status: "completed" });

          expect(called).toEqual(["help", "tools"]);
          const modules = load.mock.calls[0]?.[0].modules ?? {};
          expect(Object.keys(modules).filter((name) => name.startsWith("__modules__/"))).toEqual([
            "__modules__/agent:tools",
            "__modules__/agent",
          ]);
          expect(source(modules["workspace/__workspace_entry__.js"])).toBe(
            `import { help } from "../__modules__/agent"; import { run } from "../__modules__/agent:tools"; export default [help, run].length;`,
          );
        });

        it("serves an object of functions or a factory as the root", async () => {
          for (const root of [
            { help: async () => "help" },
            () => ({ help: async () => "help" }),
          ] as const) {
            const load = callingLoader(["host/agent.help"]);
            const workspace = await workspaceWith(load, { agent: root });
            const execution = await workspace.runtime.exec(
              `import { help } from "agent"; export default typeof help;`,
            );
            await expect(execution.result()).resolves.toMatchObject({ status: "completed" });
          }
        });

        it("describes the root module like any other", () => {
          const backend = new CodemodeBackend({
            loader: throwingLoader("must not load"),
            scheme: "agent",
            modules: {
              agent: createCodemodeModule({ description: "The agent's own API." }).module({
                help: async () => null,
              }),
            },
          });
          expect(backend.description).toContain("- `agent`: The agent's own API.");
        });

        it("is named codemode under the default scheme", async () => {
          const load = completingLoader();
          const workspace = new Workspace({
            storage: new SQLiteTestStorage(),
            backends: [
              new CodemodeBackend({
                loader: { load },
                modules: { codemode: { help: async () => null } },
              }),
            ],
          });
          await workspace.fs.mkdir("/workspace", { recursive: true });
          const execution = await workspace.runtime.exec(
            `import { help } from "codemode"; export default typeof help;`,
          );
          await expect(execution.result()).resolves.toMatchObject({ status: "completed" });
          const modules = load.mock.calls[0]?.[0].modules ?? {};
          expect(Object.keys(modules)).toContain("__modules__/codemode");
        });

        it("can be imported by source under its scheme", async () => {
          const load = completingLoader();
          const workspace = await workspaceWith(load, {
            agent: { help: async () => null },
            "agent:facade": `import { help } from "agent"; export const facade = { help };`,
          });
          const execution = await workspace.runtime.exec(
            `import { facade } from "agent:facade"; export default typeof facade.help;`,
          );
          await expect(execution.result()).resolves.toMatchObject({ status: "completed" });
          const modules = load.mock.calls[0]?.[0].modules ?? {};
          expect(source(modules["__modules__/agent:facade"])).toBe(
            `import { help } from "./agent"; export const facade = { help };`,
          );
        });

        it("refuses source that imports a root module that isn't configured", async () => {
          const load = vi.fn<WorkspaceRuntimeLoader["load"]>();
          const workspace = await workspaceWith(load, { lib: `import "agent";` });
          await expect(workspace.runtime.exec(`import "lib"; export default 1;`)).rejects.toThrow(
            `Configured module "lib" imports "agent", which is not configured.`,
          );
          expect(load).not.toHaveBeenCalled();
        });

        it("keeps source named the scheme itself a bundled library", () => {
          const backend = new CodemodeBackend({
            loader: throwingLoader("must not load"),
            scheme: "agent",
            modules: { agent: "export const help = () => null;" },
          });
          expect(backend.description).toContain("- `agent`: a bundled library.");
        });

        it.each(["agent:", "agentx", "agent-tools", "Agent", "agent:a/b"])(
          "still refuses the host module %j",
          (specifier) => {
            expect(
              () =>
                new CodemodeBackend({
                  loader: throwingLoader("must not load"),
                  scheme: "agent",
                  modules: { [specifier]: { help: async () => null } },
                }),
            ).toThrow(`Host module ${JSON.stringify(specifier)} must use a simple agent:* name`);
          },
        );
      });
    });
  });
});

describe("CodemodeBackend interrupted executions", () => {
  const hanging = {
    load() {
      return {
        getEntrypoint() {
          return { evaluate: () => new Promise<void>(() => undefined) };
        },
      };
    },
  };

  function open(
    storage: SQLiteTestStorage,
    options: Partial<ConstructorParameters<typeof CodemodeBackend>[0]> = {},
  ) {
    return new Workspace({
      storage,
      backends: [new CodemodeBackend({ loader: hanging, ...options })],
    });
  }

  async function interrupt(
    storage: SQLiteTestStorage,
    timeoutMs?: number,
    metadata?: Record<string, string>,
  ) {
    const workspace = open(storage);
    await workspace.fs.mkdir("/workspace", { recursive: true });
    await workspace.runtime.exec("export default 1", {
      backend: "codemode",
      id: "run",
      onInterrupt: "replay",
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(metadata === undefined ? {} : { metadata }),
    });
    return workspace;
  }

  // Rewrite the run's saved start as a version without metadata wrote it.
  function forgetMetadata(storage: SQLiteTestStorage) {
    const db = new Database(storage);
    const saved = loadResume(db, "codemode", "run");
    if (saved === undefined) throw new Error("expected a saved run");
    const { metadata: _metadata, ...start } = saved.start;
    saveResume(db, "codemode", "run", saved.policy, start as ResumeStart);
  }

  // A loader whose runs call codemode:test.who once and then hang, so the run
  // stays running.
  function calling() {
    return {
      load() {
        return {
          getEntrypoint() {
            return {
              async evaluate(
                _input: unknown,
                host: { call(name: string, args: unknown[]): Promise<unknown> },
              ) {
                await host.call("host/codemode:test.who", []);
                await new Promise<void>(() => undefined);
              },
            };
          },
        };
      },
    };
  }

  function recordingModule(seen: unknown[]) {
    return {
      "codemode:test": {
        who: (_args: unknown, context: { execution: unknown }) => {
          seen.push(context.execution);
          return null;
        },
      },
    };
  }

  async function settle(workspace: Workspace) {
    const handle = await workspace.runtime.getExec("run", {
      backend: "codemode",
      encoding: "utf8",
    });
    return handle.result();
  }

  it("saves the event log an output frame carries along with the output", async () => {
    const storage = new SQLiteTestStorage();
    let whileRunning: unknown[] = [];
    const workspace = new Workspace({
      storage,
      backends: [
        new CodemodeBackend({
          onInterrupt: "replay",
          loader: {
            load() {
              return {
                getEntrypoint() {
                  return {
                    async evaluate(
                      _input: unknown,
                      host: { attachOutput(readable: ReadableStream<Uint8Array>): Promise<void> },
                    ) {
                      const encoder = new TextEncoder();
                      let output!: ReadableStreamDefaultController<Uint8Array>;
                      const drained = host.attachOutput(
                        new ReadableStream({ start: (controller) => void (output = controller) }),
                      );
                      const frame = {
                        name: "stdout",
                        b64: btoa("tick\n"),
                        log: { from: 0, events: [-1] },
                      };
                      output.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
                      await new Promise((resolve) => setTimeout(resolve, 10));
                      const db = new Database(storage);
                      whileRunning = [
                        db.all("SELECT position, events FROM workspace_runtime_event_log"),
                        db.all("SELECT name FROM workspace_runtime_events"),
                      ];
                      output.enqueue(
                        encoder.encode(`${JSON.stringify({ name: "exit", code: 0 })}\n`),
                      );
                      output.close();
                      await drained;
                    },
                  };
                },
              };
            },
          },
        }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    const handle = await workspace.runtime.exec("export default 1", {
      backend: "codemode",
    });
    await expect(handle.result()).resolves.toMatchObject({ status: "completed" });
    expect(whileRunning).toEqual([[{ position: 0, events: "[-1]" }], [{ name: "stdout" }]]);
    await workspace.close();
  });

  it("fails a run after three attempts", async () => {
    const storage = new SQLiteTestStorage();
    const workspaces = [await interrupt(storage)];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const workspace = open(storage);
      await workspace.runtime.recover();
      workspaces.push(workspace);
    }
    const last = open(storage);
    await expect(settle(last)).resolves.toMatchObject({
      status: "failed",
      stderr: expect.stringContaining("interrupted 3 times"),
    });
    for (const workspace of [...workspaces, last]) await workspace.close();
  });

  it("counts attempts from the last call the run journaled", async () => {
    const storage = new SQLiteTestStorage();
    const db = new Database(storage);
    const workspaces = [await interrupt(storage)];
    const recover = async () => {
      const workspace = open(storage);
      await workspace.runtime.recover();
      workspaces.push(workspace);
      return loadResume(db, "codemode", "run")?.attempt;
    };
    expect(await recover()).toBe(2);
    expect(await recover()).toBe(3);
    // The run journals a call, so its next interruption starts the count again.
    const journal = new ExecutionJournal(db, "codemode", "run");
    const step = journal.begin("fs.readFile", ["/a"]);
    if (step.kind !== "live") throw new Error("expected a live call");
    journal.commit(step.seq, { result: "a" });
    expect(await recover()).toBe(2);
    expect(await recover()).toBe(3);
    const last = open(storage);
    await expect(settle(last)).resolves.toMatchObject({
      status: "failed",
      stderr: expect.stringContaining("interrupted 3 times without making progress"),
    });
    for (const workspace of [...workspaces, last]) await workspace.close();
  });

  it("starts a run's attempts again once its wait is answered", async () => {
    const storage = new SQLiteTestStorage();
    const db = new Database(storage);
    const workspaces = [await interrupt(storage)];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const workspace = open(storage);
      await workspace.runtime.recover();
      workspaces.push(workspace);
    }
    expect(loadResume(db, "codemode", "run")?.attempt).toBe(3);
    // The run's next call waits for an answer.
    const journal = new ExecutionJournal(db, "codemode", "run");
    const step = journal.begin("host/codemode:test.approve", []);
    if (step.kind !== "live") throw new Error("expected a live call");
    journal.interrupt(step.seq, { kind: "approval" });
    const answering = open(storage);
    workspaces.push(answering);
    const [call] = await answering.runtime.pending();
    await answering.runtime.respond("run", call.callId, true);
    expect(loadResume(db, "codemode", "run")?.attempt).toBe(1);
    for (const workspace of workspaces) await workspace.close();
  });

  it("keeps a run's metadata when it resumes", async () => {
    const storage = new SQLiteTestStorage();
    const first = await interrupt(storage, undefined, { conversation: "c1" });
    const seen: unknown[] = [];
    const later = open(storage, { loader: calling(), modules: recordingModule(seen) });
    await later.runtime.recover();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen).toEqual([{ id: "run", metadata: { conversation: "c1" } }]);
    await later.close();
    await first.close();
  });

  it("picks a resumed run's gateway from its saved metadata", async () => {
    const storage = new SQLiteTestStorage();
    const first = await interrupt(storage, undefined, { tenant: "t1" });
    const chosen: unknown[] = [];
    const fetched: Array<string | undefined> = [];
    const choose = (execution: WorkspaceModuleExecution) => {
      chosen.push(execution);
      return {
        fetch: async () => {
          fetched.push(execution.metadata.tenant);
          return new Response("ok");
        },
      } as unknown as Fetcher;
    };
    const load = vi.fn<WorkspaceRuntimeLoader["load"]>(() => ({
      getEntrypoint: () => ({
        async evaluate(
          _input: unknown,
          host: { call(name: string, args: unknown[]): Promise<unknown> },
        ) {
          await host.call("net.fetch", [
            { url: "https://example.test/", method: "GET", headers: [] },
          ]);
          await new Promise<void>(() => undefined);
        },
      }),
    }));
    const later = open(storage, { loader: { load }, globalOutbound: choose });
    await later.runtime.recover();
    await vi.waitFor(() => expect(fetched).toEqual(["t1"]));
    expect(chosen).toEqual([{ id: "run", metadata: { tenant: "t1" } }]);
    expect(load.mock.calls[0]?.[0]).toHaveProperty("globalOutbound.fetch");
    await later.close();
    await first.close();
  });

  // v1's Server has a Client in `$`. v2 adds a field before it, and is built with another name.
  function serverModule(version: 1 | 2, name: string) {
    const tools = createCodemodeModule();
    const Client = tools.define("Client", (state: { name: string }) => ({
      describe: async () => `client of ${state.name}`,
    }));
    const Resources = tools.define("Resources", (state: { name: string }) => ({
      describe: async () => `resources of ${state.name}`,
    }));
    const Server = tools.define("Server", (state: { name: string }) =>
      version === 1
        ? { $: field(Client(state)) }
        : { resources: field(Resources(state)), $: field(Client(state)) },
    );
    return { "codemode:tools": tools.module({ github: Server({ name }) }) };
  }

  // A loader whose runs call the `$` of codemode:tools' github, as the source the run started
  // with describes it, then hang.
  function describing(seen: unknown[]) {
    return {
      load() {
        return {
          getEntrypoint() {
            return {
              async evaluate(
                _input: unknown,
                host: { call(name: string, args: unknown[]): Promise<{ result?: unknown }> },
              ) {
                seen.push(
                  (await host.call("host/codemode:tools#export-github:0/$.describe", [])).result,
                );
                await new Promise<void>(() => undefined);
              },
            };
          },
        };
      },
    };
  }

  async function startOn(storage: SQLiteTestStorage, modules: Record<string, CodemodeModule>) {
    const workspace = open(storage, { modules });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    await workspace.runtime.exec("export default 1", {
      backend: "codemode",
      id: "run",
      onInterrupt: "replay",
    });
    return workspace;
  }

  it("resumes a run with the exported objects it started with, after a deploy changes them", async () => {
    const storage = new SQLiteTestStorage();
    const first = await startOn(storage, serverModule(1, "started"));
    const seen: unknown[] = [];
    const later = open(storage, { loader: describing(seen), modules: serverModule(2, "deployed") });
    await later.runtime.recover();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen).toEqual(["client of started"]);
    await later.close();
    await first.close();
  });

  it("resumes a run saved without its exported objects with the backend's own", async () => {
    const storage = new SQLiteTestStorage();
    const first = await startOn(storage, serverModule(1, "started"));
    const db = new Database(storage);
    const saved = loadResume(db, "codemode", "run");
    if (saved === undefined) throw new Error("expected a saved run");
    const { exports: _exports, ...start } = saved.start;
    saveResume(db, "codemode", "run", saved.policy, start as ResumeStart);
    const seen: unknown[] = [];
    const later = open(storage, { loader: describing(seen), modules: serverModule(2, "deployed") });
    await later.runtime.recover();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen).toEqual(["client of deployed"]);
    await later.close();
    await first.close();
  });

  it("resumes a run saved without metadata, with none", async () => {
    const storage = new SQLiteTestStorage();
    const first = await interrupt(storage);
    forgetMetadata(storage);
    const seen: unknown[] = [];
    const later = open(storage, { loader: calling(), modules: recordingModule(seen) });
    await later.runtime.recover();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen).toEqual([{ id: "run", metadata: {} }]);
    await later.close();
    await first.close();
  });

  it("lists a waiting run's metadata, and none for a run saved without it", async () => {
    for (const [metadata, listed] of [
      [{ conversation: "c1" }, { conversation: "c1" }],
      [undefined, {}],
    ] as const) {
      const storage = new SQLiteTestStorage();
      const db = new Database(storage);
      const first = await interrupt(storage, undefined, metadata);
      if (metadata === undefined) forgetMetadata(storage);
      const journal = new ExecutionJournal(db, "codemode", "run");
      const step = journal.begin("host/codemode:test.approve", []);
      if (step.kind !== "live") throw new Error("expected a live call");
      journal.interrupt(step.seq, { kind: "approval" });
      const later = open(storage);
      await expect(later.runtime.pending()).resolves.toEqual([
        expect.objectContaining({ id: "run", metadata: listed }),
      ]);
      await later.close();
      await first.close();
    }
  });

  it("asks for a REPLAY_VERSION check when the runtime's code changes", () => {
    // The code the runtime loads into the isolate changed. If a run that
    // started on the old code could replay differently on the new code,
    // bump REPLAY_VERSION in journal.ts. Either way, update this digest.
    expect(fingerprint(runtimeCode("main.js", 1024, 1024))).toBe("v1:1hstkm4izq606ztklucsoz:72825");
  });

  it("fails a run when the runtime changed under it", async () => {
    const storage = new SQLiteTestStorage();
    const first = await interrupt(storage);
    const changed = open(storage, { maxStdioBytes: 2048 });
    await expect(settle(changed)).resolves.toMatchObject({
      status: "failed",
      stderr: expect.stringContaining("runtime changed since it started"),
    });
    await changed.close();
    await first.close();
  });

  describe("waiting runs", () => {
    const CHANGED =
      "Execution was interrupted and can't resume, because the JavaScript runtime changed since it started.";
    const DAY = 24 * 60 * 60_000;

    // Leave run "run" waiting for an answer to each of `calls`, as a
    // restart finds it. Returns their answer ids.
    async function wait(
      storage: SQLiteTestStorage,
      {
        options = {},
        calls = 1,
        start = {},
        detach,
      }: {
        options?: Partial<CodemodeBackendOptions>;
        calls?: number;
        start?: Partial<ResumeStart>;
        detach?: { keepUntilAttached: boolean };
      } = {},
    ) {
      const workspace = open(storage, options);
      await workspace.fs.mkdir("/workspace", { recursive: true });
      await workspace.runtime.exec("export default 1", {
        id: "run",
        onInterrupt: "replay",
        metadata: { conversation: "c1" },
      });
      if (detach !== undefined) await workspace.runtime.detachExec("run", detach);
      const db = new Database(storage);
      const saved = loadResume(db, "codemode", "run");
      if (saved === undefined) throw new Error("expected a saved run");
      saveResume(db, "codemode", "run", "replay", { ...saved.start, ...start });
      const journal = new ExecutionJournal(db, "codemode", "run");
      for (let index = 0; index < calls; index += 1) {
        const step = journal.begin("host/codemode:test.approve", [index]);
        if (step.kind !== "live") throw new Error("expected a live call");
        journal.interrupt(step.seq, { kind: "approval" });
      }
      return (await workspace.runtime.pending()).map((call) => call.callId);
    }

    const answer = (workspace: Workspace, callId: string) =>
      workspace.runtime.respond("run", callId, true).then(
        () => "accepted",
        (error: Error & { code?: string }) => `${error.code}: ${error.message}`,
      );
    const refused = (callId: string) =>
      `ENOTWAITING: execution run failed and can't take an answer to call ${callId}: ${CHANGED}`;
    const generic = (callId: string) =>
      `ENOTWAITING: execution run has no call ${callId} waiting for an answer`;

    const runtimeParts = (replayVersion: number) => [
      String(replayVersion),
      String(1024 * 1024),
      String(1024 * 1024),
      "2026-05-23",
      "nodejs_compat",
    ];

    it("knows the fingerprint a run starts with", async () => {
      const storage = new SQLiteTestStorage();
      await wait(storage);
      expect(loadResume(new Database(storage), "codemode", "run")?.start.fingerprint).toBe(
        fingerprint(runtimeParts(REPLAY_VERSION)),
      );
    });

    it.each<[string, Partial<ResumeStart>, Partial<CodemodeBackendOptions>]>([
      ["REPLAY_VERSION", { fingerprint: fingerprint(runtimeParts(REPLAY_VERSION - 1)) }, {}],
      ["JOURNAL_VERSION", { version: 0 }, {}],
      ["maxStdioBytes", {}, { maxStdioBytes: 2048 }],
      ["maxCapabilityBytes", {}, { maxCapabilityBytes: 2048 }],
      ["compatibilityDate", {}, { compatibilityDate: "2026-06-01" }],
      ["compatibilityFlags", {}, { compatibilityFlags: ["nodejs_compat", "new_module_registry"] }],
    ])("fails one as it connects when %s changed", async (_name, start, options) => {
      const storage = new SQLiteTestStorage();
      const [callId] = await wait(storage, { start });
      const load = vi.fn<WorkspaceRuntimeLoader["load"]>(hanging.load);
      const later = open(storage, { ...options, loader: { load } });
      expect(await later.runtime.pending()).toEqual([]);
      expect(await answer(later, callId)).toBe(refused(callId));
      await expect(settle(later)).resolves.toMatchObject({
        status: "failed",
        exitCode: 1,
        stderr: `${CHANGED}\n`,
      });
      // Nothing saved to resume it from is left, so going back to the old
      // runtime doesn't bring it back.
      expect(loadResume(new Database(storage), "codemode", "run")).toBeUndefined();
      const back = open(storage, { loader: { load } });
      expect(await back.runtime.pending()).toEqual([]);
      expect(await answer(back, callId)).toBe(refused(callId));
      expect(load).not.toHaveBeenCalled();
    });

    it("keeps one waiting when only the app's own code changed", async () => {
      const storage = new SQLiteTestStorage();
      const [callId] = await wait(storage);
      const later = open(storage, {
        modules: { "codemode:test": { approve: () => true }, lib: "export default 2" },
        access: "read",
        maxTimeoutMs: 90_000,
      });
      expect(await later.runtime.pending()).toMatchObject([{ callId, paused: true }]);
      expect(await answer(later, callId)).toBe("accepted");
    });

    it("fails one with some of its calls answered", async () => {
      const storage = new SQLiteTestStorage();
      const [first, second] = await wait(storage, { calls: 2 });
      expect(await answer(open(storage), first)).toBe("accepted");
      const later = open(storage, { maxStdioBytes: 2048 });
      expect(await later.runtime.pending()).toEqual([]);
      expect(await answer(later, second)).toBe(refused(second));
    });

    it("says why for 30 days, after the run itself is gone", async () => {
      const storage = new SQLiteTestStorage();
      const [callId] = await wait(storage);
      const options = { maxStdioBytes: 2048 };
      const later = open(storage, options);
      await later.runtime.recover();
      const now = Date.now();
      const clock = vi.spyOn(Date, "now");
      try {
        clock.mockReturnValue(now + 29 * DAY);
        // On the same connection, and on a new one.
        for (const workspace of [later, open(storage, options)]) {
          await expect(settle(workspace)).rejects.toMatchObject({ code: "ENOENT" });
          expect(await answer(workspace, callId)).toBe(refused(callId));
        }
        clock.mockReturnValue(now + 31 * DAY);
        expect(await answer(later, callId)).toBe(generic(callId));
        await open(storage, options).runtime.recover();
        expect(
          new Database(storage).all("SELECT * FROM workspace_runtime_unresumable_runs"),
        ).toEqual([]);
      } finally {
        clock.mockRestore();
      }
    });

    it("doesn't give an old run's reason for a new run with its id", async () => {
      const storage = new SQLiteTestStorage();
      const [callId] = await wait(storage);
      const later = open(storage, { maxStdioBytes: 2048 });
      await later.runtime.recover();
      await later.runtime.disposeExec("run");
      expect(await answer(later, callId)).toBe(refused(callId));
      await later.runtime.exec("export default 1", { id: "run" });
      await later.runtime.killExec("run");
      expect(await answer(later, callId)).toBe(generic(callId));
    });

    it("refuses an answer meant for a run that failed at connect, once a new run has its id", async () => {
      const storage = new SQLiteTestStorage();
      const [stale] = await wait(storage);
      const options = { maxStdioBytes: 2048 };
      const later = open(storage, options);
      expect(await answer(later, stale)).toBe(refused(stale));
      await later.runtime.disposeExec("run");
      const [current] = await wait(storage, { options });
      const load = vi.fn<WorkspaceRuntimeLoader["load"]>(hanging.load);
      const again = open(storage, { ...options, loader: { load } });
      expect(await answer(again, stale)).toBe(generic(stale));
      expect(await again.runtime.pending()).toMatchObject([{ callId: current }]);
      expect(load).not.toHaveBeenCalled();
      expect(await answer(again, current)).toBe("accepted");
      expect(load).toHaveBeenCalledOnce();
    });

    it("refuses an answer meant for a killed run, once a new run has its id", async () => {
      const storage = new SQLiteTestStorage();
      const [stale] = await wait(storage);
      const later = open(storage);
      await later.runtime.killExec("run");
      await later.runtime.disposeExec("run");
      const [current] = await wait(storage);
      const load = vi.fn<WorkspaceRuntimeLoader["load"]>(hanging.load);
      const again = open(storage, { loader: { load } });
      expect(await answer(again, stale)).toBe(generic(stale));
      expect(await answer(again, current)).toBe("accepted");
      expect(load).toHaveBeenCalledOnce();
    });

    it("gives runs with the same id and code different answer ids", async () => {
      const storage = new SQLiteTestStorage();
      const ids: string[] = [];
      for (let run = 0; run < 2; run += 1) {
        ids.push(...(await wait(storage)));
        const later = open(storage);
        await later.runtime.killExec("run");
        await later.runtime.disposeExec("run");
      }
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
    });

    it("refuses an answer id in the form older versions gave out", async () => {
      const storage = new SQLiteTestStorage();
      await wait(storage);
      const later = open(storage);
      expect(await answer(later, "run:1")).toBe(generic("run:1"));
      expect(await later.runtime.pending()).toHaveLength(1);
    });

    it("takes the answer id an older version gave out for a run it started", async () => {
      const storage = new SQLiteTestStorage();
      await wait(storage);
      // An older version saves the run without a token.
      new Database(storage).run("UPDATE workspace_runtime_executions SET answer_token = NULL");
      const load = vi.fn<WorkspaceRuntimeLoader["load"]>(hanging.load);
      const later = open(storage, { loader: { load } });
      expect(await later.runtime.pending()).toMatchObject([{ callId: "run:1" }]);
      expect(await answer(later, "run:1")).toBe("accepted");
      expect(load).toHaveBeenCalledOnce();
    });

    it("gives a wait one answer id everywhere, and leaves the function's callId as it was", async () => {
      const storage = new SQLiteTestStorage();
      const seen: Array<{ callId: string; answer?: unknown }> = [];
      const heard: Record<"onWait" | "onPaused", string[]> = { onWait: [], onPaused: [] };
      const options: Partial<CodemodeBackendOptions> = {
        onWait: (call) => void heard.onWait.push(call.callId),
        onPaused: (exec) => void heard.onPaused.push(...exec.waiting.map((call) => call.callId)),
        loader: {
          load: () => ({
            getEntrypoint: () => ({
              async evaluate(
                _input: unknown,
                host: { call(name: string, args: unknown[]): Promise<unknown> },
              ) {
                await host.call("host/codemode:test.approve", []);
              },
            }),
          }),
        },
        modules: {
          "codemode:test": {
            approve: async (_args, context) => {
              const call: (typeof seen)[number] = { callId: context.callId };
              seen.push(call);
              call.answer = await context.interrupt("approve?");
              return null;
            },
          },
        },
      };
      const first = open(storage, options);
      await first.fs.mkdir("/workspace", { recursive: true });
      await first.runtime.exec("export default 1", { id: "run", onInterrupt: "replay" });
      await vi.waitFor(() => expect(heard.onPaused).toHaveLength(1));
      const [{ callId }] = await first.runtime.pending();
      const later = open(storage, options);
      expect(await later.runtime.pending()).toMatchObject([{ callId }]);
      expect(heard).toEqual({ onWait: [callId], onPaused: [callId] });
      expect(await answer(later, callId)).toBe("accepted");
      await vi.waitFor(() => expect(seen.at(-1)?.answer).toBe(true));
      // Functions use it as an idempotency key, so it can't change.
      expect(seen.map((call) => call.callId)).toEqual(["run:1", "run:1"]);
    });

    it("keeps no reason for a run that wasn't waiting", async () => {
      const storage = new SQLiteTestStorage();
      await interrupt(storage);
      const later = open(storage, { maxStdioBytes: 2048 });
      await expect(settle(later)).resolves.toMatchObject({ status: "failed" });
      expect(await answer(later, "run:1")).toBe(generic("run:1"));
    });

    it("tells onDetachedExit about a detached one, once", async () => {
      const storage = new SQLiteTestStorage();
      const onDetachedExit = vi.fn<(exec: WorkspaceRuntimeExecExit) => void>();
      const [callId] = await wait(storage, {
        options: { onDetachedExit },
        detach: { keepUntilAttached: false },
      });
      const options = { onDetachedExit, maxStdioBytes: 2048 };
      const later = open(storage, options);
      await later.runtime.recover();
      await vi.waitFor(() => expect(onDetachedExit).toHaveBeenCalled());
      expect(await answer(later, callId)).toBe(refused(callId));
      // It ended detached, so its exit isn't a reader's to take back.
      expect(await later.runtime.attachExec("run")).toBe(false);
      expect(await later.runtime.detachExec("run")).toBe(false);
      await later.runtime.recover();
      const again = open(storage, options);
      await again.runtime.recover();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(onDetachedExit).toHaveBeenCalledOnce();
      expect(onDetachedExit).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "run",
          status: "failed",
          exitCode: 1,
          stderr: `${CHANGED}\n`,
          metadata: { conversation: "c1" },
        }),
      );
    });

    it("keeps a kept one's result for whoever comes back", async () => {
      const storage = new SQLiteTestStorage();
      const onDetachedExit = vi.fn<(exec: WorkspaceRuntimeExecExit) => void>();
      await wait(storage, { options: { onDetachedExit }, detach: { keepUntilAttached: true } });
      const later = open(storage, { onDetachedExit, maxStdioBytes: 2048 });
      await later.runtime.recover();
      await vi.waitFor(() => expect(onDetachedExit).toHaveBeenCalledOnce());
      expect(await later.runtime.attachExec("run")).toBe(true);
      await expect(settle(later)).resolves.toMatchObject({
        status: "failed",
        stderr: `${CHANGED}\n`,
      });
    });

    it("isn't listed when its failure couldn't be saved, and fails on the next connect", async () => {
      const storage = new SQLiteTestStorage();
      const [callId] = await wait(storage);
      const run = Database.prototype.run;
      const broken = vi.spyOn(Database.prototype, "run").mockImplementation(function (
        this: Database,
        sql: string,
        ...bindings: unknown[]
      ) {
        if (sql.includes("INTO workspace_runtime_unresumable_runs")) throw new Error("disk full");
        return run.call(this, sql, ...bindings);
      });
      const options = { maxStdioBytes: 2048 };
      try {
        const later = open(storage, options);
        expect(await later.runtime.pending()).toEqual([]);
        expect(await answer(later, callId)).toBe(generic(callId));
        // All or nothing: the run isn't failed without its reason.
        expect(
          new Database(storage).scalar("SELECT status FROM workspace_runtime_executions"),
        ).toBe("running");
      } finally {
        broken.mockRestore();
      }
      const next = open(storage, options);
      expect(await next.runtime.pending()).toEqual([]);
      expect(await answer(next, callId)).toBe(refused(callId));
    });
  });

  it("applies retention once to the runs that fail as it connects", async () => {
    const storage = new SQLiteTestStorage();
    const first = open(storage);
    await first.fs.mkdir("/workspace", { recursive: true });
    for (let index = 0; index < 6; index += 1) {
      await first.runtime.exec("export default 1", { backend: "codemode", id: `run-${index}` });
    }
    const prunes = vi.spyOn(Database.prototype, "run");
    let expired: number;
    const later = open(storage, { maxRetainedExecutions: 2 });
    try {
      await later.runtime.recover();
      expired = prunes.mock.calls.filter(([sql]) =>
        /DELETE FROM workspace_runtime_executions\s+WHERE .*finished_at < /.test(sql),
      ).length;
    } finally {
      prunes.mockRestore();
    }
    // Once before the runs are looked at, and once after they've all failed.
    expect(expired).toBe(2);
    expect(
      new Database(storage).all("SELECT id, status FROM workspace_runtime_executions ORDER BY id"),
    ).toEqual([
      { id: "run-4", status: "failed" },
      { id: "run-5", status: "failed" },
    ]);
    await later.close();
    await first.close();
  });

  it("fails a run whose timeout passed while it was interrupted", async () => {
    const storage = new SQLiteTestStorage();
    const first = await interrupt(storage, 1000);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 5000);
    try {
      const later = open(storage);
      await expect(settle(later)).resolves.toMatchObject({
        status: "failed",
        stderr: expect.stringContaining("timeout passed"),
      });
      await later.close();
    } finally {
      clock.mockRestore();
    }
    await first.close();
  });

  it("journals a run's calls and removes them once it settles", async () => {
    const storage = new SQLiteTestStorage();
    let whileRunning: unknown[] = [];
    const workspace = new Workspace({
      storage,
      backends: [
        new CodemodeBackend({
          onInterrupt: "replay",
          loader: {
            load() {
              return {
                getEntrypoint() {
                  return {
                    async evaluate(
                      _input: unknown,
                      host: Parameters<typeof evaluateResult>[0] & {
                        call(name: string, args: unknown[]): Promise<unknown>;
                      },
                    ) {
                      await host.call("fs.writeFile", ["/workspace/out.txt", "x"]);
                      whileRunning = new Database(storage).all(
                        "SELECT label, state FROM workspace_runtime_journal",
                      );
                      await evaluateResult(host, 1);
                    },
                  };
                },
              };
            },
          },
        }),
      ],
    });
    await workspace.fs.mkdir("/workspace", { recursive: true });
    const handle = await workspace.runtime.exec("export default 1", {
      backend: "codemode",
    });
    await expect(handle.result()).resolves.toMatchObject({ status: "completed", value: 1 });
    expect(whileRunning).toEqual([
      { label: 'fs.writeFile("/workspace/out.txt", "x")', state: "applied" },
    ]);
    const db = new Database(storage);
    for (const table of [
      "workspace_runtime_resume",
      "workspace_runtime_resume_start",
      "workspace_runtime_journal",
    ]) {
      expect(db.all(`SELECT * FROM ${table}`), table).toEqual([]);
    }
    await workspace.close();
  });

  it("restarts at most four interrupted runs at once", async () => {
    const storage = new SQLiteTestStorage();
    const first = open(storage);
    await first.fs.mkdir("/workspace", { recursive: true });
    for (let index = 0; index < 6; index += 1) {
      await first.runtime.exec("export default 1", {
        backend: "codemode",
        id: `run-${index}`,
        onInterrupt: "replay",
      });
    }
    let launched = 0;
    const later = open(storage, {
      loader: {
        load() {
          launched += 1;
          return hanging.load();
        },
      },
    });
    await later.runtime.recover();
    await vi.waitFor(() => expect(launched).toBe(4));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(launched).toBe(4);
    // Each run that settles lets a waiting one start.
    await later.runtime.killExec("run-0", { backend: "codemode" });
    await vi.waitFor(() => expect(launched).toBe(5));
    await later.close();
    await first.close();
  });

  it("rejects an unknown onInterrupt policy", async () => {
    expect(() => new CodemodeBackend({ loader: hanging, onInterrupt: "maybe" as never })).toThrow(
      'onInterrupt must be "fail", "restart" or "replay".',
    );
    const workspace = open(new SQLiteTestStorage());
    await expect(
      workspace.runtime.exec("export default 1", {
        backend: "codemode",
        onInterrupt: "maybe" as never,
      }),
    ).rejects.toThrow("onInterrupt must be");
    await workspace.close();
  });
});
describe("CodemodeBackend scoped contexts", () => {
  interface Script {
    // Host functions the run calls in turn, such as "host/codemode:test.run".
    calls?: string[];
    // Where the run puts each call's response.
    responses?: unknown[];
    stdout?: string;
    // Hang after the calls, until the run is killed.
    hang?: boolean;
  }

  interface ScriptHost {
    call(name: string, args: unknown[]): Promise<unknown>;
    attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
  }

  // A stream of output frames, one per line, as the real runner writes.
  function frames(...lines: string[]) {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const line of lines) controller.enqueue(encoder.encode(`${line}\n`));
        controller.close();
      },
    });
  }

  // A loader whose runs make the script's host calls, write its stdout,
  // and exit 0, the way the real runner frames output.
  function scripted(script: Script) {
    return {
      load() {
        return {
          getEntrypoint() {
            return {
              async evaluate(_input: unknown, host: ScriptHost) {
                for (const name of script.calls ?? []) {
                  const response = await host.call(name, []);
                  script.responses?.push(response);
                }
                if (script.hang === true) await new Promise<void>(() => undefined);
                const lines: string[] = [];
                if (script.stdout !== undefined) {
                  lines.push(JSON.stringify({ name: "stdout", b64: btoa(script.stdout) }));
                }
                lines.push(JSON.stringify({ name: "exit", code: 0 }));
                await host.attachOutput(frames(...lines));
              },
            };
          },
        };
      },
    };
  }

  function open(
    script: Script,
    modules: ConstructorParameters<typeof CodemodeBackend>[0]["modules"],
    options: Partial<ConstructorParameters<typeof CodemodeBackend>[0]> = {},
  ) {
    return new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [new CodemodeBackend({ loader: scripted(script), modules, ...options })],
    });
  }

  async function start(workspace: Workspace, options: { onInterrupt?: "replay" } = {}) {
    await workspace.fs.mkdir("/workspace", { recursive: true });
    return workspace.runtime.exec("export default 1", {
      backend: "codemode",
      id: "run",
      encoding: "utf8",
      ...options,
    });
  }

  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
  }

  // Let every task that isn't waiting on a gate run.
  const idle = () => new Promise((resolve) => setTimeout(resolve, 0));

  // A module whose scoped context logs `texts` when the run ends. Its
  // `run` reads the context, which starts it.
  function scoped(dispose: (end: WorkspaceModuleScopeEnd) => void | Promise<void>) {
    const module = createCodemodeModule();
    module.context("instance", () => ({}), {
      scoped: true,
      dispose: (_value, end) => dispose(end),
    });
    return module.module({
      run: async (_args, ctx) => {
        await (ctx as unknown as { instance: Promise<unknown> }).instance;
        return null;
      },
    });
  }

  function logging(...texts: string[]) {
    return scoped((end) => {
      if (end.reason !== "paused") for (const text of texts) end.log(text);
    });
  }

  it("serves a codemode module made by an older copy of the package", async () => {
    // What createCodemodeModule() made before modules could export objects and error
    // classes: the same registered symbols, and a definition without either.
    const older = {
      exports: Object.freeze(["run"]),
      [Symbol.for("@cloudflare/computer/codemode-module")]: true,
      [Symbol.for("@cloudflare/computer/codemode-module-definition")]: {
        owner: {},
        functions: { run: async () => "ran" },
        kinds: new Map(),
        contexts: [],
      },
    } as unknown as WorkspaceModule;
    const responses: unknown[] = [];
    const workspace = open(
      { calls: ["host/codemode:test.run"], responses },
      { "codemode:test": older },
    );

    expect((await (await start(workspace)).result()).exitCode).toBe(0);
    expect(responses).toEqual([expect.objectContaining({ result: "ran" })]);
  });

  it("keeps what an instance logs whole when it fits the run's output limit", async () => {
    const workspace = open(
      { calls: ["host/codemode:test.run"], stdout: "123456" },
      { "codemode:test": logging("ok", "!\n") },
      { maxStdioBytes: 10 },
    );
    await expect((await start(workspace)).result()).resolves.toMatchObject({
      stdout: "123456",
      stderr: "ok!\n",
    });
    await workspace.close();
  });

  it("cuts what an instance logs at the run's output limit, with a note", async () => {
    const note = "Host module output truncated.\n";
    const workspace = open(
      { calls: ["host/codemode:test.run"], stdout: "123456" },
      { "codemode:test": logging("ab\n", "cdefghijklmnopqrstuvwxyz".repeat(2), "more") },
      { maxStdioBytes: 6 + 3 + 6 + note.length },
    );

    await expect((await start(workspace)).result()).resolves.toMatchObject({
      stdout: "123456",
      stderr: `ab\ncdefg\n${note}`,
    });
    await workspace.close();
  });

  it("reports a close that throws or runs late, and the run goes on", async () => {
    const reported = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const close = (fn: () => Promise<void>) => scoped(fn);
    const workspace = open(
      {
        calls: ["host/codemode:broken.run", "host/codemode:slow.run", "host/codemode:fine.run"],
      },
      {
        "codemode:broken": close(async () => {
          throw new Error("no browser");
        }),
        "codemode:slow": close(() => new Promise<void>(() => undefined)),
        "codemode:fine": logging("fine\n"),
      },
      { maxHostCallMs: 20 },
    );

    try {
      await expect((await start(workspace)).result()).resolves.toMatchObject({
        exitCode: 0,
        stderr: "fine\n",
      });
      expect(reported).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Host module close failed",
          module: "codemode:broken",
          error: "Error: no browser",
        }),
      );
      expect(reported).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Host module close timed out", id: "run" }),
      );
    } finally {
      reported.mockRestore();
      await workspace.close();
    }
  });

  it("aborts a start's signal when the run is killed, so the kill doesn't wait out the start", async () => {
    const starting = gate();
    const workspace = open(
      { calls: ["host/codemode:test.run"] },
      {
        "codemode:test": (() => {
          const module = createCodemodeModule();
          module.context(
            "instance",
            ({ signal }) => {
              starting.open();
              return new Promise((_resolve, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason)),
              );
            },
            { scoped: true },
          );
          return module.module({
            run: async (_args, ctx) => {
              await (ctx as unknown as { instance: Promise<unknown> }).instance;
              return null;
            },
          });
        })(),
      },
    );
    const handle = await start(workspace);
    await starting.opened;

    await workspace.runtime.killExec("run", { backend: "codemode" });

    await expect(handle.result()).resolves.toMatchObject({ status: "cancelled" });
    await workspace.close();
  });

  it("closes the instance of a run killed while its interrupted call cleans up, after the cleanup", async () => {
    const steps: string[] = [];
    const cleaning = gate();
    const cleanup = gate();
    const workspace = open(
      { calls: ["host/codemode:test.wait"], hang: true },
      {
        "codemode:test": (() => {
          const module = createCodemodeModule();
          module.context("instance", () => ({}), {
            scoped: true,
            dispose: (_value, end) => {
              steps.push(`close ${end.reason}`);
              if (end.reason !== "paused") end.log("Closed.\n");
            },
          });
          return module.module({
            wait: async (_args, context) => {
              await (context as unknown as { instance: Promise<unknown> }).instance;
              try {
                return await context.interrupt("approve?");
              } finally {
                steps.push("cleanup starts");
                cleaning.open();
                await cleanup.opened;
                steps.push("cleanup ends");
              }
            },
          });
        })(),
      },
    );
    const handle = await start(workspace, { onInterrupt: "replay" });
    let exited = false;
    const result = handle.result().then((settled) => {
      exited = true;
      return settled;
    });
    await cleaning.opened;

    const killed = workspace.runtime.killExec("run", { backend: "codemode" });
    await idle();
    expect(steps).toEqual(["cleanup starts"]);
    expect(exited).toBe(false);
    cleanup.open();

    await killed;
    await expect(result).resolves.toMatchObject({
      status: "cancelled",
      exitCode: 130,
      stderr: "Closed.\nExecution cancelled.\n",
    });
    expect(steps).toEqual(["cleanup starts", "cleanup ends", "close cancelled"]);
    await workspace.close();
  });

  it("settles a run whose code finishes while a call it didn't await interrupts", async () => {
    // The call prepares for `yields` turns of the microtask queue, so
    // across the range its interrupt lands before, while, and after the
    // run's completion is handled.
    for (let yields = 0; yields <= 20; yields += 1) {
      const interrupting = gate();
      const evaluate = async (_input: unknown, host: ScriptHost) => {
        void host.call("host/codemode:test.wait", []).catch(() => undefined);
        await host.attachOutput(frames('{"name":"exit","code":0}'));
      };
      const workspace = new Workspace({
        storage: new SQLiteTestStorage(),
        backends: [
          new CodemodeBackend({
            loader: { load: () => ({ getEntrypoint: () => ({ evaluate }) }) },
            modules: {
              "codemode:test": {
                wait: async (_args, context) => {
                  for (let turn = 0; turn < yields; turn += 1) await Promise.resolve();
                  interrupting.open();
                  return context.interrupt("approve?");
                },
              },
            },
          }),
        ],
      });
      const handle = await start(workspace, { onInterrupt: "replay" });
      await interrupting.opened;
      await idle();

      await workspace.runtime.killExec("run", { backend: "codemode" });
      await expect(handle.result()).resolves.toMatchObject({
        status: expect.stringMatching(/^(completed|cancelled)$/),
      });
      await workspace.close();
    }
  });
});
