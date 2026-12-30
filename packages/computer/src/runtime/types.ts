import type { SkippedEntry } from "@cloudflare/dofs";

import type { ExecEncoding, ExecSyncResult, KillSignal } from "../shell";
import type { CodemodeModule } from "./codemode-module";
import type { TruncatedOutput } from "./output-spool";

export type WorkspaceRuntimeAccess = "read" | "read-write";

/** The execution a host module call belongs to. */
export interface WorkspaceModuleExecution {
  /**
   * The execution's id, as `exec()` returned it. Ids are unique within
   * one backend, and a module's functions are per backend connection,
   * so the id alone tells the module's runs apart. A replayable run
   * keeps its id when it resumes after an interruption or an answer.
   */
  readonly id: string;
  /**
   * What the app passed as `metadata` to `exec()`, or an empty object.
   * The run's own code never sees it, so a module can trust it to say
   * which conversation or user the run is for.
   */
  readonly metadata: WorkspaceExecutionMetadata;
}

/**
 * A run's metadata as host code reads it. Any key may be missing: the
 * run may have been started without metadata, by other code, or before
 * metadata existed, and then resumed with none.
 */
export type WorkspaceExecutionMetadata = Readonly<Record<string, string | undefined>>;

/** Per-call context the backend passes to every host module function. */
export interface WorkspaceModuleCallContext {
  /** Aborts when the call passes its deadline or the execution is cancelled. */
  readonly signal: AbortSignal;
  /** Epoch milliseconds after which the caller stops waiting for this call. */
  readonly deadline: number;
  /** Access level of the backend running the call. */
  readonly access: WorkspaceRuntimeAccess;
  /**
   * Resolve a path the isolate passed against the backend's root.
   * Rejects paths that escape the root or pass through a symlink.
   *
   * @param path - An absolute path, or one relative to the backend root.
   * @param options - Set `allowMissing` when the path may not exist yet.
   * @returns The confined absolute path.
   */
  resolvePath(path: string, options?: { readonly allowMissing?: boolean }): Promise<string>;
  /**
   * Identifies this call. When a replayable run is interrupted while the
   * call is in flight and runs it again on resume, the second call gets
   * the same id, so a function can use it as an idempotency key.
   */
  readonly callId: string;
  /** The execution this call belongs to. Every call of one run gets the same values. */
  readonly execution: WorkspaceModuleExecution;
  /**
   * Pause the run until a person or another system answers, and return
   * the answer. The run is released while it waits, survives a deploy,
   * and resumes once `workspace.runtime.respond()` answers this call:
   * it replays to this call, and this function runs again with the same
   * `callId`, this time getting the answer straight away. Anything the
   * function does before `interrupt()` therefore runs twice, so keep it
   * safe to repeat. Only a run with `onInterrupt: "replay"` can wait;
   * anywhere else this throws. A call can interrupt once, and a second
   * `interrupt()` throws. Experimental: it may change in any release.
   *
   * ```ts
   * postComment: async ([issue, body], ctx) => {
   *   const { approved } = await ctx.interrupt({ kind: "approval", issue, body });
   *   if (!approved) throw new Error("The comment was rejected.");
   *   return github.comment(issue, body, { idempotencyKey: ctx.callId });
   * }
   * ```
   *
   * @param payload What the answer is for, as `pending()` lists it.
   */
  interrupt<Answer = WorkspaceRuntimeValue>(payload: WorkspaceRuntimeValue): Promise<Answer>;
}

/**
 * One host function exported by a host module.
 *
 * `args` holds the arguments the isolate passed, decoded from the wire.
 * They come from untrusted code, so parse them before use. The function
 * may return a value or a promise of one. Arguments and results cross
 * the isolate boundary as real values through Workers RPC, not as
 * encoded text. The result must be JSON-compatible plain data: the
 * bridge checks it at runtime and treats `undefined` as `null`.
 */
export type WorkspaceModuleFunction = (
  args: readonly WorkspaceRuntimeValue[],
  context: WorkspaceModuleCallContext,
) => unknown;

/** Named functions a host module exports into the isolate. */
export type WorkspaceModuleFunctions = Readonly<Record<string, WorkspaceModuleFunction>>;

