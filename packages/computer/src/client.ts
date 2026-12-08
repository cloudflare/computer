// getWorkspace — one front door to a Workspace, same interface
// whether you call it from the durable object that owns the Workspace
// or from a Worker across RPC.
//
//   // inside the owning durable object:
//   using ws = await getWorkspace(this);
//
//   // from a Worker:
//   using ws = await getWorkspace(env.MyDO.get(id));
//
// The durable object must extend the `withWorkspace(...)` mixin (see
// with-workspace.ts), which stashes the Workspace under a private
// symbol and exposes the `__getWorkspaceStub` prototype method.
//
// `getWorkspace` returns a client straight away and loads it on the
// first call, so it can be assigned to a class field; awaiting it gives
// the loaded client. Loading dispatches on what it's handed:
//
//   - Local host (`this`): the symbol stash holds a `Workspace`.
//     Detected with `instanceof`, so the decision doesn't depend on
//     how a remote proxy answers a symbol read. The client delegates
//     straight to the in-isolate Workspace — no serialization.
//
//   - Remote stub (`env.MyDO.get(id)`): no local Workspace, so the
//     client calls `__getWorkspaceStub()` over RPC and delegates to
//     the returned stub.
//
// Both return the same `WorkspaceClient`. The one member that needs
// adapting per path is `runtime.exec`, which accepts a tagged template
// (escaped caller-side through `sh`) as well as the plain
// `(command, options?)` form. Escaping has to run caller-side because
// a `TemplateStringsArray`'s `.raw` does not survive structured clone
// over RPC.

import type { WorkspaceFilesystem } from "@cloudflare/dofs";
import type { WorkspaceBackendInfo, WorkspaceRuntimeSaveResult } from "./runtime/runtime";
import type {
  WorkspaceRuntimeDetachOptions,
  WorkspaceRuntimeEvent,
  WorkspaceRuntimeExecHandle,
  WorkspaceRuntimeOutputOptions,
  WorkspaceRuntimePendingCall,
  WorkspaceRuntimeResult,
  WorkspaceRuntimeValue,
} from "./runtime/types";
import { decodeRuntimeEvents } from "./runtime/wire";
import { type ShellValue, sh } from "./sh";
import type { ExecEncoding } from "./shell";
import { WORKSPACE, type WorkspaceStubHost } from "./with-workspace";
import { Workspace } from "./workspace";

// The remote runtime handle stub: a result / stream / kill surface
// carried across Workers RPC.
interface RemoteExecHandle {
  readonly id: string | PromiseLike<string>;
  readonly backend: string | PromiseLike<string>;
  result(): Promise<WorkspaceRuntimeResult<ExecEncoding>>;
  stream(): Promise<ReadableStream<Uint8Array>> | ReadableStream<Uint8Array>;
  kill(signal?: "SIGTERM" | "SIGKILL" | "SIGINT" | "SIGHUP"): Promise<void>;
  [Symbol.dispose]?(): void;
}