/** Workspace services a host module factory can build its functions from. */
export interface WorkspaceModuleHost {
  /** The Workspace's Git client. Throws on use when Git is not configured. */
  readonly git: import("../git/index").GitClient;
  /** The Workspace's Artifacts client. Throws on use when Artifacts is not configured. */
  readonly artifacts: import("../artifacts/index").ArtifactClient;
  /** The Workspace runtime, for running commands on other backends. */
  readonly runtime: import("./runtime").WorkspaceRuntime;
  readonly assets?: import("../assets/index").AssetsClient;
}

/**
 * Builds a host module's functions from the Workspace's services. The
 * backend calls it once when it connects to its Workspace. The
 * prebuilt modules in `@cloudflare/computer/modules/*` are factories.
 */
export interface WorkspaceModuleFactory {
  (host: WorkspaceModuleHost): WorkspaceModuleFunctions;
  /**
   * What the module does and how to call it, for a model. The
   * codemode backend adds it to its own description, which the exec
   * tool shows. Objects of functions are listed by their export names.
   */
  readonly description?: string;
}

/**
 * A module caller source can import.
 *
 * - A string is JavaScript source bundled into the isolate, with no host access.
 * - An object of functions is a host module. Its functions run in the
 *   Durable Object and each becomes a named export:
 *   `{ "codemode:weather": { forecast } }` lets code write
 *   `import { forecast } from "codemode:weather"`.
 * - A factory is a host module that needs the Workspace's Git client,
 *   Artifacts client, or runtime, such as `createGitModule()`.
 * - `createCodemodeModule()` makes a host module that can return objects
 *   with methods, and give its functions shared context, including state
 *   for one scope of a run, such as a session the run opens and must close.
 *   It can also export objects, and error classes made by `codemodeError()`.
 * - `{ source, description }` is source too, described for a model by
 *   its `description`.
 *
 * Host modules must use a `codemode:*` specifier, or one under the scheme
 * the backend's `scheme` names instead. One host module may be named the
 * scheme itself, such as `codemode`, for the root module code imports as
 * `import { help } from "codemode"`. Source may use a simple specifier
 * under the scheme too, for a library the host provides.
 */
export type WorkspaceModule =
  | string
  | WorkspaceSourceModule
  | WorkspaceModuleFunctions
  | WorkspaceModuleFactory
  | CodemodeModule;

/** JavaScript source bundled into the isolate, with what it offers. */
export interface WorkspaceSourceModule {
  readonly source: string;
  /**
   * What the module does and how to call it, for a model. Without it,
   * the backend calls it a bundled library, or a library the host
   * provides.
   */
  readonly description?: string;
}

export type WorkspaceRuntimeValue =
  | null
  | boolean
  | number
  | string
  | WorkspaceRuntimeValue[]
  | { [key: string]: WorkspaceRuntimeValue };

export interface WorkspaceRuntimeStat {
  name: string;
  inode: number;
  mode: number;
  mtime: number;
  size: number;
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
}

export interface WorkspaceRuntimeFilesystem {
  readFile(path: string): Promise<ReadableStream<Uint8Array>>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  readFile(
    path: string,
    options: { byteOffset?: number; byteLength?: number },
  ): Promise<ReadableStream<Uint8Array>>;
  stat(path: string): Promise<WorkspaceRuntimeStat>;
  lstat(path: string): Promise<WorkspaceRuntimeStat>;
  readlink(path: string): Promise<string>;
  readdir(
    path: string,
    options?: { limit?: number },
  ): Promise<
    Array<{
      name: string;
      isFile: boolean;
      isDirectory: boolean;
      isSymbolicLink: boolean;
    }>
  >;
  find(directory: string, pattern?: string): Promise<Array<{ path: string; type: "file" | "dir" }>>;
  ls(prefix: string): Promise<string[]>;
  grep(
    pattern: string,
    path: string,
    options?: { ignoreCase?: boolean },
  ): Promise<Array<{ path: string; line: number; text: string }>>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  writeFile(
    path: string,
    content: string | Uint8Array,
    options?: { exclusive?: boolean },
  ): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  symlink(target: string, path: string): Promise<void>;
}

export interface WorkspaceRuntimeLoader {
  load(code: {
    compatibilityDate: string;
    compatibilityFlags?: string[];
    limits?: { cpuMs?: number };
    mainModule: string;
    modules: Record<string, string | { js?: string }>;
    globalOutbound?: Fetcher | null;
  }): {
    getEntrypoint(name?: string, options?: { limits?: { cpuMs?: number } }): unknown;
  };
}

export type WorkspaceRuntimeStatus = "completed" | "failed" | "cancelled";

type RuntimeChunk<E extends ExecEncoding> = E extends "utf8" ? string : Uint8Array;

export type WorkspaceRuntimeEvent<E extends ExecEncoding = undefined> =
  | { id: string; seq: number; name: "stdout"; value: RuntimeChunk<E> }
  | { id: string; seq: number; name: "stderr"; value: RuntimeChunk<E> }
  | {
      id: string;
      seq: number;
      name: "exit";
      code: number;
      result?: WorkspaceRuntimeValue;
      /** Output that passed the limits, and where it was saved in full. */
      truncated?: WorkspaceRuntimeTruncation;
    };

/**
 * Which streams of a run were cut to their last lines, and where each
 * was saved in full. A stream that fit its limits is absent.
 */
export interface WorkspaceRuntimeTruncation {
  /** Present when stdout was cut. */
  stdout?: TruncatedOutput;
  /** Present when stderr was cut. */
  stderr?: TruncatedOutput;
}

export interface WorkspaceRuntimeResult<E extends ExecEncoding = undefined> {
  status: WorkspaceRuntimeStatus;
  exitCode: number;
  stdout: E extends "utf8" ? string : Uint8Array;
  stderr: E extends "utf8" ? string : Uint8Array;
  value?: WorkspaceRuntimeValue;
  /**
   * Present when output passed the limits. `stdout` and `stderr` then
   * hold only the end of the output; the full output is in the file
   * each entry names.
   */
  truncated?: WorkspaceRuntimeTruncation;
  pushed: number;
  pulled: number;
  skipped: SkippedEntry[];
  sync: ExecSyncResult;
}

export interface WorkspaceRuntimeExecOptions<E extends ExecEncoding = undefined> {
  id?: string;
  backend?: string;
  cwd?: string;
  encoding?: E;
  input?: WorkspaceRuntimeValue;
  env?: Record<string, string>;
  stdin?: Uint8Array | string;
  timeoutMs?: number;
  sync?: "wait" | "defer";
  /**
   * Strings the app attaches to the run for host modules, such as the
   * conversation it belongs to. Host module calls read it as
   * `context.execution.metadata`, and `pending()` lists it with each
   * waiting call. The run's code never sees it: it isn't part of `env`
   * or `input`. A replayable run keeps it when it resumes. Backends that
   * run no host modules ignore it.
   */
  metadata?: Record<string, string>;
  /**
   * What happens to this run if the Durable Object restarts while it
   * runs, as on a deploy or crash. Overrides the backend's
   * `onInterrupt`. Backends that can't resume a run ignore it.
   */
  onInterrupt?: WorkspaceRuntimeInterruptPolicy;
  /**
   * How much output `result()` keeps per stream. Output past it is cut
   * to its last lines and saved in full to a Workspace file. Overrides
   * the Workspace's `output` limits for this run; `false` keeps all
   * output and saves nothing.
   */
  output?: WorkspaceRuntimeOutputOptions | false;
}

/** Per-run output limits. Fields left out use the Workspace's limits. */
export interface WorkspaceRuntimeOutputOptions {
  /** The most lines kept per stream. Defaults to 2000. */
  maxLines?: number;
  /** The most bytes kept per stream. Defaults to 64 KiB. */
  maxBytes?: number;
}

export interface WorkspaceRuntimeGetOptions<E extends ExecEncoding = undefined> {
  backend?: string;
  encoding?: E;
  resume?: "tail" | "full" | number;
  /** Output limits for this replay, as for `exec`. */
  output?: WorkspaceRuntimeOutputOptions | false;
}

export interface WorkspaceRuntimeKillOptions {
  backend?: string;
  signal?: KillSignal;
}

export interface WorkspaceRuntimeDisposeOptions {
  backend?: string;
}

export interface WorkspaceRuntimeExecHandle<
  E extends ExecEncoding = undefined,