// Rebuild a host-shaped ExecHandle from a remote handle stub. The
// result is a ReadableStream of decoded events with result() and
// kill() tacked on, matching what the local path returns from
// Workspace.runtime.exec.
//
// result() and iterating the stream are mutually exclusive, matching the
// local handle. Both paths wait for command post-exit synchronization before
// completing; result() also returns its synchronization counts.
async function rebuildExecHandle<E extends ExecEncoding>(
  remote: RemoteExecHandle,
  known: { id?: string; backend?: string } = {},
): Promise<WorkspaceRuntimeExecHandle<E>> {
  const [id, backend] = await Promise.all([known.id ?? remote.id, known.backend ?? remote.backend]);
  let claimed: "result" | "stream" | undefined;
  let resultPromise: Promise<WorkspaceRuntimeResult<E>> | undefined;
  let reader: ReadableStreamDefaultReader<WorkspaceRuntimeEvent<E>> | undefined;
  const stream = new ReadableStream<WorkspaceRuntimeEvent<E>>(
    {
      // Lazy: don't call remote.stream() until the consumer actually
      // pulls. A result()-only caller never starts the stream, so the
      // stub's single handle is free for its run-and-wait path.
      pull: async (controller) => {
        if (claimed === "result") {
          controller.error(
            new Error(
              "exec handle already consumed by result(): result() and streaming are exclusive",
            ),
          );
          return;
        }
        if (reader === undefined) {
          claimed = "stream";
          const encoded = await remote.stream();
          reader = decodeRuntimeEvents(encoded).getReader() as ReadableStreamDefaultReader<
            WorkspaceRuntimeEvent<E>
          >;
        }
        try {
          const activeReader = reader;
          if (!activeReader) throw new Error("runtime stream reader was not initialized");
          const { value, done } = await activeReader.read();
          if (done) {
            activeReader.releaseLock();
            reader = undefined;
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (error) {
          reader?.releaseLock();
          reader = undefined;
          controller.error(error);
        }
      },
      cancel: async (reason) => {
        const activeReader = reader;
        reader = undefined;
        if (!activeReader) {
          dispose();
          return;
        }
        try {
          await activeReader.cancel(reason);
        } finally {
          activeReader.releaseLock();
          dispose();
        }
      },
    },
    // highWaterMark 0 keeps pull() from firing until a real read, so a
    // result()-only caller never trips the "already streaming" guard.
    { highWaterMark: 0 },
  );
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const activeReader = reader;
    reader = undefined;
    if (activeReader) {
      void activeReader
        .cancel()
        .catch(() => undefined)
        .finally(() => activeReader.releaseLock());
    }
    remote[Symbol.dispose]?.();
  };
  const handle = stream as WorkspaceRuntimeExecHandle<E>;
  Object.defineProperties(handle, {
    id: { value: id, enumerable: false },
    backend: { value: backend, enumerable: false },
    result: {
      value: () => {
        if (claimed === "stream") {
          throw new Error(
            "exec handle already streaming: call result() or iterate the stream, not both",
          );
        }
        claimed = "result";
        resultPromise ??= remote.result() as Promise<WorkspaceRuntimeResult<E>>;
        return resultPromise;
      },
      enumerable: false,
    },
    kill: {
      value: (signal?: "SIGTERM" | "SIGKILL" | "SIGINT" | "SIGHUP") => remote.kill(signal),
      enumerable: false,
    },
    [Symbol.dispose]: {
      value: dispose,
      enumerable: false,
    },
  });
  return handle;
}

// The runtime execution half of the client. `exec` takes two forms:
//
//   - Tagged template: `exec`cat ${file}``. Interpolated values are
//     escaped before the command is built. Defaults to string
//     (`utf8`) output — the ergonomic form can't carry options to ask
//     for it and a caller almost always wants text.
//
//   - Plain `(command, options?)`: forwarded unchanged. Defaults to
//     the underlying surface's default. Wrap an interpolated command
//     in `sh` to escape it: `exec(sh`cat ${file}`, { cwd })`.
//
export interface WorkspaceRuntimeClient {
  exec(
    strings: TemplateStringsArray,
    ...values: ShellValue[]
  ): Promise<WorkspaceRuntimeExecHandle<"utf8">>;
  exec(source: string): Promise<WorkspaceRuntimeExecHandle<undefined>>;
  exec(
    source: string,
    options: RuntimeExecOptions & { encoding: "utf8" },
  ): Promise<WorkspaceRuntimeExecHandle<"utf8">>;
  exec(
    source: string,
    options: RuntimeExecOptions & { encoding?: undefined },
  ): Promise<WorkspaceRuntimeExecHandle<undefined>>;
  exec(
    source: string,
    options: RuntimeExecOptions,
  ): Promise<WorkspaceRuntimeExecHandle<ExecEncoding>>;
  getExec(id: string): Promise<WorkspaceRuntimeExecHandle<undefined>>;
  getExec(
    id: string,
    options: RuntimeGetOptions & { encoding: "utf8" },
  ): Promise<WorkspaceRuntimeExecHandle<"utf8">>;
  getExec(
    id: string,
    options?: RuntimeGetOptions,
  ): Promise<WorkspaceRuntimeExecHandle<ExecEncoding>>;
  killExec(id: string, options?: RuntimeKillOptions): Promise<void>;
  disposeExec(id: string, options?: { backend?: string }): Promise<void>;
  /**
   * Leave an exec running with nothing waiting on it; see
   * `WorkspaceRuntime.detachExec`. Experimental.
   */
  detachExec(id: string, options?: WorkspaceRuntimeDetachOptions): Promise<boolean>;
  /**
   * Take back a detached exec, so its exit goes to whoever reads it; see
   * `WorkspaceRuntime.attachExec`. Experimental.
   */
  attachExec(id: string, options?: { backend?: string }): Promise<boolean>;
  /** Calls waiting in `ctx.interrupt()`; see `WorkspaceRuntime.pending`. Experimental. */
  pending(): Promise<WorkspaceRuntimePendingCall[]>;
  /** What each backend says about itself, as of when the client was created. */
  backends(): readonly WorkspaceBackendInfo[];
  /** Save a value too large to show; see `WorkspaceRuntime.saveResult`. */
  saveResult(name: string, content: Uint8Array): Promise<WorkspaceRuntimeSaveResult>;
}

// Options accepted by the plain `exec` form, common to both paths.
export interface RuntimeExecOptions {
  cwd?: string;
  encoding?: "utf8";
  backend?: string;
  id?: string;
  timeoutMs?: number;
  input?: WorkspaceRuntimeValue;
  env?: Record<string, string>;
  stdin?: Uint8Array | string;
  /** Strings for host modules, hidden from the run's code; see `WorkspaceRuntimeExecOptions.metadata`. */
  metadata?: Record<string, string>;
  /** Output limits for this run; see `WorkspaceRuntimeExecOptions.output`. */
  output?: WorkspaceRuntimeOutputOptions | false;
}

export interface RuntimeGetOptions {
  encoding?: "utf8";
  backend?: string;
  resume?: "tail" | "full" | number;
  /** Output limits for this replay; see `WorkspaceRuntimeExecOptions.output`. */
  output?: WorkspaceRuntimeOutputOptions | false;
}

export interface RuntimeKillOptions {
  backend?: string;
  signal?: "SIGTERM" | "SIGKILL" | "SIGINT" | "SIGHUP";
}

function isTemplateStringsArray(value: unknown): value is TemplateStringsArray {
  // A tagged-template call hands the cooked strings as the first
  // argument: an array. A plain `exec(command)` call hands a string.
  return Array.isArray(value);
}

// The underlying runtime surface both paths expose: an `exec` taking a
// command string and options. Locally this is `Workspace.runtime`;
// remotely it's the runtime stub.
interface UnderlyingRuntime {
  // oxlint-disable-next-line typescript/no-explicit-any -- bridges local and RPC overload sets
  exec(source: string, options?: Record<string, unknown>): Promise<any>;
  // oxlint-disable-next-line typescript/no-explicit-any -- bridges local and RPC overload sets
  getExec(id: string, options?: Record<string, unknown>): Promise<any>;
  killExec(id: string, options?: RuntimeKillOptions): Promise<void>;
  disposeExec(id: string, options?: { backend?: string }): Promise<void>;
  saveResult(name: string, content: Uint8Array): Promise<WorkspaceRuntimeSaveResult>;
  detachExec(id: string, options?: WorkspaceRuntimeDetachOptions): Promise<boolean>;
  attachExec(id: string, options?: { backend?: string }): Promise<boolean>;
  pending(): Promise<WorkspaceRuntimePendingCall[]>;
}

type RuntimeHandleMetadata = { id?: string; backend?: string };

type RehydrateRuntimeHandle = <E extends ExecEncoding>(
  handle: unknown,
  metadata?: RuntimeHandleMetadata,
) => WorkspaceRuntimeExecHandle<E> | Promise<WorkspaceRuntimeExecHandle<E>>;

function makeRuntimeClient(
  runtime: UnderlyingRuntime,
  // Adapts the handle the underlying `exec` resolves to: identity on
  // the local path (already a host handle), rebuild on the remote path.
  rehydrate: RehydrateRuntimeHandle,
  // Backends are fixed when the Workspace is constructed, so one
  // snapshot serves the client's lifetime. It keeps backends()
  // synchronous over RPC, where the tools need it at construction.
  backends: readonly WorkspaceBackendInfo[],
): WorkspaceRuntimeClient {
  async function exec(
    commandOrStrings: string | TemplateStringsArray,
    optionsOrValue?: RuntimeExecOptions | ShellValue,
    ...rest: ShellValue[]
  ): Promise<WorkspaceRuntimeExecHandle<ExecEncoding>> {
    if (isTemplateStringsArray(commandOrStrings)) {
      const values = optionsOrValue === undefined ? rest : [optionsOrValue as ShellValue, ...rest];
      const command = sh(commandOrStrings, ...values);
      const id = crypto.randomUUID();
      return rehydrate<"utf8">(await runtime.exec(command, { id, encoding: "utf8" }), { id });
    }
    const options = withExecutionId(optionsOrValue as RuntimeExecOptions | undefined);
    const handle = await runtime.exec(
      commandOrStrings,
      options as unknown as Record<string, unknown>,
    );
    const metadata = { id: options.id, backend: options.backend };
    return options.encoding === "utf8"
      ? rehydrate<"utf8">(handle, metadata)
      : rehydrate<undefined>(handle, metadata);
  }
  const getExec = async (id: string, options?: RuntimeGetOptions) => {
    const handle = await runtime.getExec(id, options as Record<string, unknown> | undefined);
    const metadata = { id, backend: options?.backend };
    return options?.encoding === "utf8"
      ? rehydrate<"utf8">(handle, metadata)
      : rehydrate<undefined>(handle, metadata);
  };
  const killExec = (id: string, options?: RuntimeKillOptions) => runtime.killExec(id, options);
  const disposeExec = (id: string, options?: { backend?: string }) =>
    runtime.disposeExec(id, options);
  // Plain data both ways, so these need no rehydrating. The exec tool
  // needs them to detach.
  const detachExec = (id: string, options?: WorkspaceRuntimeDetachOptions) =>
    runtime.detachExec(id, options);
  const attachExec = (id: string, options?: { backend?: string }) =>
    runtime.attachExec(id, options);
  const pending = () => runtime.pending();
  // Frozen so a caller that edits the list cannot change what later
  // tool sets see.
  const snapshot: readonly WorkspaceBackendInfo[] = Object.freeze(
    backends.map((info) => Object.freeze({ ...info })),
  );
  return {
    exec,
    getExec,
    killExec,
    disposeExec,
    saveResult: (name: string, content: Uint8Array) => runtime.saveResult(name, content),
    detachExec,
    attachExec,
    pending,
    backends: () => snapshot,
  } as WorkspaceRuntimeClient;
}

function withExecutionId(
  options: RuntimeExecOptions | undefined,
): RuntimeExecOptions & { id: string } {
  return { ...options, id: options?.id ?? crypto.randomUUID() };
}

// The canonical client surface. `runtime.exec` is the adapted member;
// `fs`, `git`, `artifacts`, and `assets` are the underlying surface's
// members, passed through. The filesystem stub mirrors the local
// filesystem, so it also serves as the common client type.
export interface WorkspaceClient {
  readonly fs: WorkspaceFilesystem;
  readonly runtime: WorkspaceRuntimeClient;
  // oxlint-disable-next-line typescript/no-explicit-any -- git type differs local vs remote
  readonly git: any;
  // oxlint-disable-next-line typescript/no-explicit-any -- assets type differs local vs remote
  readonly assets: any;
  // oxlint-disable-next-line typescript/no-explicit-any -- artifacts type differs local vs remote
  readonly artifacts: any;
  [Symbol.dispose](): void;
}

function makeClient(
  // oxlint-disable-next-line typescript/no-explicit-any -- underlying surface differs per path
  surface: any,
  rehydrate: (handle: unknown, metadata?: RuntimeHandleMetadata) => unknown,
  dispose: () => void,
  backends: readonly WorkspaceBackendInfo[],
  hasAssets: boolean,
): WorkspaceClient {
  const runtime = makeRuntimeClient(
    surface.runtime as UnderlyingRuntime,
    rehydrate as RehydrateRuntimeHandle,
    backends,
  );
  return {
    get fs() {
      return surface.fs;
    },
    runtime,
    get git() {
      return surface.git;
    },
    // Undefined when the Workspace has no assets publisher, so tools
    // built from the client leave `publish` out, as they do locally.
    get assets() {
      return hasAssets ? surface.assets : undefined;
    },
    get artifacts() {
      return surface.artifacts;
    },
    [Symbol.dispose]: dispose,
  };
}

// What `getWorkspace` accepts: a local host carrying the symbol stash
// (the durable object `this`), or anything exposing `__getWorkspaceStub`,
// such as a Durable Object stub. A stub types the method's result as an
// RPC stub of `WorkspaceStub`, not `WorkspaceStub` itself, so the result
// is not checked here.
export type WorkspaceHandle =
  | { [WORKSPACE]?: unknown }
  | { __getWorkspaceStub(): PromiseLike<unknown> };

// The methods of `T` that return a promise. A lazy client forwards
// those before it has loaded; plain properties have to wait for it.
type AsyncMethods<T> = {
  [K in keyof T as T[K] extends (...args: never[]) => PromiseLike<unknown> ? K : never]: T[K];
};

/**
 * What `getWorkspace` returns. Use it straight away: the durable object
 * is reached on the first call, and once per client. Await it for the
 * loaded client, which also knows the Workspace's backends and assets.
 */
export interface LazyWorkspaceClient extends PromiseLike<WorkspaceClient> {
  readonly fs: AsyncMethods<WorkspaceFilesystem>;
  /** `backends()` is empty until the client is awaited. */
  readonly runtime: WorkspaceRuntimeClient;
  // oxlint-disable-next-line typescript/no-explicit-any -- git type differs local vs remote
  readonly git: any;
  // oxlint-disable-next-line typescript/no-explicit-any -- artifacts type differs local vs remote
  readonly artifacts: any;
  /** Undefined until the client is awaited. */
  readonly assets: undefined;
  [Symbol.dispose](): void;
}

/**
 * Where a lazy client finds its Workspace: a handle, or a function that
 * returns one. A function runs on the first call, and again after a
 * failed load, so it can use state that is only ready later, such as
 * an agent's parent.
 */
export type WorkspaceSource =
  | WorkspaceHandle
  | (() => WorkspaceHandle | PromiseLike<WorkspaceHandle>);

const NO_BACKENDS: readonly WorkspaceBackendInfo[] = Object.freeze([]);

export function getWorkspace(source: WorkspaceSource): LazyWorkspaceClient {
  let loading: Promise<WorkspaceClient> | undefined;
  let disposed = false;
  const load = (): Promise<WorkspaceClient> => {
    if (disposed) return Promise.reject(new Error("workspace client is disposed"));
    // A failed load is dropped, so the next call tries again.
    loading ??= Promise.resolve()
      .then(() => (typeof source === "function" ? source() : source))
      .then(loadWorkspace)
      .catch((error: unknown) => {
        loading = undefined;
        throw error;
      });
    return loading;
  };
  // Each member forwards its methods to the loaded client, apart from
  // the ones in `own`. `then` stays undefined, or awaiting a member
  // would treat it as a promise.
  const forward = (member: "fs" | "runtime" | "git" | "artifacts", own: object = {}) =>
    new Proxy(own, {
      get: (target, name) => {
        if (name in target) return (target as Record<string | symbol, unknown>)[name];
        if (typeof name === "symbol" || name === "then") return undefined;
        return (...args: unknown[]) => load().then((client) => client[member][name](...args));
      },
    });
  return {
    fs: forward("fs") as AsyncMethods<WorkspaceFilesystem>,
    // Backends are unknown until loaded. Reporting none keeps tool sets
    // built from this client the same before and after the first call.
    runtime: forward("runtime", { backends: () => NO_BACKENDS }) as WorkspaceRuntimeClient,
    git: forward("git"),
    assets: undefined,
    artifacts: forward("artifacts"),
    [Symbol.dispose]() {
      disposed = true;
      void loading?.then(
        (client) => client[Symbol.dispose](),
        () => undefined,
      );
    },
    // Thenable on purpose, like an `RpcPromise`: `await getWorkspace(x)`
    // keeps returning the loaded client it always returned.
    // oxlint-disable-next-line unicorn/no-thenable -- see above
    then(onFulfilled, onRejected) {
      return load().then(onFulfilled, onRejected);
    },
  };
}

async function loadWorkspace(handle: WorkspaceHandle): Promise<WorkspaceClient> {
  const local = (handle as { [WORKSPACE]?: unknown })[WORKSPACE];
  if (local instanceof Workspace) {
    // Local path: delegate straight to the in-isolate Workspace.
    // Nothing to dispose — the durable object owns the Workspace
    // lifecycle.
    await local.ready();
    return makeClient(
      {
        fs: local.fs,
        runtime: local.runtime,
        get git() {
          return local.git;
        },
        artifacts: local.artifacts,
        assets: local.assets,
      },
      // Local handle is already a host ExecHandle — pass it through.
      (h) => h,
      () => {},
      local.runtime.backends(),
      local.assets !== undefined,
    );
  }
  // Remote path: fetch the stub over RPC and delegate to it. Handle
  // stubs need inflating from their JSONL stream into a host-shaped
  // ExecHandle.
  const stub = await (handle as WorkspaceStubHost).__getWorkspaceStub();
  try {
    return makeClient(
      stub,
      (h, metadata) => rebuildExecHandle(h as RemoteExecHandle, metadata),
      () => {
        (stub as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
      },
      // oxlint-disable-next-line typescript/await-thenable -- a promise over RPC
      await stub.runtime.backends(),
      // oxlint-disable-next-line typescript/await-thenable -- a promise over RPC
      await stub.hasAssets,
    );
  } catch (error) {
    (stub as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
    throw error;
  }
}