> extends ReadableStream<WorkspaceRuntimeEvent<E>> {
  readonly id: string;
  readonly backend: string;
  result(): Promise<WorkspaceRuntimeResult<E>>;
  kill(signal?: KillSignal): Promise<void>;
  [Symbol.dispose](): void;
}

export interface ModuleExecutionInput {
  id?: string;
  source: string;
  cwd?: string;
  input?: WorkspaceRuntimeValue;
  env?: Record<string, string>;
  stdin?: Uint8Array | string;
  timeoutMs?: number;
  sync?: "wait" | "defer";
  onInterrupt?: WorkspaceRuntimeInterruptPolicy;
  metadata?: Record<string, string>;
}

/**
 * What a backend does with a run its Durable Object restarted under.
 * `fail` settles it as failed. `restart` runs it again from the start.
 * `replay` runs it again and answers the calls it already made from a
 * journal, so their effects aren't repeated. `restart` and `replay` are
 * experimental and may change in any release.
 */
export type WorkspaceRuntimeInterruptPolicy = "fail" | "restart" | "replay";

/**
 * A host module call waiting for an answer, from `ctx.interrupt()`.
 * Experimental: it may change in any release.
 */
export interface WorkspaceRuntimePendingCall {
  /** The execution the call belongs to. */
  readonly id: string;
  readonly backend: string;
  /**
   * Pass this to `respond()` to answer the call. Treat it as opaque: it's
   * unique to this start of the run, so an answer meant for an earlier
   * run with the same `id` is refused. It isn't the `callId` the host
   * module function gets; put that in the payload if you need it here.
   */
  readonly callId: string;
  /** What the call passed to `ctx.interrupt()`. */
  readonly payload: WorkspaceRuntimeValue;
  /** When the call started waiting, in milliseconds since the epoch. */
  readonly since: number;
  /** The `metadata` the run was started with, or an empty object. */
  readonly metadata: WorkspaceExecutionMetadata;
  /**
   * Whether the run has paused to wait: its other calls have finished, its
   * isolate has stopped, the call into its Dynamic Worker has returned,
   * and its scope has closed, so nothing of the run
   * is left running. The backend waits for that cleanup up to its host
   * call limit, and cleanup that runs longer is left to finish while the
   * run counts as paused. False while it's still pausing. A run
   * waiting across a restart is paused.
   */
  readonly paused: boolean;
}

/**
 * A run that has paused to wait in `ctx.interrupt()`, as a backend's
 * `onPaused` hears it. Experimental: it may change in any release.
 */
export interface WorkspaceRuntimePausedExec {
  /** The exec that paused. */
  readonly id: string;
  readonly backend: string;
  /** The `metadata` the run was started with, or an empty object. */
  readonly metadata: WorkspaceExecutionMetadata;
  /** The run's calls waiting for an answer, as `pending()` lists them. */
  readonly waiting: readonly WorkspaceRuntimePendingCall[];
}

/**
 * Options for `runtime.detachExec()`. Experimental: they may change in
 * any release.
 */
export interface WorkspaceRuntimeDetachOptions {
  /** The backend the exec runs on. Defaults to the default backend. */
  readonly backend?: string;
  /**
   * Keep the exec, with all its output and its result, after it exits,
   * until `attachExec()` takes it back, so whoever comes back to it reads
   * its result as if it had read it live. Its exit still goes to
   * `onDetachedExit`, which tells the caller to come back. A kept exec
   * doesn't count against the backend's retention. It's dropped once
   * it has been taken back and retention drops it, once `killExec()` or
   * `disposeExec()` is called on it, or once more kept execs than the
   * backend retains have exited after it.
   */
  readonly keepUntilAttached?: boolean;
}

/**
 * A run that starts again once its calls waiting in `ctx.interrupt()`
 * are answered, as a backend's `onResumed` hears it. Experimental: it
 * may change in any release.
 */
export interface WorkspaceRuntimeResumedExec {
  /** The exec that resumed. */
  readonly id: string;
  readonly backend: string;
  /** The `metadata` the run was started with, or an empty object. */
  readonly metadata: WorkspaceExecutionMetadata;
}

/**
 * How a detached exec ended, as a backend's `onDetachedExit` hears it.
 * Experimental: it may change in any release.
 */
export interface WorkspaceRuntimeExecExit {
  /** The exec that exited. */
  readonly id: string;
  readonly backend: string;
  readonly status: "completed" | "failed" | "cancelled";
  readonly exitCode: number;
  /** What the run's default export returned, when it returned something. */
  readonly result?: WorkspaceRuntimeValue;
  /** The `metadata` the run was started with, or an empty object. */
  readonly metadata: WorkspaceExecutionMetadata;
  /** The last 16 KiB of the run's standard output. */
  readonly stdout: string;
  /** The last 16 KiB of the run's standard error. */
  readonly stderr: string;
  /** When the run ended, in milliseconds since the epoch. */
  readonly exitedAt: number;
}

export interface ModuleExecutionEnvelope {
  id: string;
  // Identity of the process-local backend runtime that owns this
  // execution. Omitted by backends whose execution state is durable or
  // shared with the host.
  runtimeId?: string;
  events: ReadableStream<WorkspaceRuntimeEvent>;
  // Sync bracket stats for a backend that pairs with a remote store.
  // The pre-exec push count is known when the envelope is created;
  // the post-drain pull outcome settles once `events` is consumed to
  // its end. Absent for backends that reuse the host store, whose
  // result reports zeroed stats.
  sync?: {
    pushed: number;
    outcome: Promise<{ applied: number; skipped: SkippedEntry[]; sync: ExecSyncResult }>;
  };
}

export interface WorkspaceModuleBackendHandle {
  exec(input: ModuleExecutionInput): Promise<ModuleExecutionEnvelope>;
  getExec(input: {
    id: string;
    after?: number | "tail";
    runtimeId?: string;
  }): Promise<ModuleExecutionEnvelope>;
  killExec(input: { id: string; signal?: KillSignal; runtimeId?: string }): Promise<void>;
  disposeExec(input: { id: string; runtimeId?: string }): Promise<void>;
  // Settle the runs a restart interrupted, and hand on detached execs'
  // exits that `onDetachedExit` hasn't taken yet. A backend that does
  // this when it connects only needs to retry the hook here.
  recover?(): Promise<void>;
  // Note that nothing waits on the exec any more, so its exit goes to
  // the backend's `onDetachedExit`. False if it has already exited.
  // `keepUntilAttached` keeps it once it exits, until it's taken back.
  detachExec?(input: { id: string; keepUntilAttached?: boolean }): Promise<boolean>;
  // Take a detached exec back, so its exit goes to whoever reads it. False
  // if it exited detached, so its exit goes to `onDetachedExit`.
  attachExec?(input: { id: string }): Promise<boolean>;
  // Calls waiting for an answer, and answering one.
  pending?(): Promise<Omit<WorkspaceRuntimePendingCall, "backend">[]>;
  respond?(input: { id: string; callId: string; answer: WorkspaceRuntimeValue }): Promise<void>;
  // Tear down a backend-owned transport. The command adapter omits
  // it: a command backend's transport is closed through its
  // BackendHandle, not through the adapter the runtime consumes.
  close?(): Promise<void>;
}

/** What a module backend receives when it connects to its Workspace. */
export type WorkspaceModuleBackendHost = import("../backend").WorkspaceBackendHost & {
  /** The Workspace runtime, handed to host modules. */
  readonly runtime: import("./runtime").WorkspaceRuntime;
  readonly assets?: import("../assets/index").AssetsClient;
};

export interface WorkspaceModuleBackend {
  readonly protocol: "module";
  readonly id: string;
  readonly type: string;
  readonly callable?: boolean;
  /** What the backend tells a model about itself. Shown by the exec tool. */
  readonly description?: string;
  /**
   * Whether its execs can detach, through `runtime.detachExec()`: the
   * backend supports it and has somewhere to send their exits.
   */
  readonly detachable?: boolean;
  /**
   * What its execs may do to the Workspace: `"read"` when they can't
   * change it. Missing means they can.
   */
  readonly access?: WorkspaceRuntimeAccess;
  connect(host: WorkspaceModuleBackendHost): Promise<WorkspaceModuleBackendHandle>;
}

export type WorkspaceRegisteredBackend =
  | import("../backend").WorkspaceBackend
  | WorkspaceModuleBackend;

export function isModuleBackend(
  backend: WorkspaceRegisteredBackend,
): backend is WorkspaceModuleBackend {
  return "protocol" in backend && backend.protocol === "module";
}
