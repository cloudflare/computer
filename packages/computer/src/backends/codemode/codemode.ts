import type { WorkspaceBackendHost } from "../../backend";
import {
  codemodeExports,
  exportedObjectStates,
  isolateDescriptor,
  WorkspaceRuntimeBridge,
} from "../../runtime/bridge";
import type { CodemodeModuleRuntime } from "../../runtime/bridge";
import { assertRuntimeValue, WorkspaceRuntimeCapability } from "../../runtime/capability";
import { assertNoErrorClasses } from "../../runtime/codemode-error";
import {
  type CodemodeContextDefinition,
  codemodeModuleDefinition,
  type WorkspaceModuleScope,
  type WorkspaceModuleScopeEnd,
} from "../../runtime/codemode-module";
import {
  type CodemodeEgressGateway,
  type CodemodeEgressPolicy,
  dynamicWorkerEgress,
  egressForExecution,
  hostEgressFetch,
  type WorkspaceEgressPolicy,
} from "../../runtime/egress";
import type {
  ModuleExecutionEnvelope,
  ModuleExecutionInput,
  WorkspaceExecutionMetadata,
  WorkspaceModule,
  WorkspaceModuleBackend,
  WorkspaceModuleBackendHandle,
  WorkspaceModuleBackendHost,
  WorkspaceModuleExecution,
  WorkspaceModuleFunctions,
  WorkspaceModuleHost,
  WorkspaceRuntimeAccess,
  WorkspaceRuntimeEvent,
  WorkspaceRuntimeInterruptPolicy,
  WorkspaceRuntimeLoader,
  WorkspaceRuntimePendingCall,
  WorkspaceRuntimeExecExit,
  WorkspaceRuntimePausedExec,
  WorkspaceRuntimeResumedExec,
  WorkspaceRuntimeValue,
} from "../../runtime/types";
import { WORKSPACE_ROOT } from "../../workspace-root";
import { decodeRuntimeFrames, type RuntimeFrame } from "./frames";
import {
  answerCall,
  hasAnsweredCall,
  clearResume,
  createResumeTables,
  RESUME_TABLES,
  ExecutionJournal,
  fingerprint,
  decodeValue,
  encodeValue,
  fromBase64,
  INTERRUPT_POLICIES,
  JOURNAL_VERSION,
  loadResume,
  MAX_CONCURRENT_RECOVERIES,
  journaledCalls,
  MAX_INTERRUPT_ATTEMPTS,
  recordAttempt,
  REPLAY_VERSION,
  type ResumeStart,
  saveResume,
  toBase64,
  waitingCalls,
} from "./journal.js";
import {
  assertHostModuleExports,
  assertScheme,
  buildModuleGraph,
  DEFAULT_SCHEME,
  hasNodeModules,
  internalModuleSources,
  NODE_MODULES_DESCRIPTION,
  type ParsedModules,
  parseModules,
  prepareSourceModules,
} from "./module-graph";
import {
  createUnresumableRunsTable,
  forgetUnresumableRun,
  pruneUnresumableRuns,
  recordUnresumableRun,
  unresumableRunReason,
} from "./unresumable-runs";

export interface CodemodeBackendOptions {
  loader: WorkspaceRuntimeLoader;
  id?: string;
  root?: string;
  access?: WorkspaceRuntimeAccess;
  /**
   * Modules caller source can import by specifier.
   *
   * A string value is JavaScript source bundled into the isolate, such as
   * a library build. An object of functions, or a factory that builds
   * one, is a host module: it runs in the Durable Object under a `codemode:*`
   * specifier, and each function becomes a named export. Source may use a
   * simple `codemode:*` specifier too, for a library the host provides, such as
   * one that wraps host modules in objects. `scheme` replaces `codemode`
   * in these specifiers.
   *
   * ```ts
   * modules: {
   *   "tar-stream": TAR_STREAM_BUNDLE,
   *   "codemode:git": createGitModule(),
   *   "codemode:weather": { forecast: ([city]) => lookUpForecast(String(city)) },
   *   "codemode:forecasts": `import { forecast } from "codemode:weather"; export const weather = { forecast };`,
   * }
   * ```
   *
   * `node:fs` and `node:fs/promises` are always installed and cannot be
   * replaced. The constructor throws when a specifier is not allowed, and
   * connecting throws when a host module's export names are not allowed.
   */
  modules?: Record<string, WorkspaceModule>;
  /**
   * The scheme of host module specifiers, and of the libraries the host
   * provides, without its colon. Defaults to `"codemode"`, for
   * `codemode:git`. With `"agent"`, host modules are `agent:git` and
   * `agent:weather`, code imports them by those names, and the backend's
   * description lists them so. One host module can be named the scheme
   * itself, such as `agent`, which code imports as `import { help } from
   * "agent"`.
   *
   * A specifier under any other scheme, `codemode:` included, is then an
   * ordinary bare name: a host module can't use it, and an import of one
   * that isn't configured fails like any other unknown module. The scheme
   * must be a lowercase letter followed by lowercase letters, digits, or
   * `-`, and not one the Workers runtime or URLs already use, such as
   * `node`, `cloudflare`, `http` or `file`.
   */
  scheme?: string;
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  /**
   * The most CPU time one execution can use, in milliseconds. Each
   * execution's CPU limit is the smaller of its timeout and this value.
   * Defaults to `maxTimeoutMs`, which makes the CPU limit the timeout.
   *
   * CPU time adds up over the whole execution, however much of it is spent
   * waiting. Cloudflare currently stops a Dynamic Worker call at about five
   * minutes of CPU whatever the limit, so values above 300000 have no
   * effect.
   */
  maxCpuMs?: number;
  /**
   * What happens to a run if the Durable Object restarts under it, as on
   * a deploy or crash. A run's own `onInterrupt` overrides it. Defaults
   * to `"fail"`.
   *
   * - `"fail"` settles the run as failed.
   * - `"restart"` runs it again from the start, once the backend
   *   reconnects. Its output so far stays, so the run's output repeats.
   * - `"replay"` runs it again from the start, but answers every
   *   filesystem, host module and `fetch` call it already made from a
   *   journal instead of running it again, in the order the responses
   *   first arrived. Its clock, timers and random numbers replay too.
   *   Output already recorded isn't repeated. If the run takes a
   *   different path, it fails.
   *
   * A run is resumed when the backend reconnects, which the next
   * runtime call, `ready({ all: true })` or `runtime.recover()`
   * triggers. It gets three attempts, counted again each time it
   * journals a call, and must finish within its original timeout. A
   * call in flight at the interruption runs again, unless it's marked
   * with `unsafeToRepeat()`.
   *
   * `"restart"` and `"replay"` are experimental and may change in any
   * release.
   */
  onInterrupt?: WorkspaceRuntimeInterruptPolicy;
  /**
   * Called when a host module call starts waiting in `ctx.interrupt()`,
   * with the fields `runtime.pending()` lists, for example to ask someone
   * for the answer. It's called once the wait is saved, and at most once
   * per wait: a crash in between loses the call. Treat `pending()` as the
   * source of truth, for example by checking it when the object starts.
   * What it throws is logged and otherwise ignored. Experimental: it may
   * change in any release.
   */
  onWait?: (call: WorkspaceRuntimePendingCall) => void | Promise<void>;
  /**
   * Called once a run waiting in `ctx.interrupt()` has paused: its
   * other host calls have finished, its isolate has stopped and the
   * call into its Dynamic Worker has returned, the streams it left open have been cancelled, the objects it let go of
   * have been disposed, and its scope has closed with `"paused"`. The
   * backend waits up to `maxHostCallMs` for those; one that takes
   * longer is reported with `console.error` and left to finish, and the
   * run pauses anyway. Apart from that, from then until it's answered
   * the run holds nothing open, so whatever serves its host calls can
   * let go, and its Durable Object can leave memory. A run whose
   * answers all arrive before it has paused carries straight on, and
   * this isn't called. It's called at most once per pause, and a crash
   * in between loses the call, so treat `pending()`, which says whether
   * each waiting run is paused, as the source of truth. What it throws
   * is logged and otherwise ignored. Experimental: it may change in any
   * release.
   */
  onPaused?: (exec: WorkspaceRuntimePausedExec) => void | Promise<void>;
  /**
   * Called when a run that was waiting in `ctx.interrupt()` starts
   * again, because its last waiting call was answered: through
   * `respond()`, while it was being released, or before or after a
   * restart. It's called once the run's isolate has started, before the
   * run loads its code or makes its next host call, so whatever serves
   * those calls, such as a session that let go when the run paused, can
   * come back for them. The run doesn't wait for it, so its next host
   * call can arrive before a promise this returns settles: what serves
   * that call has to wait for its own setup. A run that can't start
   * again fails instead, without a call. It's called at least once for
   * a run that starts again, and may be called more than once for the
   * same answers: a restart before the run gets back to the answered
   * call, including one just before this is called, starts the run
   * again and calls this again. Treat it as a wake-up, not a count of
   * resumes. What it throws is logged and otherwise ignored.
   * Experimental: it may change in any release.
   */
  onResumed?: (exec: WorkspaceRuntimeResumedExec) => void | Promise<void>;
  /**
   * Called once a detached exec exits, however it exits, with how it
   * ended. An exec detaches through `runtime.detachExec()`, or the exec
   * tool's `detach`, when nothing should wait on it any more, such as
   * one an agent left waiting for an approval. Nothing else hears how
   * it ended, so this is where the outcome goes back to whoever started
   * it. Without this, the backend's execs can't detach.
   *
   * An exec detached with `keepUntilAttached`, as the exec tool's
   * `reattach: "same-call"` does, is kept, and whoever comes back to it
   * reads its whole result, so for it this is a wake-up: it says to come
   * back. It isn't called for one taken back before it was.
   *
   * The backend saves the exit in the same transaction that records
   * it, and deletes it once this returns. If this throws, or the object
   * restarts first, it's called again when the backend next connects or
   * from `runtime.recover()`, so it may hear about an exec more than
   * once: key on its `id`. Experimental: it may change in any release.
   */
  onDetachedExit?: (exec: WorkspaceRuntimeExecExit) => void | Promise<void>;
  /**
   * How often to schedule a timer while any execution is running, in
   * milliseconds. Set it to 0 to turn the timer off. Defaults to 60
   * seconds.
   *
   * From compatibility date 2026-10-01, each piece of pending work keeps
   * a Durable Object in memory for at most 15 minutes from when it starts.
   * An execution is one call into a Dynamic Worker, so one that goes
   * quiet, making no host calls and printing nothing, is evicted about 15
   * minutes after it starts, and the eviction ends it. Host calls and
   * output also keep the object in memory while they keep coming, but an
   * execution can't be relied on to make them. Every timer counts as new
   * pending work, so a timer that keeps rescheduling holds the object in
   * memory for as long as an execution is running. The interval must be
   * under 15 minutes.
   *
   * The backend reads the host Worker's compatibility flags and schedules
   * the timer only where it helps, from 2026-10-01 or with
   * `durable_object_io_tasks_prevent_eviction`.
   *
   * An execution stops counting once its timeout plus `maxHostCallMs` has
   * passed, even if it is still waiting for a host call to settle, so a
   * host module that never settles can't keep the object in memory
   * indefinitely. While the timer runs, the object is billed for duration
   * and can't hibernate.
   *
   * On earlier compatibility dates, pending work and timers do not keep a
   * Durable Object in memory, so no timer is scheduled, and an execution
   * that outlives the request that started it is evicted after about a
   * minute. A host on an earlier date needs its own keep-alive, such as an
   * alarm.
   */
  keepAliveIntervalMs?: number;
  maxSourceBytes?: number;
  maxInputBytes?: number;
  maxStdinBytes?: number;
  maxEnvBytes?: number;
  maxResultBytes?: number;
  maxStdioBytes?: number;
  maxCapabilityBytes?: number;
  /** Caller-visible deadline for one host capability call. */
  maxHostCallMs?: number;
  maxConcurrentCapabilityCalls?: number;
  maxCapabilityCalls?: number;
  maxCapabilityRequestBytes?: number;
  maxCapabilityResponseBytes?: number;
  /**
   * The most bytes a replayable run may journal through codemode module streams, in and out
   * together. Defaults to 64 MiB. Stream chunks don't count against the capability call and byte
   * budgets, which a command's output would spend on its own; a run that doesn't replay journals
   * nothing, so its streams are bounded only per call.
   */
  maxStreamBytes?: number;
  /**
   * The most bytes a replayable run's `fetch` response reads with `arrayBuffer()`, `bytes()`,
   * `text()`, `json()`, `blob()` or `formData()`. Defaults to `maxCapabilityBytes`. Its
   * `body` streams any size, a chunk per capability call, within `maxStreamBytes`.
   */
  maxFetchBufferBytes?: number;
  /** Maximum entries returned by one isolated directory read. Defaults to 1024. */
  maxDirectoryEntries?: number;
  /** Maximum live replay subscribers per execution. Defaults to 8. */
  maxExecutionSubscribers?: number;
  /**
   * Completed execution retention window. Defaults to 60 minutes. A run
   * detached with `keepUntilAttached` is kept past it until it's taken
   * back.
   */
  retentionMs?: number;
  /**
   * Maximum completed executions retained per backend. Defaults to 100.
   * Runs kept with `keepUntilAttached` have a limit of their own, the
   * same size: past it, the oldest kept run is dropped.
   */
  maxRetainedExecutions?: number;
  compatibilityDate?: string;
  compatibilityFlags?: string[];
  /**
   * Where a run's network requests go. An `"http-gateway"` policy's
   * `gateway` may be a function of the run's `{ id, metadata }`, called
   * in the host each time the run starts or resumes.
   */
  egress?: CodemodeEgressPolicy;
  /**
   * Shorthand for `egress`: `null` for no network, or a gateway, which
   * may be a function of the run as for `egress`.
   */
  globalOutbound?: CodemodeEgressGateway | null;
}

type ResolvedCodemodeBackendOptions = Required<
  Pick<
    CodemodeBackendOptions,
    | "root"
    | "access"
    | "scheme"
    | "defaultTimeoutMs"
    | "maxTimeoutMs"
    | "maxCpuMs"
    | "onInterrupt"
    | "keepAliveIntervalMs"
    | "maxSourceBytes"
    | "maxInputBytes"
    | "maxStdinBytes"
    | "maxEnvBytes"
    | "maxResultBytes"
    | "maxStdioBytes"
    | "maxCapabilityBytes"
    | "maxHostCallMs"
    | "maxConcurrentCapabilityCalls"
    | "maxCapabilityCalls"
    | "maxCapabilityRequestBytes"
    | "maxCapabilityResponseBytes"
    | "maxStreamBytes"
    | "maxFetchBufferBytes"
    | "maxDirectoryEntries"
    | "maxExecutionSubscribers"
    | "retentionMs"
    | "maxRetainedExecutions"
    | "compatibilityDate"
    | "compatibilityFlags"
  >
> &
  Omit<CodemodeBackendOptions, "egress" | "globalOutbound" | "modules"> & {
    egress: CodemodeEgressPolicy;
    modules: ParsedModules;
  };

interface WorkspaceExecutionContext {
  env: Record<string, string>;
  cwd: string;
  stdin: Uint8Array;
  // Set for a replayable run: the seed for its random numbers, the time
  // its clock starts at, and the order it saw its events in before it was
  // interrupted, which is empty on the first attempt.
  durable?: { seed: string; startedAt: number; schedule: number[] };
}

interface JavaScriptEntrypoint {
  evaluate(
    input: WorkspaceRuntimeValue,
    host: WorkspaceRuntimeBridge,
    context: WorkspaceExecutionContext,
  ): Promise<void>;
  [Symbol.dispose]?: () => void;
}

interface ActiveControl {
  cancel(): void;
  // Settles once the isolate has stopped and been disposed, before the
  // run's completion callbacks start. Never rejects.
  readonly stopped: Promise<void>;
  // Settles once the call into the Dynamic Worker has returned, which
  // can be a moment after the isolate is disposed. Never rejects.
  readonly ended: Promise<void>;
  // Settles once the completion callbacks, which settle the run, are
  // done.
  readonly completion: Promise<void>;
}

interface ExecutionSubscriber {
  controller: ReadableStreamDefaultController<WorkspaceRuntimeEvent>;
  index: number;
  release(): void;
}

interface ExecutionRecord {
  id: string;
  // What host module calls are told about the run. Set while the run
  // is in memory, from `exec()` or, for a run resumed after a restart,
  // from its saved start. Absent on a record loaded only to replay its
  // output.
  execution?: WorkspaceModuleExecution;
  events: WorkspaceRuntimeEvent[];
  subscribers: Set<ExecutionSubscriber>;
  status: "running" | "completed" | "failed" | "cancelled";
  control?: ActiveControl;
  bridge?: WorkspaceRuntimeBridge;
  finalization?: Promise<void>;
  persistenceFailed?: boolean;
  result?: WorkspaceRuntimeValue;
  hasResult?: boolean;
  exitCode?: number;
  journal?: ExecutionJournal;
  // Output a replayed run already recorded. Its frames must repeat these
  // bytes, which the record checks and doesn't append again.
  replayed?: Record<"stdout" | "stderr", { bytes: Uint8Array; offset: number }>;
  // Set while a run's isolate is being released for an interrupt, and
  // once it is, until the run resumes.
  waiting?: "releasing" | "released";
  // Releasing the run's isolate, from when it starts letting go of the
  // isolate's host calls until its scoped instances have closed. A
  // run that ends meanwhile waits for it, so its end follows them.
  releasing?: Promise<void>;
  // What the run's current scope must close: scoped contexts it started
  // and live objects with a disposer, by key. Whoever closes them takes
  // them off the record first, so each closes once.
  instances?: Map<string, Promise<ScopeInstance>>;
}

export class CodemodeBackend implements WorkspaceModuleBackend {
  readonly protocol = "module" as const;
  readonly type = "codemode";
  readonly callable = true;
  // Execs detach only when their exits have somewhere to go.
  readonly detachable: boolean;
  readonly id: string;
  readonly #options: ResolvedCodemodeBackendOptions;
  readonly #header: string;

  constructor(options: CodemodeBackendOptions) {
    this.id = options.id ?? "codemode";
    this.detachable = options.onDetachedExit !== undefined;
    if (options.egress !== undefined && options.globalOutbound !== undefined) {
      throw new Error("CodemodeBackend cannot use globalOutbound together with egress.");
    }
    const maxTimeoutMs = options.maxTimeoutMs ?? 180_000;
    const defaultTimeoutMs = options.defaultTimeoutMs ?? Math.min(60_000, maxTimeoutMs);
    assertPositiveFinite(maxTimeoutMs, "maxTimeoutMs");
    assertPositiveFinite(defaultTimeoutMs, "defaultTimeoutMs");
    const maxCpuMs = options.maxCpuMs ?? maxTimeoutMs;
    assertPositiveFinite(maxCpuMs, "maxCpuMs");
    const onInterrupt = options.onInterrupt ?? "fail";
    assertInterruptPolicy(onInterrupt);
    const keepAliveIntervalMs = options.keepAliveIntervalMs ?? 60_000;
    // Pending work protects a Durable Object for at most 15 minutes, so a
    // longer interval would leave gaps.
    if (
      !Number.isFinite(keepAliveIntervalMs) ||
      keepAliveIntervalMs < 0 ||
      keepAliveIntervalMs >= 900_000
    ) {
      throw new Error("CodemodeBackend keepAliveIntervalMs must be zero or less than 15 minutes.");
    }
    assertPositiveFinite(options.maxSourceBytes ?? 1024 * 1024, "maxSourceBytes");
    assertPositiveFinite(options.maxInputBytes ?? 1024 * 1024, "maxInputBytes");
    assertPositiveFinite(options.maxStdinBytes ?? 256 * 1024, "maxStdinBytes");
    assertPositiveFinite(options.maxEnvBytes ?? 1024 * 1024, "maxEnvBytes");
    assertPositiveFinite(options.maxResultBytes ?? 1024 * 1024, "maxResultBytes");
    assertPositiveFinite(options.maxStdioBytes ?? 1024 * 1024, "maxStdioBytes");
    assertPositiveFinite(options.maxCapabilityBytes ?? 1024 * 1024, "maxCapabilityBytes");
    assertPositiveFinite(options.maxHostCallMs ?? maxTimeoutMs, "maxHostCallMs");
    assertPositiveInteger(
      options.maxConcurrentCapabilityCalls ?? 32,
      "maxConcurrentCapabilityCalls",
    );
    assertPositiveInteger(options.maxCapabilityCalls ?? 256, "maxCapabilityCalls");
    assertPositiveFinite(
      options.maxCapabilityRequestBytes ?? 8 * 1024 * 1024,
      "maxCapabilityRequestBytes",
    );
    assertPositiveFinite(
      options.maxCapabilityResponseBytes ?? 8 * 1024 * 1024,
      "maxCapabilityResponseBytes",
    );
    assertPositiveFinite(options.maxStreamBytes ?? 64 * 1024 * 1024, "maxStreamBytes");
    assertPositiveFinite(
      options.maxFetchBufferBytes ?? options.maxCapabilityBytes ?? 1024 * 1024,
      "maxFetchBufferBytes",
    );
    assertPositiveInteger(options.maxDirectoryEntries ?? 1024, "maxDirectoryEntries");
    assertPositiveInteger(options.maxExecutionSubscribers ?? 8, "maxExecutionSubscribers");
    assertPositiveFinite(options.retentionMs ?? 60 * 60_000, "retentionMs");
    assertPositiveInteger(options.maxRetainedExecutions ?? 100, "maxRetainedExecutions");
    if ((options.maxCapabilityBytes ?? 1024 * 1024) < 256) {
      throw new Error("CodemodeBackend maxCapabilityBytes must be at least 256 bytes.");
    }
    const scheme = options.scheme ?? DEFAULT_SCHEME;
    assertScheme(scheme);
    const compatibilityDate = options.compatibilityDate ?? "2026-05-23";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(compatibilityDate)) {
      throw new Error("CodemodeBackend compatibilityDate must use YYYY-MM-DD.");
    }
    if (defaultTimeoutMs > maxTimeoutMs) {
      throw new Error("CodemodeBackend defaultTimeoutMs cannot exceed maxTimeoutMs.");
    }
    const { globalOutbound, egress, ...backendOptions } = options;
    const resolvedEgress: CodemodeEgressPolicy =
      egress ??
      (globalOutbound === undefined
        ? { mode: "none" as const }
        : globalOutbound === null
          ? { mode: "none" as const }
          : { mode: "http-gateway" as const, gateway: globalOutbound });
    this.#options = {
      ...backendOptions,
      egress: resolvedEgress,
      modules: parseModules(options.modules ?? {}, scheme),
      scheme,
      root: options.root ?? WORKSPACE_ROOT,
      access: options.access ?? "read-write",
      defaultTimeoutMs,
      maxTimeoutMs,
      maxCpuMs,
      onInterrupt,
      keepAliveIntervalMs,
      maxSourceBytes: options.maxSourceBytes ?? 1024 * 1024,
      maxInputBytes: options.maxInputBytes ?? 1024 * 1024,
      maxStdinBytes: options.maxStdinBytes ?? 256 * 1024,
      maxEnvBytes: options.maxEnvBytes ?? 1024 * 1024,
      maxResultBytes: options.maxResultBytes ?? 1024 * 1024,
      maxStdioBytes: options.maxStdioBytes ?? 1024 * 1024,
      maxCapabilityBytes: options.maxCapabilityBytes ?? 1024 * 1024,
      maxHostCallMs: options.maxHostCallMs ?? maxTimeoutMs,
      maxConcurrentCapabilityCalls: options.maxConcurrentCapabilityCalls ?? 32,
      maxCapabilityCalls: options.maxCapabilityCalls ?? 256,
      maxCapabilityRequestBytes: options.maxCapabilityRequestBytes ?? 8 * 1024 * 1024,
      maxCapabilityResponseBytes: options.maxCapabilityResponseBytes ?? 8 * 1024 * 1024,
      maxStreamBytes: options.maxStreamBytes ?? 64 * 1024 * 1024,
      maxFetchBufferBytes: options.maxFetchBufferBytes ?? options.maxCapabilityBytes ?? 1024 * 1024,
      maxDirectoryEntries: options.maxDirectoryEntries ?? 1024,
      maxExecutionSubscribers: options.maxExecutionSubscribers ?? 8,
      retentionMs: options.retentionMs ?? 60 * 60_000,
      maxRetainedExecutions: options.maxRetainedExecutions ?? 100,
      compatibilityDate,
      compatibilityFlags: options.compatibilityFlags ?? ["nodejs_compat"],
    };
    this.#header = [
      "`command` is ECMAScript module source, run in an isolated JavaScript runtime. Relative imports resolve from `cwd` in the workspace.",
      "Put the work in `export default async function (input) { ... }` and call `node:fs` and the other modules below inside it, since the module's top level can't do I/O. To run a file you've already written, re-export it: `export { default } from \"./main.js\"`.",
      ...(resolvedEgress.mode === "none" ? ["Code has no direct network access."] : []),
      ...(this.#options.access === "read" ? ["The workspace is read-only here."] : []),
      "",
      "Modules code can import:",
    ].join("\n");
  }

  /** What this backend tells a model: the source language and every importable module. */
  get description(): string {
    return [
      this.#header,
      this.#options.modules.description,
      ...(hasNodeModules(this.#options.compatibilityFlags) ? [NODE_MODULES_DESCRIPTION] : []),
    ].join("\n");
  }

  async connect(host: WorkspaceModuleBackendHost): Promise<WorkspaceModuleBackendHandle> {
    return new CodemodeBackendHandle(this.#options, host);
  }
}

const RUNTIME_CHANGED_MESSAGE =
  "Execution was interrupted and can't resume, because the JavaScript runtime changed since it started.";

class CodemodeBackendHandle implements WorkspaceModuleBackendHandle {
  readonly #options: ResolvedCodemodeBackendOptions;
  readonly #host: WorkspaceModuleBackendHost;
  readonly #hostModuleFunctions: ReadonlyMap<string, WorkspaceModuleFunctions>;
  readonly #emptyHostModules: ReadonlySet<string>;
  // Every host module's export names, for the module graph.
  readonly #hostModuleExports: ReadonlyMap<string, readonly string[]>;
  // Codemode modules' exported objects, as the isolate builds them, for the module graph.
  readonly #hostObjects: ReadonlyMap<string, ReadonlyMap<string, readonly object[]>>;
  // Every exported object's kind and state, by ref, which a run keeps from its start.
  readonly #exportedObjects: ReadonlyMap<
    string,
    { readonly kind: string; readonly state: unknown }
  >;
  readonly #moduleHost: WorkspaceModuleHost;
  // Codemode modules with their connection context, by specifier.
  readonly #codemodeModules: ReadonlyMap<string, CodemodeModuleRuntime>;
  #sourceModules: Readonly<Record<string, string>> | undefined;
  readonly #records = new Map<string, ExecutionRecord>();
  // Execs that are starting, by id, each settling once its start has
  // succeeded or failed.
  readonly #starting = new Map<string, Promise<void>>();
  #closed = false;
  // Runs that fail while the backend connects are pruned together, once,
  // since each prune reads every finished run.
  #connecting = true;
  readonly #activeStreams = new Map<string, number>();
  #pendingStarts = 0;
  readonly #pendingStartWaiters = new Set<() => void>();
  // Running executions, each with the time after which it stops counting
  // towards the keep-alive.
  readonly #running = new Map<string, number>();
  readonly #recoveryQueue: Array<() => void> = [];
  readonly #recovering = new Set<string>();
  // Detached execs whose exit is being handed to `onDetachedExit`, so
  // a second delivery pass leaves them alone.
  readonly #delivering = new Set<string>();
  #keepAlive: ReturnType<typeof setInterval> | undefined;
  // Zero when the timer is off or can't keep this object in memory.
  readonly #keepAliveIntervalMs: number;

  constructor(options: ResolvedCodemodeBackendOptions, host: WorkspaceModuleBackendHost) {
    this.#options = options;
    this.#keepAliveIntervalMs = hostKeepsPendingWork() ? options.keepAliveIntervalMs : 0;
    this.#host = host;
    const functions = new Map<string, WorkspaceModuleFunctions>();
    const empty = new Set<string>();
    // Shared by every factory and context, so frozen.
    this.#moduleHost = Object.freeze({
      git: host.git,
      artifacts: host.artifacts,
      runtime: host.runtime,
      ...(host.assets === undefined ? {} : { assets: host.assets }),
    });
    for (const [specifier, factory] of options.modules.host) {
      const built = factory(this.#moduleHost);
      // A factory can have nothing to offer on a connection, such as
      // codemode:tools for an agent with no tools. Leaving its module out means
      // only an import of it fails, not every run. An object of functions
      // with none is still refused at construction, where it can only be
      // a mistake.
      if (Object.keys(built).length === 0) {
        empty.add(specifier);
        continue;
      }
      assertHostModuleExports(specifier, built);
      assertNoErrorClasses(specifier, built);
      functions.set(specifier, built);
    }
    this.#hostModuleFunctions = functions;
    this.#emptyHostModules = empty;
    const exports = new Map<string, readonly string[]>();
    for (const [specifier, built] of functions) exports.set(specifier, Object.keys(built));
    const codemode = new Map<string, CodemodeModuleRuntime>();
    const hostObjects = new Map<string, ReadonlyMap<string, readonly object[]>>();
    for (const [specifier, module] of options.modules.codemode) {
      const definition = codemodeModuleDefinition(module);
      if (definition === undefined) continue;
      // Connection contexts are made once, now, like a factory's functions.
      const connection = new Map<string, unknown>();
      for (const context of definition.contexts) {
        if (context.scoped) continue;
        connection.set(
          context.name,
          (context.create as (host: WorkspaceModuleHost) => unknown)(this.#moduleHost),
        );
      }
      // Described once, from their state, so every run builds the same objects.
      const exported = codemodeExports(specifier, definition);
      codemode.set(specifier, { definition, connection, exports: exported });
      exports.set(specifier, module.exports);
      if (exported.size > 0) {
        hostObjects.set(
          specifier,
          new Map(
            [...exported].map(([name, descriptors]) => [name, descriptors.map(isolateDescriptor)]),
          ),
        );
      }
    }
    this.#codemodeModules = codemode;
    this.#hostObjects = hostObjects;
    this.#exportedObjects = exportedObjectStates(
      new Map(
        [...codemode].map(([specifier, runtime]) => [specifier, runtime.exports ?? new Map()]),
      ),
    );
    this.#hostModuleExports = exports;
    host.db.run(`
      CREATE TABLE IF NOT EXISTS workspace_runtime_executions (
        backend TEXT NOT NULL,
        id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT 0,
        finished_at INTEGER,
        PRIMARY KEY (backend, id)
      )
    `);
    addColumnIfMissing(
      host,
      "workspace_runtime_executions",
      "created_at",
      "INTEGER NOT NULL DEFAULT 0",
    );
    addColumnIfMissing(host, "workspace_runtime_executions", "finished_at", "INTEGER");
    // The run's metadata, as JSON, so its exit can report it for a run
    // that saved no start to resume from.
    addColumnIfMissing(host, "workspace_runtime_executions", "metadata", "TEXT");
    // Random for each start of a run, and part of its answer ids. A run an
    // older version started has none.
    addColumnIfMissing(host, "workspace_runtime_executions", "answer_token", "TEXT");
    // Set once nothing waits on the run, so its exit goes to the
    // backend's `onDetachedExit`.
    addColumnIfMissing(
      host,
      "workspace_runtime_executions",
      "detached",
      "INTEGER NOT NULL DEFAULT 0",
    );
    // Set for a detached run kept, once it ends, until `attachExec()`
    // takes it back, so whoever comes back reads its whole result.
    // Retention leaves it alone meanwhile, up to a limit of its own.
    addColumnIfMissing(host, "workspace_runtime_executions", "kept", "INTEGER NOT NULL DEFAULT 0");
    host.db.run(
      `UPDATE workspace_runtime_executions
       SET finished_at = ?
       WHERE status != 'running' AND finished_at IS NULL`,
      Date.now(),
    );
    host.db.run(`
      CREATE TABLE IF NOT EXISTS workspace_runtime_events (
        backend TEXT NOT NULL,
        execution_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        name TEXT NOT NULL,
        payload BLOB NOT NULL,
        PRIMARY KEY (backend, execution_id, seq)
      )
    `);
    createResumeTables(host.db);
    createUnresumableRunsTable(host.db);
    // Detached execs that exited, until `onDetachedExit` takes them.
    host.db.run(`
      CREATE TABLE IF NOT EXISTS workspace_runtime_detached_exits (
        backend TEXT NOT NULL,
        execution_id TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (backend, execution_id)
      )
    `);
    this.#prune();
    const interrupted = host.db.all<{ id: string }>(
      `SELECT id FROM workspace_runtime_executions WHERE backend = ? AND status = 'running'`,
      this.#backendId,
    );
    for (const { id } of interrupted) this.#resumeInterrupted(id);
    this.#drainRecoveries();
    this.#connecting = false;
    // A run that failed above is off the records.
    if (interrupted.some(({ id }) => !this.#records.has(id))) this.#pruneAfterFinish();
    try {
      pruneUnresumableRuns(host.db, this.#backendId);
    } catch {
      // Retried when the backend next connects.
    }
    void this.#deliverExits();
  }

  // Interrupted runs resume when the backend connects, so all that's
  // left is handing on detached execs' exits that haven't been taken.
  async recover(): Promise<void> {
    await this.#deliverExits();
  }

  // Mark the run detached, unless it has already ended. One transaction,
  // so the run can't end between the check and the mark: either its
  // exit goes to `onDetachedExit`, or the caller reads its result. A run
  // detached with `keepUntilAttached` is kept once it ends, too.
  async detachExec(input: { id: string; keepUntilAttached?: boolean }): Promise<boolean> {
    assertExecutionId(input.id);
    if (this.#options.onDetachedExit === undefined) {
      throw new Error(`Backend ${this.#backendId} can't detach execs without onDetachedExit.`);
    }
    await this.#started(input.id);
    const record = this.#recordFor(input.id);
    if (record === undefined) {
      throw runtimeError("ENOENT", `no such execution: ${input.id}`);
    }
    if (record.status !== "running") return false;
    return this.#host.db.transactionSync(() => {
      const row = this.#host.db.one<{ status: string }>(
        `SELECT status FROM workspace_runtime_executions WHERE backend = ? AND id = ?`,
        this.#backendId,
        input.id,
      );
      if (row?.status !== "running") return false;
      this.#host.db.run(
        `UPDATE workspace_runtime_executions SET detached = 1, kept = ? WHERE backend = ? AND id = ?`,
        input.keepUntilAttached === true ? 1 : 0,
        this.#backendId,
        input.id,
      );
      return true;
    });
  }

  // Clear the run's detached mark, unless it has already exited. One
  // transaction, like detachExec(), so the run can't exit between the
  // check and the change: true means its exit goes to whoever reads it,
  // false that it went, or goes, to `onDetachedExit`. A run that was
  // never detached has nothing to take back, and its exit goes to its
  // readers. A kept run that ended is taken back whole: its result is
  // the reader's, `onDetachedExit` isn't told if it hasn't been yet, and
  // retention counts from now.
  async attachExec(input: { id: string }): Promise<boolean> {
    assertExecutionId(input.id);
    if (this.#options.onDetachedExit === undefined) {
      throw new Error(`Backend ${this.#backendId} can't detach execs without onDetachedExit.`);
    }
    const record = this.#recordFor(input.id);
    if (record === undefined) {
      throw runtimeError("ENOENT", `no such execution: ${input.id}`);
    }
    return this.#host.db.transactionSync(() => {
      const row = this.#host.db.one<{ status: string; detached: number; kept: number }>(
        `SELECT status, detached, kept FROM workspace_runtime_executions
         WHERE backend = ? AND id = ?`,
        this.#backendId,
        input.id,
      );
      if (row === undefined) throw runtimeError("ENOENT", `no such execution: ${input.id}`);
      if (row.status !== "running" || record.status !== "running") {
        if (row.detached !== 1) return true;
        if (row.kept !== 1) return false;
        this.#host.db.run(
          `UPDATE workspace_runtime_executions SET detached = 0, kept = 0, finished_at = ?
           WHERE backend = ? AND id = ?`,
          Date.now(),
          this.#backendId,
          input.id,
        );
        this.#host.db.run(
          `DELETE FROM workspace_runtime_detached_exits WHERE backend = ? AND execution_id = ?`,
          this.#backendId,
          input.id,
        );
        return true;
      }
      // Its reader gets its result, so it isn't kept either.
      this.#host.db.run(
        `UPDATE workspace_runtime_executions SET detached = 0, kept = 0 WHERE backend = ? AND id = ?`,
        this.#backendId,
        input.id,
      );
      return true;
    });
  }

  #hasUndeliveredExit(id: string): boolean {
    return (
      this.#host.db.one<{ found: number }>(
        `SELECT 1 AS found FROM workspace_runtime_detached_exits
         WHERE backend = ? AND execution_id = ?`,
        this.#backendId,
        id,
      ) !== undefined
    );
  }

  #isDetached(id: string): boolean {
    try {
      return (
        this.#host.db.one<{ detached: number }>(
          `SELECT detached FROM workspace_runtime_executions WHERE backend = ? AND id = ?`,
          this.#backendId,
          id,
        )?.detached === 1
      );
    } catch {
      return false;
    }
  }

  // Hand `onDetachedExit` every saved exit it hasn't taken yet, and
  // delete each one it takes. One it throws on stays for the next pass.
  async #deliverExits(): Promise<void> {
    const { onDetachedExit } = this.#options;
    if (onDetachedExit === undefined) return;
    let rows: Array<{ execution_id: string; data: string }>;
    try {
      rows = this.#host.db.all<{ execution_id: string; data: string }>(
        `SELECT execution_id, data FROM workspace_runtime_detached_exits WHERE backend = ?`,
        this.#backendId,
      );
    } catch {
      return;
    }
    await Promise.all(
      rows
        .filter((row) => !this.#delivering.has(row.execution_id))
        .map(async ({ execution_id: id, data }) => {
          this.#delivering.add(id);
          try {
            // After the current call, so a slow hook can't hold up the
            // run that just ended.
            await Promise.resolve();
            await onDetachedExit(JSON.parse(data) as WorkspaceRuntimeExecExit);
            this.#host.db.run(
              `DELETE FROM workspace_runtime_detached_exits WHERE backend = ? AND execution_id = ?`,
              this.#backendId,
              id,
            );
          } catch (error) {
            console.error({ message: "onDetachedExit failed", id, error: String(error) });
          } finally {
            this.#delivering.delete(id);
          }
        }),
    );
  }

  // What `onDetachedExit` hears about a run that ended with these events.
  #execExit(
    record: ExecutionRecord,
    status: Exclude<ExecutionRecord["status"], "running">,
    events: readonly WorkspaceRuntimeEvent[],
  ): WorkspaceRuntimeExecExit {
    const all = [...record.events, ...events];
    const exit = all.filter((event) => event.name === "exit").at(-1);
    return {
      id: record.id,
      backend: this.#backendId,
      status,
      exitCode: exit?.name === "exit" ? exit.code : 1,
      ...(exit?.name === "exit" && exit.result !== undefined ? { result: exit.result } : {}),
      metadata: this.#metadataOf(record.id),
      stdout: outputTail(all, "stdout"),
      stderr: outputTail(all, "stderr"),
      exitedAt: Date.now(),
    };
  }

  // Start a run the restart interrupted again, if it asked for that and
  // still can, or settle it as failed.
  #resumeInterrupted(id: string) {
    const record = this.#loadRecord(id);
    if (record?.status !== "running") return;
    this.#records.set(id, record);
    const saved = this.#loadResume(record);
    if (saved === undefined) return;
    record.execution = this.#execution(id, saved.start.metadata);
    // A run waiting for an answer resumes once it has every one. One that
    // never could is failed now, so nobody is asked for an answer that
    // would do nothing.
    if (saved.waitingSince !== null) {
      if (!this.#startedOnThisRuntime(saved.start)) {
        this.#failInterrupted(record, RUNTIME_CHANGED_MESSAGE, true);
        return;
      }
      record.waiting = "released";
      return;
    }
    // Attempts count from the last call the run journaled, so a long run
    // isn't failed by interruptions spread across it. Its timeout still
    // bounds how long it can keep going.
    const progressed = journaledCalls(this.#host.db, this.#backendId, id) > saved.callsAtAttempt;
    const attempt = progressed ? 1 : saved.attempt;
    if (attempt >= MAX_INTERRUPT_ATTEMPTS) {
      this.#failInterrupted(
        record,
        `Execution was interrupted ${attempt} times without making progress and won't be started again.`,
      );
      return;
    }
    // Its last answer may have come before the restart, while it was
    // being released. It starts again for that answer, so it's resumed,
    // but still counts as an attempt, so a run that keeps failing before
    // it gets back to the answered call isn't started forever.
    const answered = hasAnsweredCall(this.#host.db, this.#backendId, id);
    this.#queueRelaunch(record, { ...saved, attempt }, true, answered);
  }

  #loadResume(record: ExecutionRecord) {
    let saved: ReturnType<typeof loadResume>;
    try {
      saved = loadResume(this.#host.db, this.#backendId, record.id);
    } catch {
      saved = undefined;
    }
    if (saved === undefined) {
      this.#failInterrupted(
        record,
        "Execution was interrupted when its Workspace runtime restarted.",
      );
    }
    return saved;
  }

  // `wasWaiting` keeps the reason for a `respond()` that comes after the
  // run itself is gone.
  #failInterrupted(record: ExecutionRecord, message: string, wasWaiting = false) {
    this.#finish(
      record,
      "failed",
      [
        {
          id: record.id,
          seq: record.events.length + 1,
          name: "stderr",
          value: new TextEncoder().encode(`${message}\n`),
        },
        { id: record.id, seq: record.events.length + 2, name: "exit", code: 1 },
      ],
      wasWaiting ? message : undefined,
    );
  }

  // Whether a run can resume here: only on the runtime it started on.
  #startedOnThisRuntime(start: ResumeStart): boolean {
    return start.version === JOURNAL_VERSION && start.fingerprint === this.#fingerprint();
  }

  // Queue a run to start again, on the runtime code it started on.
  // Resuming after an answer isn't an attempt. A run that starts again
  // for its answers is `resumed`, and `onResumed` hears about it.
  #queueRelaunch(
    record: ExecutionRecord,
    saved: NonNullable<ReturnType<typeof loadResume>>,
    counts: boolean,
    resumed: boolean,
  ) {
    if (!this.#startedOnThisRuntime(saved.start)) {
      this.#failInterrupted(record, RUNTIME_CHANGED_MESSAGE);
      return;
    }
    this.#recoveryQueue.push(() => {
      if (record.status !== "running" || record.finalization) return;
      this.#recovering.add(record.id);
      this.#relaunch(record, saved, counts, resumed);
    });
  }

  // A call interrupted to wait for an answer. Let the run's other calls
  // finish and be journaled, then release its isolate. The run stays
  // running and resumes once every waiting call is answered.
  async #release(record: ExecutionRecord) {
    const { bridge } = record;
    if (record.waiting !== undefined || bridge === undefined) return;
    record.waiting = "releasing";
    await bridge.quiesce();
    // It may have settled meanwhile, for example by failing on its own.
    if (record.status !== "running" || record.finalization) return;
    // From here the bridge is off the record, so a run that ends
    // meanwhile can't drain it, and waits for this instead.
    const releasing = this.#releaseIsolate(record, bridge);
    record.releasing = releasing;
    await releasing;
    record.releasing = undefined;
    if (record.status !== "running" || record.finalization) return;
    record.waiting = "released";
    this.#markSettled(record.id);
    this.#notifyPaused(record);
    this.#resumeIfAnswered(record);
  }

  async #releaseIsolate(record: ExecutionRecord, bridge: WorkspaceRuntimeBridge) {
    record.bridge = undefined;
    record.control?.cancel();
    const ended = record.control?.ended;
    // Only until the isolate stops: its completion callbacks may be
    // settling this run, and that waits for this release.
    await record.control?.stopped;
    await bridge.cancelAndDrain().catch(() => undefined);
    record.control = undefined;
    record.journal = undefined;
    // What the run let go of finishes, and the instances close, before
    // the run counts as released, so an answer that arrives meanwhile
    // can't resume it under them. They go together, since a stream's
    // cancel may wait for an instance to close. A run that ended while
    // its host calls drained closes them as it ends.
    const lettingGo = bridge.finishLettingGo();
    if (record.status !== "running" || record.finalization) return lettingGo;
    await Promise.all([
      lettingGo,
      this.#closeInstances(record, "paused"),
      this.#awaitEnded(record, ended),
    ]);
  }

  // Wait up to `maxHostCallMs` for the call into a released run's
  // Dynamic Worker to return, since an open call keeps the Durable
  // Object in memory. One that takes longer is reported, and the run
  // pauses anyway.
  async #awaitEnded(record: ExecutionRecord, ended: Promise<void> | undefined) {
    if (ended === undefined) return;
    const timeoutMs = this.#options.maxHostCallMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), timeoutMs);
    });
    try {
      if (await Promise.race([ended.then(() => false), late])) {
        console.error({ message: "Dynamic Worker call did not end", id: record.id, timeoutMs });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  // Close what the run's scope holds, all at
  // once, and wait for them up to `maxHostCallMs`. A close that
  // throws or runs late is reported and otherwise ignored. Returns what
  // they logged, cut to what is left of the run's output limit.
  async #closeInstances(
    record: ExecutionRecord,
    reason: WorkspaceModuleScopeEnd["reason"],
  ): Promise<Uint8Array[]> {
    const instances = record.instances;
    record.instances = undefined;
    if (instances === undefined || instances.size === 0) return [];
    const output = closeOutput(
      Math.max(0, this.#options.maxStdioBytes - stdioBytes(record.events)),
    );
    let open = true;
    const timeoutMs = this.#options.maxHostCallMs;
    const controller = new AbortController();
    const deadline = Date.now() + timeoutMs;
    const settled = Promise.all(
      [...instances].map(async ([specifier, started]) => {
        // Each instance's log closes when its close returns, even while
        // another module's close is still running.
        let active = true;
        const log = (text: string) => {
          if (open && active) output.write(String(text));
        };
        try {
          // An instance whose start failed has nothing to close.
          const instance = await started.catch(() => undefined);
          await instance?.close?.(
            Object.freeze(
              reason === "paused"
                ? { reason, signal: controller.signal, deadline }
                : { reason, signal: controller.signal, deadline, log },
            ),
          );
        } catch (error) {
          console.error({
            message: "Host module close failed",
            module: moduleOfInstance(specifier),
            instance: specifier,
            reason,
            id: record.id,
            error: String(error),
          });
        } finally {
          active = false;
        }
      }),
    ).then(() => false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), timeoutMs);
    });
    try {
      if (await Promise.race([settled, late])) {
        controller.abort(new Error(`Host module close passed its ${timeoutMs}ms deadline.`));
        console.error({ message: "Host module close timed out", reason, id: record.id, timeoutMs });
      }
    } finally {
      open = false;
      clearTimeout(timer);
    }
    return output.written();
  }

  // Settle a run held in memory. Its scoped instances close once
  // its host calls have settled, and what they log goes ahead of the
  // run's last events, in the same transaction as its terminal state,
  // so a restart can't replay the run against output it never wrote.
  async #end(
    record: ExecutionRecord,
    status: "completed" | "failed" | "cancelled",
    tail: TailEvent[],
  ) {
    // A run released for an interrupt ends once its released calls and
    // closes are done.
    if (record.releasing !== undefined) await record.releasing;
    const [logged] = await Promise.all([
      record.instances?.size ? this.#closeInstances(record, status) : [],
      record.bridge?.finishLettingGo(),
    ]);
    const events: TailEvent[] = [
      ...logged.map((value) => ({ name: "stderr" as const, value })),
      ...tail,
    ];
    this.#finish(
      record,
      status,
      events.map((event, index) => ({
        ...event,
        id: record.id,
        seq: record.events.length + 1 + index,
      })),
    );
  }

  #notifyWait(record: ExecutionRecord, call: { seq: number; payload: unknown; since: number }) {
    const { onWait } = this.#options;
    if (onWait === undefined) return;
    const pending: WorkspaceRuntimePendingCall = {
      id: record.id,
      backend: this.#backendId,
      callId: this.#answerId(record.id, call.seq),
      payload: call.payload as WorkspaceRuntimeValue,
      since: call.since,
      metadata: this.#metadataOf(record.id),
      // It starts to pause now.
      paused: false,
    };
    // After the current call, so the hook can't hold up the run's release.
    void Promise.resolve()
      .then(() => onWait(pending))
      .catch((error: unknown) => {
        console.error({ message: "onWait failed", id: record.id, error: String(error) });
      });
  }

  // Tell `onPaused` about a run that has just paused, unless
  // every answer came while it was, and it's about to carry on.
  #notifyPaused(record: ExecutionRecord) {
    const { onPaused } = this.#options;
    if (onPaused === undefined) return;
    let waiting: WorkspaceRuntimePendingCall[];
    try {
      waiting = this.#pendingCalls(record.id);
    } catch (error) {
      console.error({ message: "onPaused failed", id: record.id, error: String(error) });
      return;
    }
    if (waiting.length === 0) return;
    const exec: WorkspaceRuntimePausedExec = {
      id: record.id,
      backend: this.#backendId,
      metadata: this.#metadataOf(record.id),
      waiting,
    };
    // After the current call, so the hook can't hold up the run's resume.
    void Promise.resolve()
      .then(() => onPaused(exec))
      .catch((error: unknown) => {
        console.error({ message: "onPaused failed", id: record.id, error: String(error) });
      });
  }

  #resumeIfAnswered(record: ExecutionRecord) {
    if (record.status !== "running" || record.waiting !== "released") return;
    const saved = this.#loadResume(record);
    if (saved === undefined || saved.waitingSince !== null) return;
    this.#queueRelaunch(record, saved, false, true);
    this.#drainRecoveries();
  }

  async pending(): Promise<Omit<WorkspaceRuntimePendingCall, "backend">[]> {
    return this.#pendingCalls().map(({ backend: _, ...call }) => call);
  }

  // Every run's waiting calls, or one run's.
  #pendingCalls(id?: string): WorkspaceRuntimePendingCall[] {
    const calls = waitingCalls(this.#host.db, this.#backendId, id).filter((call) => {
      // A run that ended without its end being saved has calls left over.
      const record = this.#records.get(call.id);
      return record === undefined || record.status === "running";
    });
    return calls.map((call) => {
      // A run waiting across a restart was released, so it's paused, when
      // the backend connected, and one with no record has nothing running.
      const waiting = this.#records.get(call.id)?.waiting;
      return {
        id: call.id,
        backend: this.#backendId,
        callId: this.#answerId(call.id, call.seq),
        payload: call.payload as WorkspaceRuntimeValue,
        since: call.since,
        metadata: this.#metadataOf(call.id),
        paused: waiting === undefined ? !this.#records.has(call.id) : waiting === "released",
      };
    });
  }

  // The id `respond()` takes to answer a waiting call. A run id can be
  // used again, so it names the run's start too, and an answer meant for
  // an earlier run never reaches a later one. It isn't the `callId` the
  // host function gets, which is an idempotency key and has to stay the
  // same across versions. A run an older version started keeps the id
  // that version gave out.
  #answerId(id: string, seq: number): string {
    const token = this.#host.db.one<{ answer_token: string | null }>(
      `SELECT answer_token FROM workspace_runtime_executions WHERE backend = ? AND id = ?`,
      this.#backendId,
      id,
    )?.answer_token;
    return typeof token === "string" ? `${id}:${token}:${seq}` : `${id}:${seq}`;
  }

  // A run's metadata. A running record in memory has it with its
  // execution. Otherwise it's read from the run's row, or, for a run
  // saved before the row kept it, from its saved start.
  #metadataOf(id: string): WorkspaceExecutionMetadata {
    const known = this.#records.get(id)?.execution;
    if (known !== undefined) return known.metadata;
    let metadata: Record<string, string> | undefined;
    try {
      const row = this.#host.db.one<{ metadata: string | null }>(
        `SELECT metadata FROM workspace_runtime_executions WHERE backend = ? AND id = ?`,
        this.#backendId,
        id,
      );
      metadata =
        typeof row?.metadata === "string"
          ? (JSON.parse(row.metadata) as Record<string, string>)
          : loadResume(this.#host.db, this.#backendId, id)?.start.metadata;
    } catch {
      metadata = undefined;
    }
    return this.#execution(id, metadata).metadata;
  }

  // What host module calls of a run are told about it, frozen so one
  // module can't change what another sees.
  #execution(id: string, metadata: Record<string, string> | undefined): WorkspaceModuleExecution {
    return Object.freeze({
      id,
      metadata: Object.freeze({ ...metadata }),
    });
  }

  async respond(input: { id: string; callId: string; answer: WorkspaceRuntimeValue }) {
    assertExecutionId(input.id);
    assertRuntimeValue(input.answer);
    const record = this.#recordFor(input.id);
    const seq =
      record?.status === "running"
        ? waitingCalls(this.#host.db, this.#backendId, input.id).find(
            (call) => this.#answerId(input.id, call.seq) === input.callId,
          )?.seq
        : undefined;
    const waiting =
      seq !== undefined
        ? this.#host.db.transactionSync(() =>
            answerCall(this.#host.db, this.#backendId, input.id, seq, input.answer),
          )
        : undefined;
    if (record === undefined || waiting === undefined) {
      const reason =
        record?.status === "running"
          ? undefined
          : unresumableRunReason(this.#host.db, this.#backendId, input.id);
      if (reason !== undefined) {
        throw runtimeError(
          "ENOTWAITING",
          `execution ${input.id} failed and can't take an answer to call ${input.callId}: ${reason}`,
        );
      }
      throw runtimeError(
        "ENOTWAITING",
        `execution ${input.id} has no call ${input.callId} waiting for an answer`,
      );
    }
    if (waiting === 0) this.#resumeIfAnswered(record);
  }

  // A Durable Object can run only so many Dynamic Workers at once, and
  // new executions need some of them, so interrupted runs start a few at
  // a time. Each one that settles lets the next start.
  #drainRecoveries() {
    while (this.#recovering.size < MAX_CONCURRENT_RECOVERIES) {
      const next = this.#recoveryQueue.shift();
      if (next === undefined) return;
      next();
    }
  }

  #relaunch(
    record: ExecutionRecord,
    { policy, attempt, start, waitedMs }: NonNullable<ReturnType<typeof loadResume>>,
    counts: boolean,
    resumed: boolean,
  ) {
    const id = record.id;
    const fail = (message: string) => this.#failInterrupted(record, message);
    // A run's timeout counts from when it first started, including the
    // time it spent interrupted or waiting to resume, but not the time it
    // waited for answers.
    const remainingMs = start.startedAt + start.timeoutMs + waitedMs - Date.now();
    if (remainingMs <= 0) {
      fail("Execution was interrupted and its timeout passed before it could resume.");
      return;
    }
    record.waiting = undefined;
    try {
      // An answer counts as progress, so the run's attempts start again.
      recordAttempt(
        this.#host.db,
        this.#backendId,
        id,
        counts ? attempt + 1 : 1,
        journaledCalls(this.#host.db, this.#backendId, id),
      );
      let journal: ExecutionJournal | undefined;
      let durable: WorkspaceExecutionContext["durable"];
      if (policy === "replay") {
        journal = this.#journalFor(record);
        durable = { seed: start.seed, startedAt: start.startedAt, schedule: journal.schedule() };
        record.replayed = {
          stdout: { bytes: recordedOutput(record.events, "stdout"), offset: 0 },
          stderr: { bytes: recordedOutput(record.events, "stderr"), offset: 0 },
        };
      } else {
        this.#append(record, {
          id,
          seq: record.events.length + 1,
          name: "stderr",
          value: new TextEncoder().encode(
            "Execution restarted from the beginning after its Workspace runtime was interrupted.\n",
          ),
        });
      }
      // Told only once its isolate has started: a run that can't start
      // again fails instead.
      const onStarted = resumed ? () => this.#notifyResumed(record) : undefined;
      void this.#launch(
        record,
        {
          capability: this.#capability(),
          modules: start.modules,
          entryName: start.entryName,
          input: start.input,
          context: {
            env: start.env,
            cwd: start.cwd,
            stdin: fromBase64(start.stdin),
            ...(durable === undefined ? {} : { durable }),
          },
          timeoutMs: remainingMs,
          cpuMs: start.cpuMs,
          journal,
          // The objects the saved modules were described, or for a run saved before they were
          // kept, the backend's own.
          exportedObjects:
            start.exports === undefined
              ? this.#exportedObjects
              : new Map(
                  decodeValue(start.exports) as Array<[string, { kind: string; state: unknown }]>,
                ),
        },
        onStarted,
      );
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  #notifyResumed(record: ExecutionRecord) {
    const { onResumed } = this.#options;
    if (onResumed === undefined) return;
    const exec: WorkspaceRuntimeResumedExec = {
      id: record.id,
      backend: this.#backendId,
      metadata: this.#metadataOf(record.id),
    };
    // After the current call, so the hook can't hold up the run.
    void Promise.resolve()
      .then(() => onResumed(exec))
      .catch((error: unknown) => {
        console.error({ message: "onResumed failed", id: record.id, error: String(error) });
      });
  }

  // What a run depends on to replay the same way. A run resumes only on
  // the same. The runtime's own code is covered by REPLAY_VERSION, so an
  // upgrade that doesn't change replay doesn't fail interrupted runs.
  #fingerprint(): string {
    return fingerprint([
      String(REPLAY_VERSION),
      String(this.#options.maxStdioBytes),
      String(this.#options.maxCapabilityBytes),
      this.#options.compatibilityDate,
      this.#options.compatibilityFlags.join(","),
    ]);
  }

  #journalFor(record: ExecutionRecord): ExecutionJournal {
    return new ExecutionJournal(this.#host.db, this.#backendId, record.id, (message) =>
      this.#diverge(record, message),
    );
  }

  // A replayed run called something its journal doesn't hold. Stop it
  // now, before it acts on a state the journal can't account for.
  #diverge(record: ExecutionRecord, message: string) {
    if (record.status !== "running" || record.finalization) return;
    record.control?.cancel();
    void this.#finalize(record, message);
  }

  #capability(): WorkspaceRuntimeCapability {
    return new WorkspaceRuntimeCapability(
      this.#host.fs,
      this.#options.root,
      this.#options.access,
      this.#options.maxCapabilityBytes,
      this.#options.maxDirectoryEntries,
    );
  }

  // Parsing a large bundle on every run would be wasteful, so source
  // modules are prepared once, on the first run that needs them.
  #preparedSourceModules(): Readonly<Record<string, string>> {
    this.#sourceModules ??= prepareSourceModules(
      this.#options.modules.source,
      new Set([...this.#options.modules.host.keys(), ...this.#options.modules.codemode.keys()]),
      this.#options.scheme,
    );
    return this.#sourceModules;
  }

  async exec(input: ModuleExecutionInput): Promise<ModuleExecutionEnvelope> {
    if (this.#closed) throw runtimeError("ECLOSED", "CodemodeBackend is closed");
    const id = input.id ?? crypto.randomUUID();
    assertExecutionId(id);
    this.#prune();
    if (this.#starting.has(id)) {
      throw runtimeError("EEXEC_BUSY", `execution ${id} is already starting`);
    }
    const existing = this.#recordFor(id);
    if (existing?.status === "running") {
      throw runtimeError("EEXEC_BUSY", `execution ${id} is already running`);
    }
    if (existing) throw runtimeError("EEXEC_EXISTS", `execution ${id} already exists`);
    // A disposed or pruned exec frees its id, but an exit it left for
    // onDetachedExit still holds it: a new exec's exit would replace it.
    if (this.#hasUndeliveredExit(id)) {
      throw runtimeError(
        "EEXEC_EXISTS",
        `execution ${id} already exists: onDetachedExit hasn't taken its exit yet`,
      );
    }

    const timeoutMs = input.timeoutMs ?? this.#options.defaultTimeoutMs;
    assertPositiveFinite(timeoutMs, "timeoutMs");
    if (timeoutMs > this.#options.maxTimeoutMs) {
      throw new Error(
        `Workspace runtime timeout cannot exceed ${this.#options.maxTimeoutMs} milliseconds.`,
      );
    }
    const inputValue = input.input ?? null;
    assertRuntimeValue(inputValue);
    assertEncodedSize(inputValue, this.#options.maxInputBytes, "input");
    const stdinBytes = normalizeStdin(input.stdin);
    if (stdinBytes.byteLength > this.#options.maxStdinBytes) {
      throw new Error(`Workspace runtime stdin exceeds ${this.#options.maxStdinBytes} bytes.`);
    }
    assertStringRecord(input.env, this.#options.maxEnvBytes, "env");
    assertStringRecord(input.metadata, MAX_METADATA_BYTES, "metadata");
    const policy = input.onInterrupt ?? this.#options.onInterrupt;
    assertInterruptPolicy(policy);
    if (new TextEncoder().encode(input.source).byteLength > this.#options.maxSourceBytes) {
      throw new Error(`Workspace runtime source exceeds ${this.#options.maxSourceBytes} bytes.`);
    }
    // There is no cap on concurrent executions here: the platform limits
    // concurrent Dynamic Workers itself and reports that limit as the
    // execution's error.
    this.#pendingStarts += 1;
    let started = () => {};
    this.#starting.set(id, new Promise<void>((resolve) => (started = resolve)));
    try {
      if (this.#options.access === "read-write")
        await ensureDirectory(this.#host.fs, this.#options.root);
      const capability = this.#capability();
      const graph = await buildModuleGraph({
        source: input.source,
        cwd: input.cwd ?? this.#options.root,
        capability,
        configuredModules: this.#preparedSourceModules(),
        hostModules: this.#hostModuleExports,
        hostObjects: this.#hostObjects,
        codemodeModules: this.#codemodeModules,
        emptyHostModules: this.#emptyHostModules,
        nodeModules: hasNodeModules(this.#options.compatibilityFlags),
        maxSourceBytes: this.#options.maxSourceBytes,
        maxCapabilityBytes: this.#options.maxCapabilityBytes,
        maxFetchBufferBytes: this.#options.maxFetchBufferBytes,
        scheme: this.#options.scheme,
      });
      if (this.#closed) {
        throw runtimeError("ECLOSED", "CodemodeBackend closed during module loading");
      }
      const record: ExecutionRecord = {
        id,
        execution: this.#execution(id, input.metadata),
        events: [],
        subscribers: new Set(),
        status: "running",
      };
      try {
        forgetUnresumableRun(this.#host.db, this.#backendId, id);
        this.#host.db.run(
          `INSERT INTO workspace_runtime_executions
             (backend, id, status, created_at, finished_at, metadata, answer_token)
           VALUES (?, ?, 'running', ?, NULL, ?, ?)`,
          this.#backendId,
          id,
          Date.now(),
          input.metadata === undefined ? null : JSON.stringify(input.metadata),
          crypto.randomUUID(),
        );
      } catch (error) {
        const durable = this.#recordFor(id);
        if (durable?.status === "running") {
          throw runtimeError("EEXEC_BUSY", `execution ${id} is already running`);
        }
        if (durable) throw runtimeError("EEXEC_EXISTS", `execution ${id} already exists`);
        throw error;
      }
      this.#records.set(id, record);
      const context: WorkspaceExecutionContext = {
        env: input.env ?? {},
        cwd: input.cwd ?? this.#options.root,
        stdin: stdinBytes,
      };
      const cpuMs = Math.min(timeoutMs, this.#options.maxCpuMs);
      let journal: ExecutionJournal | undefined;
      try {
        if (policy !== "fail") {
          const startedAt = Date.now();
          const seed = [...crypto.getRandomValues(new Uint8Array(32))]
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join("");
          saveResume(this.#host.db, this.#backendId, id, policy, {
            version: JOURNAL_VERSION,
            modules: graph.modules,
            entryName: graph.entryName,
            input: inputValue,
            env: context.env,
            cwd: context.cwd,
            stdin: toBase64(stdinBytes),
            timeoutMs,
            cpuMs,
            startedAt,
            seed,
            fingerprint: this.#fingerprint(),
            metadata: { ...input.metadata },
            exports: encodeValue([...this.#exportedObjects]),
          });
          if (policy === "replay") {
            journal = this.#journalFor(record);
            context.durable = { seed, startedAt, schedule: [] };
          }
        }
      } catch (error) {
        await this.#finalize(record, error instanceof Error ? error.message : String(error));
        return { id, events: this.#stream(record) };
      }
      await this.#launch(record, {
        capability,
        modules: graph.modules,
        entryName: graph.entryName,
        input: inputValue,
        context,
        timeoutMs,
        cpuMs,
        journal,
        exportedObjects: this.#exportedObjects,
      });
      return { id, events: this.#stream(record) };
    } finally {
      this.#starting.delete(id);
      started();
      this.#pendingStarts -= 1;
      if (this.#pendingStarts === 0) {
        for (const resolve of this.#pendingStartWaiters) resolve();
        this.#pendingStartWaiters.clear();
      }
    }
  }

  // What a scope's bridge needs to start scoped contexts and to have
  // live objects disposed with the scope. Both go in the record's
  // instances, which close when the scope ends. A scoped context starts
  // the first time a method reads it, and reads meanwhile share that start.
  #scopeIntegrations(record: ExecutionRecord, execution: WorkspaceModuleExecution) {
    const instances = new Map<string, Promise<ScopeInstance>>();
    record.instances = instances;
    return {
      scopedContext: (specifier: string, name: string, signal: AbortSignal) => {
        const key = `context:${specifier}#${name}`;
        let started = instances.get(key) as Promise<ScopedContextInstance> | undefined;
        if (started === undefined) {
          const context = this.#codemodeModules
            .get(specifier)
            ?.definition.contexts.find((item) => item.scoped && item.name === name);
          if (context === undefined) {
            return Promise.reject(new Error(`${specifier} has no scoped context ${name}.`));
          }
          const scope: WorkspaceModuleScope = Object.freeze({ ...execution, signal });
          const create = context.create as (
            scope: WorkspaceModuleScope,
            host: WorkspaceModuleHost,
          ) => unknown;
          started = Promise.resolve()
            .then(() => create(scope, this.#moduleHost))
            .then((value) => ({
              value,
              close: (end: WorkspaceModuleScopeEnd) => disposeContext(context, value, end),
            }));
          instances.set(key, started);
        }
        return started.then((instance) => instance.value);
      },
      trackDisposable: (key: string, close: (end: WorkspaceModuleScopeEnd) => Promise<void>) => {
        instances.set(key, Promise.resolve({ close }));
      },
      untrackDisposable: (key: string) => {
        instances.delete(key);
      },
    };
  }

  // Start a run's Dynamic Worker. A failure to start settles the run.
  async #launch(
    record: ExecutionRecord,
    spec: {
      capability: WorkspaceRuntimeCapability;
      modules: Record<string, string | { js?: string }>;
      entryName: string;
      input: WorkspaceRuntimeValue;
      context: WorkspaceExecutionContext;
      timeoutMs: number;
      cpuMs: number;
      journal: ExecutionJournal | undefined;
      exportedObjects: ReadonlyMap<string, { readonly kind: string; readonly state: unknown }>;
    },
    // Called once the run's isolate has started: when its runner hands
    // over its output, which it does before it imports the run's code.
    onStarted?: () => void,
  ): Promise<void> {
    this.#markRunning(record.id, spec.timeoutMs);
    let started = onStarted;
    try {
      const execution = record.execution ?? this.#execution(record.id, undefined);
      // A resumed run's execution carries its saved metadata, so a gateway
      // function picks the same gateway as it did when the run started.
      const egress = egressForExecution(this.#options.egress, execution);
      const bridge = new WorkspaceRuntimeBridge(spec.capability, {
        hostModules: this.#hostModuleFunctions,
        codemodeModules: this.#codemodeModules,
        exportedObjects: spec.exportedObjects,
        ...this.#scopeIntegrations(record, execution),
        maxPayloadBytes: this.#options.maxCapabilityBytes,
        maxCallDurationMs: this.#options.maxHostCallMs,
        maxConcurrentCalls: this.#options.maxConcurrentCapabilityCalls,
        maxCalls: this.#options.maxCapabilityCalls,
        maxTotalRequestBytes: this.#options.maxCapabilityRequestBytes,
        maxTotalResponseBytes: this.#options.maxCapabilityResponseBytes,
        maxStreamBytes: this.#options.maxStreamBytes,
        maxResultBytes: this.#options.maxResultBytes,
        onAttachOutput: (readable) => {
          const once = started;
          started = undefined;
          once?.();
          return this.#pumpFrames(record, readable);
        },
        execution,
        onWait: (call) => {
          this.#notifyWait(record, call);
          void this.#release(record);
        },
        ...hostEgressFetch(egress),
        ...(spec.journal === undefined ? {} : { journal: spec.journal }),
      });
      record.bridge = bridge;
      record.journal = spec.journal;
      record.control = startJavaScriptExecution({
        loader: this.#options.loader,
        modules: spec.modules,
        entryName: spec.entryName,
        input: spec.input,
        context: spec.context,
        bridge,
        timeoutMs: spec.timeoutMs,
        cpuMs: spec.cpuMs,
        egress,
        compatibilityDate: this.#options.compatibilityDate,
        compatibilityFlags: this.#options.compatibilityFlags,
        maxStdioBytes: this.#options.maxStdioBytes,
        maxSourceBytes: this.#options.maxSourceBytes,
        onComplete: () => this.#finalize(record),
        onError: (message) => this.#finalize(record, message),
      });
      // The completion promise drives finalize (which writes the
      // terminal SQL) and is no longer handed to a host lifetime
      // hook. Observe it so a finalize rejection surfaces as a
      // swallowed error rather than an unhandled rejection in the
      // Durable Object.
      void record.control.completion.catch(() => undefined);
    } catch (error) {
      record.control?.cancel();
      await record.control?.completion.catch(() => undefined);
      await this.#finalize(record, error instanceof Error ? error.message : String(error));
    }
  }

  async getExec(input: { id: string; after?: number | "tail" }): Promise<ModuleExecutionEnvelope> {
    assertExecutionId(input.id);
    await this.#started(input.id);
    this.#prune();
    const record = this.#recordFor(input.id);
    if (!record) throw runtimeError("ENOENT", `no such execution: ${input.id}`);
    return { id: input.id, events: this.#stream(record, input.after) };
  }

  async killExec(input: { id: string }): Promise<void> {
    assertExecutionId(input.id);
    await this.#started(input.id);
    const record = this.#recordFor(input.id);
    if (!record) throw runtimeError("ENOENT", `no such execution: ${input.id}`);
    // Whoever kills a kept run isn't coming back for it. Cleared before
    // it ends, so it never takes the place of a kept run still waiting.
    this.#host.db.run(
      `UPDATE workspace_runtime_executions SET kept = 0 WHERE backend = ? AND id = ?`,
      this.#backendId,
      input.id,
    );
    await this.#cancel(record, "Execution cancelled.\n");
  }

  async disposeExec(input: { id: string }): Promise<void> {
    assertExecutionId(input.id);
    await this.#started(input.id);
    const record = this.#recordFor(input.id);
    if (!record) throw runtimeError("ENOENT", `no such execution: ${input.id}`);
    if (record.status === "running") {
      throw runtimeError("EEXEC_BUSY", `execution ${input.id} is still running`);
    }
    this.#host.db.transactionSync(() => {
      this.#host.db.run(
        `DELETE FROM workspace_runtime_events WHERE backend = ? AND execution_id = ?`,
        this.#backendId,
        input.id,
      );
      this.#host.db.run(
        `DELETE FROM workspace_runtime_executions WHERE backend = ? AND id = ?`,
        this.#backendId,
        input.id,
      );
    });
    this.#records.delete(input.id);
  }

  // A call by id waits for an exec with that id that is starting, so it
  // finds the exec once it exists rather than missing it.
  async #started(id: string): Promise<void> {
    await this.#starting.get(id);
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#pendingStarts > 0) {
      await new Promise<void>((resolve) => this.#pendingStartWaiters.add(resolve));
    }
    const records = [...this.#records.values()];
    const finalizations = records.map((record) =>
      record.status === "running"
        ? this.#cancel(record, "Execution cancelled because its Workspace closed.\n")
        : (record.finalization ?? Promise.resolve()),
    );
    await Promise.allSettled(finalizations);
    for (const record of records) this.#close(record);
    this.#records.clear();
    this.#running.clear();
    this.#syncKeepAlive();
  }

  // An execution normally settles by its timeout. Finalizing then waits
  // for host calls it already accepted, which can take up to
  // `maxHostCallMs` for a well-behaved host module. A run still going past
  // both stops counting, so a host module that never settles can't keep
  // the object in memory indefinitely.
  #markRunning(id: string, timeoutMs: number) {
    this.#running.set(id, Date.now() + timeoutMs + this.#options.maxHostCallMs);
    this.#syncKeepAlive();
  }

  #markSettled(id: string) {
    this.#running.delete(id);
    this.#syncKeepAlive();
    if (this.#recovering.delete(id)) this.#drainRecoveries();
  }

  // Hold the Durable Object in memory while any execution runs. Scheduling
  // the timer is what counts as pending work; when it fires it only drops
  // executions past their keep-alive deadline. See `keepAliveIntervalMs`.
  #syncKeepAlive() {
    if (this.#running.size > 0 && this.#keepAliveIntervalMs > 0) {
      this.#keepAlive ??= setInterval(() => this.#expireKeepAlive(), this.#keepAliveIntervalMs);
    } else if (this.#keepAlive !== undefined) {
      clearInterval(this.#keepAlive);
      this.#keepAlive = undefined;
    }
  }

  #expireKeepAlive() {
    const now = Date.now();
    for (const [id, until] of this.#running) {
      if (now > until) this.#running.delete(id);
    }
    this.#syncKeepAlive();
  }

  get #backendId(): string {
    return this.#options.id ?? "codemode";
  }

  async #cancel(record: ExecutionRecord, message: string): Promise<void> {
    if (record.finalization) return record.finalization;
    if (record.status !== "running") return;
    const finalization = (async () => {
      record.control?.cancel();
      try {
        await record.bridge?.cancelAndDrain();
      } catch (error) {
        await this.#end(record, "failed", failure(error));
        return;
      }
      await this.#end(record, "cancelled", [
        { name: "stderr", value: new TextEncoder().encode(message) },
        { name: "exit", code: 130 },
      ]);
    })();
    record.finalization = finalization;
    return finalization;
  }

  #recordFor(id: string): ExecutionRecord | undefined {
    const cached = this.#records.get(id);
    if (cached) return cached;
    const record = this.#loadRecord(id);
    if (record?.status === "running") {
      // Every live execution is cached before its Dynamic Worker starts,
      // and recovery caches the ones it resumes. A durable running row
      // without a cached record is therefore an orphan left by a failed
      // terminal transaction.
      this.#records.set(id, record);
      this.#finish(record, "failed", [
        {
          id,
          seq: record.events.length + 1,
          name: "stderr",
          value: new TextEncoder().encode(
            "Execution was interrupted when its Workspace runtime restarted or before its terminal state was persisted.\n",
          ),
        },
        { id, seq: record.events.length + 2, name: "exit", code: 1 },
      ]);
    }
    return record;
  }

  #loadRecord(id: string): ExecutionRecord | undefined {
    const row = this.#host.db.one<{ status: ExecutionRecord["status"] }>(
      `SELECT status FROM workspace_runtime_executions WHERE backend = ? AND id = ?`,
      this.#backendId,
      id,
    );
    if (!row) return undefined;
    const events = this.#host.db
      .all<{ seq: number; name: WorkspaceRuntimeEvent["name"]; payload: Uint8Array }>(
        `SELECT seq, name, payload FROM workspace_runtime_events
         WHERE backend = ? AND execution_id = ? ORDER BY seq`,
        this.#backendId,
        id,
      )
      .map((event) => decodeEvent(id, event.seq, event.name, event.payload));
    return { id, status: row.status, events, subscribers: new Set() };
  }

  // Drain the runner's framed output stream live, ingesting each frame
  // as it arrives. Resolves when the stream closes, which is the
  // signal the runner's evaluate awaits before returning.
  async #pumpFrames(record: ExecutionRecord, readable: ReadableStream<Uint8Array>) {
    // A run released for an interrupt has moved on from this attempt, and
    // whatever its isolate writes on the way out isn't the run's output.
    const attempt = record.bridge;
    const reader = decodeRuntimeFrames(readable).getReader();
    try {
      while (true) {
        let next: ReadableStreamReadResult<RuntimeFrame>;
        try {
          next = await reader.read();
        } catch (error) {
          // Timeout or cancellation disposes the Dynamic Worker while this
          // pump may be blocked on read(); the disposed isolate errors the
          // transferred stream and the read rejects. When that rejection
          // arrives after the record has already settled, treat it as a
          // normal end-of-drain. When it arrives while the execution is
          // still running it is re-thrown: on the timeout/cancel path that
          // is harmless (it rejects the already-lost evaluate race, which
          // run.catch swallows, and cancelAndDrain never awaits this pump),
          // while on a genuine mid-run stream fault it correctly surfaces
          // as a failed terminal.
          if (record.status !== "running") break;
          throw error;
        }
        if (next.done || record.bridge !== attempt) break;
        this.#ingestFrame(record, next.value);
      }
    } finally {
      reader.releaseLock();
    }
  }

  // Append a stdout/stderr frame the moment it arrives, so output is
  // observable before user code returns. Result and exit ride the same
  // stream but only settle the terminal state in #finalize.
  #ingestFrame(record: ExecutionRecord, frame: RuntimeFrame) {
    if (record.status !== "running") return;
    // Saved with the output in one transaction, so output never outlives
    // the log of the events that led to it.
    if (frame.log !== undefined) {
      try {
        record.journal?.record(frame.log.from, frame.log.events);
      } catch (error) {
        this.#diverge(record, error instanceof Error ? error.message : String(error));
        return;
      }
    }
    if (frame.name === "stdout" || frame.name === "stderr") {
      let value = frame.value;
      const replayed = record.replayed?.[frame.name];
      if (replayed !== undefined && replayed.offset < replayed.bytes.byteLength) {
        const end = Math.min(replayed.bytes.byteLength, replayed.offset + value.byteLength);
        const expected = replayed.bytes.subarray(replayed.offset, end);
        if (!bytesEqual(value.subarray(0, expected.byteLength), expected)) {
          this.#diverge(
            record,
            "The execution took a different path when it resumed after an interruption: " +
              `it wrote different ${frame.name} from the first time.`,
          );
          return;
        }
        replayed.offset = end;
        value = value.subarray(expected.byteLength);
        if (value.byteLength === 0) return;
      }
      this.#append(record, {
        id: record.id,
        seq: record.events.length + 1,
        name: frame.name,
        value,
      });
    } else {
      record.exitCode = frame.code;
      if ("result" in frame) {
        record.result = frame.result;
        record.hasResult = true;
      }
    }
  }

  #finalize(record: ExecutionRecord, errorMessage?: string): Promise<void> {
    if (record.finalization) return record.finalization;
    if (record.status !== "running") return Promise.resolve();
    // Its isolate ending for an interrupt isn't the run ending.
    if (record.waiting === "released") return Promise.resolve();
    const finalization = this.#finalizeOnce(record, errorMessage);
    record.finalization = finalization;
    return finalization;
  }

  async #finalizeOnce(record: ExecutionRecord, errorMessage?: string) {
    const expected = record.journal?.expectedCall();
    if (errorMessage === undefined && expected !== undefined) {
      errorMessage =
        "The execution took a different path when it resumed after an interruption: " +
        `it finished without calling ${expected} again.`;
    }
    const unwritten = (["stdout", "stderr"] as const).find((name) => {
      const replayed = record.replayed?.[name];
      return replayed !== undefined && replayed.offset < replayed.bytes.byteLength;
    });
    if (errorMessage === undefined && unwritten !== undefined) {
      errorMessage =
        "The execution took a different path when it resumed after an interruption: " +
        `it finished without writing all the ${unwritten} it wrote the first time.`;
    }
    try {
      await record.bridge?.cancelAndDrain();
    } catch (error) {
      await this.#end(record, "failed", failure(error));
      return;
    }
    if (errorMessage !== undefined) {
      await this.#end(
        record,
        "failed",
        failure(truncateUtf8(errorMessage, Math.max(0, this.#options.maxStdioBytes - 1))),
      );
      return;
    }
    // No exit frame means the runner never reported a terminal state:
    // the output stream closed early, a frame write was dropped, or the
    // isolate crashed. Settle as a failure rather than a silent exit 0
    // with no result.
    if (record.exitCode === undefined) {
      await this.#end(record, "failed", failure("Execution ended without reporting a result."));
      return;
    }
    const exitCode = record.exitCode;
    const exit: TailEvent =
      exitCode === 0 && record.hasResult
        ? { name: "exit", code: exitCode, result: record.result as WorkspaceRuntimeValue }
        : { name: "exit", code: exitCode };
    await this.#end(record, exitCode === 0 ? "completed" : "failed", [exit]);
  }

  #stream(record: ExecutionRecord, after?: number | "tail") {
    const afterSeq = after === "tail" ? (record.events.at(-1)?.seq ?? 0) : (after ?? 0);
    let released = false;
    const subscriber: ExecutionSubscriber = {
      controller: undefined as never,
      index: record.events.findIndex((event) => event.seq > afterSeq),
      release: () => {
        if (released) return;
        released = true;
        const remaining = (this.#activeStreams.get(record.id) ?? 1) - 1;
        if (remaining === 0) this.#activeStreams.delete(record.id);
        else this.#activeStreams.set(record.id, remaining);
      },
    };
    if (subscriber.index === -1) subscriber.index = record.events.length;
    // Refused here rather than as a stream that fails on its first read,
    // so a caller with a handle knows it can read the run. The exec tool
    // takes a detached run back before it reads it, and a run taken back
    // for a read that fails would end with nobody told.
    const activeStreams = this.#activeStreams.get(record.id) ?? 0;
    if (activeStreams >= this.#options.maxExecutionSubscribers) {
      throw runtimeError(
        "EEXEC_BUSY",
        `execution ${record.id} has too many active event subscribers`,
      );
    }
    return new ReadableStream<WorkspaceRuntimeEvent>({
      start: (controller) => {
        subscriber.controller = controller;
        this.#activeStreams.set(record.id, activeStreams + 1);
        if (record.status === "running") record.subscribers.add(subscriber);
      },
      pull: () => this.#pump(record, subscriber),
      cancel: () => {
        record.subscribers.delete(subscriber);
        subscriber.release();
      },
    });
  }

  #append(record: ExecutionRecord, event: WorkspaceRuntimeEvent) {
    this.#persistEvent(record.id, event);
    this.#publishEvent(record, event);
  }

  #finish(
    record: ExecutionRecord,
    status: Exclude<ExecutionRecord["status"], "running">,
    events: WorkspaceRuntimeEvent[],
    // Set for a run that was waiting for an answer and can't resume.
    unresumableReason?: string,
  ) {
    record.persistenceFailed = false;
    let settledStatus = status;
    let settledEvents = events;
    // Only a detached run's exit is saved for `onDetachedExit`: whoever
    // waits on any other run hears its result from the run itself. Read
    // before the transaction clears the run's saved start, which is
    // where a resumed run's metadata may come from.
    const exit =
      this.#options.onDetachedExit !== undefined && this.#isDetached(record.id)
        ? this.#execExit(record, status, events)
        : undefined;
    try {
      this.#host.db.transactionSync(() => {
        if (exit !== undefined) {
          this.#host.db.run(
            `INSERT OR REPLACE INTO workspace_runtime_detached_exits (backend, execution_id, data)
             VALUES (?, ?, ?)`,
            this.#backendId,
            record.id,
            JSON.stringify(exit),
          );
        }
        this.#host.db.run(
          `UPDATE workspace_runtime_executions
           SET status = ?, finished_at = ?
           WHERE backend = ? AND id = ?`,
          status,
          Date.now(),
          this.#backendId,
          record.id,
        );
        for (const event of events) this.#persistEvent(record.id, event);
        clearResume(this.#host.db, this.#backendId, record.id);
        if (unresumableReason !== undefined) {
          recordUnresumableRun(this.#host.db, this.#backendId, record.id, unresumableReason);
        }
      });
    } catch {
      // The execution must settle even if durable storage is unavailable.
      // Keep its terminal record for same-session replay; reconnect repairs
      // the remaining durable `running` row.
      record.persistenceFailed = true;
      settledStatus = "failed";
      settledEvents = [
        {
          id: record.id,
          seq: record.events.length + 1,
          name: "stderr",
          value: new TextEncoder().encode(
            "Execution failed because its terminal state could not be persisted.\n",
          ),
        },
        { id: record.id, seq: record.events.length + 2, name: "exit", code: 1 },
      ];
    }
    record.status = settledStatus;
    record.events.push(...settledEvents);
    this.#markSettled(record.id);
    for (const subscriber of [...record.subscribers]) this.#pump(record, subscriber);
    this.#close(record);
    if (!record.persistenceFailed) {
      if (!this.#connecting) this.#pruneAfterFinish();
      // Connecting delivers every saved exit once it's done.
      if (exit !== undefined && !this.#connecting) void this.#deliverExits();
    }
  }

  #persistEvent(executionId: string, event: WorkspaceRuntimeEvent) {
    this.#host.db.run(
      `INSERT INTO workspace_runtime_events (backend, execution_id, seq, name, payload)
       VALUES (?, ?, ?, ?, ?)`,
      this.#backendId,
      executionId,
      event.seq,
      event.name,
      encodeEvent(event),
    );
  }

  #publishEvent(record: ExecutionRecord, event: WorkspaceRuntimeEvent) {
    record.events.push(event);
    for (const subscriber of [...record.subscribers]) this.#pump(record, subscriber);
  }

  #pump(record: ExecutionRecord, subscriber: ExecutionSubscriber) {
    try {
      while (
        subscriber.index < record.events.length &&
        (subscriber.controller.desiredSize ?? 0) > 0
      ) {
        subscriber.controller.enqueue(record.events[subscriber.index++]);
      }
      if (subscriber.index >= record.events.length && record.status !== "running") {
        record.subscribers.delete(subscriber);
        subscriber.release();
        subscriber.controller.close();
      }
    } catch {
      record.subscribers.delete(subscriber);
      subscriber.release();
    }
  }

  #close(record: ExecutionRecord) {
    for (const subscriber of [...record.subscribers]) this.#pump(record, subscriber);
    record.control = undefined;
    record.bridge = undefined;
    if (record.status !== "running" && !record.persistenceFailed) {
      this.#records.delete(record.id);
    }
    while (this.#records.size > this.#options.maxRetainedExecutions) {
      const completed = [...this.#records.values()].find((item) => item.status !== "running");
      if (!completed) break;
      this.#records.delete(completed.id);
    }
  }

  #pruneAfterFinish() {
    try {
      this.#prune();
    } catch {
      // Retention cleanup is retried on the next operation.
    }
  }

  #prune() {
    const cutoff = Date.now() - this.#options.retentionMs;
    this.#host.db.transactionSync(() => {
      // Kept runs wait for whoever comes back for them, up to a limit of
      // their own below.
      this.#host.db.run(
        `DELETE FROM workspace_runtime_events
         WHERE backend = ? AND execution_id IN (
           SELECT id FROM workspace_runtime_executions
           WHERE backend = ? AND status != 'running' AND kept = 0 AND finished_at < ?
         )`,
        this.#backendId,
        this.#backendId,
        cutoff,
      );
      this.#host.db.run(
        `DELETE FROM workspace_runtime_executions
         WHERE backend = ? AND status != 'running' AND kept = 0 AND finished_at < ?`,
        this.#backendId,
        cutoff,
      );
      // Saved start data and journals belong to running executions only.
      // Anything else was left by a terminal state that wasn't persisted.
      for (const table of RESUME_TABLES) {
        this.#host.db.run(
          `DELETE FROM ${table}
           WHERE backend = ? AND execution_id NOT IN (
             SELECT id FROM workspace_runtime_executions WHERE backend = ? AND status = 'running'
           )`,
          this.#backendId,
          this.#backendId,
        );
      }
      // As many finished runs as the backend retains, and as many kept
      // ones besides.
      const excess = [0, 1].flatMap((kept) =>
        this.#host.db.all<{ id: string }>(
          `SELECT id FROM workspace_runtime_executions
           WHERE backend = ? AND status != 'running' AND kept = ?
           ORDER BY finished_at DESC, created_at DESC, rowid DESC
           LIMIT -1 OFFSET ?`,
          this.#backendId,
          kept,
          this.#options.maxRetainedExecutions,
        ),
      );
      for (const { id } of excess) {
        this.#host.db.run(
          `DELETE FROM workspace_runtime_events WHERE backend = ? AND execution_id = ?`,
          this.#backendId,
          id,
        );
        this.#host.db.run(
          `DELETE FROM workspace_runtime_executions WHERE backend = ? AND id = ?`,
          this.#backendId,
          id,
        );
      }
    });
  }
}

// Whether pending work keeps this Durable Object in memory, which the host
// Worker's compatibility date decides: from 2026-10-01 it does, before it
// doesn't, and a keep-alive timer would do nothing. The Dynamic Worker's
// own compatibility date plays no part. Outside the Workers runtime the
// flags aren't there to read, and the timer is scheduled, which is
// harmless.
function hostKeepsPendingWork(): boolean {
  const flags = (
    globalThis as { Cloudflare?: { compatibilityFlags?: Record<string, boolean | undefined> } }
  ).Cloudflare?.compatibilityFlags;
  return flags?.durable_object_io_tasks_prevent_eviction ?? true;
}

function encodeEvent(event: WorkspaceRuntimeEvent): Uint8Array {
  if (event.name === "stdout" || event.name === "stderr") return event.value;
  const payload =
    "result" in event ? { code: event.code, result: event.result } : { code: event.code };
  return new TextEncoder().encode(JSON.stringify(payload));
}

function decodeEvent(
  id: string,
  seq: number,
  name: WorkspaceRuntimeEvent["name"],
  payload: Uint8Array,
): WorkspaceRuntimeEvent {
  if (name === "stdout" || name === "stderr") return { id, seq, name, value: payload };
  const decoded = JSON.parse(new TextDecoder().decode(payload)) as unknown;
  if (typeof decoded === "object" && decoded !== null && "code" in decoded) {
    const record = decoded as { code: unknown; result?: unknown };
    if ("result" in record) {
      assertRuntimeValue(record.result);
      return { id, seq, name: "exit", code: Number(record.code), result: record.result };
    }
    return { id, seq, name: "exit", code: Number(record.code) };
  }
  return { id, seq, name: "exit", code: Number(decoded) };
}

function startJavaScriptExecution(options: {
  loader: WorkspaceRuntimeLoader;
  modules: Record<string, string | { js?: string }>;
  entryName: string;
  input: WorkspaceRuntimeValue;
  context: WorkspaceExecutionContext;
  bridge: WorkspaceRuntimeBridge;
  timeoutMs: number;
  cpuMs: number;
  egress: WorkspaceEgressPolicy;
  compatibilityDate: string;
  compatibilityFlags: string[];
  maxStdioBytes: number;
  maxSourceBytes: number;
  onComplete(): void | Promise<void>;
  onError(message: string): void | Promise<void>;
}): ActiveControl {
  const modules = {
    ...options.modules,
    "workspace-runtime-runner.js": runtimeWorkerModule(options.entryName, options.maxStdioBytes),
  };
  assertLoaderGraph(modules, options.maxSourceBytes);
  const worker = options.loader.load({
    compatibilityDate: options.compatibilityDate,
    compatibilityFlags: options.compatibilityFlags,
    limits: { cpuMs: options.cpuMs },
    mainModule: "workspace-runtime-runner.js",
    modules,
    ...dynamicWorkerEgress(options.egress),
  });
  let entrypoint: JavaScriptEntrypoint;
  try {
    entrypoint = worker.getEntrypoint(undefined, {
      limits: { cpuMs: options.cpuMs },
    }) as JavaScriptEntrypoint;
  } catch (error) {
    disposeQuietly(worker as { [Symbol.dispose]?: () => void });
    throw error;
  }
  let cancelled = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    disposeQuietly(entrypoint);
    disposeQuietly(worker as { [Symbol.dispose]?: () => void });
  };
  let cancelExecution!: (error: Error) => void;
  const cancellation = new Promise<never>((_, reject) => {
    cancelExecution = reject;
  });
  // evaluate stays in flight for the whole run: it pushes its framed
  // output stream to the host through the bridge (drained live there)
  // and resolves only once user code returns and the stream closes.
  const run = Promise.resolve().then(() =>
    entrypoint.evaluate(options.input, options.bridge, options.context),
  );
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("JavaScript execution timed out")),
      options.timeoutMs,
    );
  });
  const race = Promise.race([run, timeout, cancellation]);
  const stop = () => {
    if (timer !== undefined) clearTimeout(timer);
    dispose();
  };
  const stopped = race.then(stop, stop);
  const completion = race
    .then(async () => {
      stop();
      await options.onComplete();
    })
    .catch(async (error) => {
      if (timer !== undefined) clearTimeout(timer);
      dispose();
      if (!cancelled) {
        await options.onError(
          String(error).includes("hung and would never generate a response")
            ? "JavaScript execution timed out"
            : error instanceof Error
              ? error.message
              : String(error),
        );
      }
    })
    .finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      dispose();
    });
  // The stream read can reject after a timeout or cancel already
  // settled the race; swallow that late rejection.
  run.catch(() => undefined);
  return {
    stopped,
    ended: run.then(
      () => undefined,
      () => undefined,
    ),
    completion,
    cancel() {
      if (cancelled) return;
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      cancelExecution(new Error("JavaScript execution cancelled"));
      dispose();
    },
  };
}

/**
 * The code the runtime loads into the isolate besides the run's own, for
 * the test that asks whether REPLAY_VERSION needs a bump.
 */
export function runtimeCode(entryName: string, maxStdioBytes: number, maxCapabilityBytes: number) {
  return [
    runtimeWorkerModule(entryName, maxStdioBytes),
    ...internalModuleSources(maxCapabilityBytes),
  ];
}

function runtimeWorkerModule(entryName: string, maxStdioBytes: number) {
  return `
    import { WorkerEntrypoint } from "cloudflare:workers";
    import { call, install, moduleScopeRefusals } from "workspace-capabilities.js";
    import { install as installDurable, takeLog } from "workspace-durable.js";

    // A promise nobody awaits would otherwise fail without a trace while
    // the run reports success. Track the rejections nothing handled, and
    // fail the run if any are left once it is done. The runtime doesn't
    // report rejections from module evaluation this way, which is why
    // capability calls refused at module scope are tracked separately.
    const unhandled = new Map();
    addEventListener("unhandledrejection", (event) => {
      unhandled.set(event.promise, event.reason);
      event.preventDefault();
    });
    addEventListener("rejectionhandled", (event) => unhandled.delete(event.promise));

    export default class extends WorkerEntrypoint {
      async evaluate(input, host, context) {
        const env = (context && context.env) || {};
        const cwd = (context && context.cwd) || "/workspace";
        const stdinBytes = (context && context.stdin) || new Uint8Array(0);
        const stdin = {
          isTTY: false,
          [Symbol.asyncIterator]() {
            let done = false;
            return {
              next() {
                if (done) return Promise.resolve({ done: true, value: undefined });
                done = true;
                if (stdinBytes.byteLength === 0) {
                  return Promise.resolve({ done: true, value: undefined });
                }
                return Promise.resolve({ done: false, value: stdinBytes });
              },
            };
          },
        };
        const nextProcess = {
          env,
          argv: ["workspace", ${JSON.stringify(entryName)}],
          cwd: () => cwd,
          platform: "linux",
          stdin,
        };
        try {
          globalThis.process = nextProcess;
        } catch {}
        if (globalThis.process !== nextProcess) {
          try {
            Object.defineProperty(globalThis, "process", {
              value: nextProcess,
              configurable: true,
              writable: true,
            });
          } catch {}
        }
        if (globalThis.process !== nextProcess && globalThis.process) {
          try {
            globalThis.process.env = env;
          } catch {}
          try {
            globalThis.process.stdin = stdin;
          } catch {}
        }
        const encoder = new TextEncoder();
        const output = new IdentityTransformStream();
        const writer = output.writable.getWriter();
        const toBase64 = (text) => {
          const bytes = encoder.encode(text);
          let binary = "";
          for (let index = 0; index < bytes.length; index += 1) {
            binary += String.fromCharCode(bytes[index]);
          }
          return btoa(binary);
        };
        // Serialize writes on a chain so a rejected write (the host
        // cancelled or the stream errored) is caught here rather than
        // surfacing as an unhandled rejection inside the isolate. The
        // task awaits writeChain before closing.
        let writeChain = Promise.resolve();
        const enqueue = (frame) => {
          const log = takeLog();
          if (log !== undefined) frame.log = log;
          const bytes = encoder.encode(JSON.stringify(frame) + "\\n");
          writeChain = writeChain.then(() => writer.write(bytes)).catch(() => {});
        };
        let stdioBytes = 0;
        let stdioTruncated = false;
        const record = (stream, text) => {
          if (stdioTruncated) return;
          const bytes = encoder.encode(text);
          const remaining = ${maxStdioBytes} - stdioBytes;
          if (bytes.byteLength <= remaining) {
            enqueue({ name: stream, b64: toBase64(text) });
            stdioBytes += bytes.byteLength;
            return;
          }
          const marker = encoder.encode("...[stdio truncated]");
          const available = remaining - marker.byteLength;
          if (available >= 0) {
            let head = bytes.slice(0, available);
            let partial = "";
            while (head.byteLength > 0) {
              try {
                partial = new TextDecoder("utf-8", { fatal: true }).decode(head);
                break;
              } catch {
                head = head.slice(0, -1);
              }
            }
            enqueue({ name: stream, b64: toBase64(partial + "...[stdio truncated]") });
            stdioBytes += head.byteLength + marker.byteLength;
          }
          stdioTruncated = true;
        };
        const consoleLine = (stream, args) => record(stream, args.map(String).join(" ") + "\\n");
        console.log = (...args) => consoleLine("stdout", args);
        console.info = (...args) => consoleLine("stdout", args);
        console.warn = (...args) => consoleLine("stderr", args);
        console.error = (...args) => consoleLine("stderr", args);
        nextProcess.stdout = {
          write: (chunk) => {
            record("stdout", typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
            return true;
          },
        };
        nextProcess.stderr = {
          write: (chunk) => {
            record("stderr", typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
            return true;
          },
        };
        if (globalThis.process !== nextProcess && globalThis.process) {
          try {
            globalThis.process.stdout = nextProcess.stdout;
          } catch {}
          try {
            globalThis.process.stderr = nextProcess.stderr;
          } catch {}
        }
        const truncate = (message) => {
          const bytes = encoder.encode(message);
          let prefix = bytes.slice(0, ${maxStdioBytes - 1});
          while (prefix.byteLength > 0) {
            try {
              return new TextDecoder("utf-8", { fatal: true }).decode(prefix);
            } catch {
              prefix = prefix.slice(0, -1);
            }
          }
          return "";
        };
        install(host);
        // A replayable run gets a clock, timers, random numbers and fetch
        // that replay the way they went the first time.
        // The runner keeps the real timer for itself.
        const realSetTimeout = globalThis.setTimeout;
        if (context && context.durable) installDurable(context.durable, host, call);
        // Hand the readable end to the host, which drains it live while
        // this call stays in flight. Keeping evaluate in flight is what
        // holds the host bridge stub alive for the whole run; frames
        // enqueue as output is produced.
        const drained = host.attachOutput(output.readable);
        unhandled.clear();
        try {
          const module = await import(${JSON.stringify(entryName)});
          const result = typeof module.default === "function"
            ? await module.default(input)
            : module.default ?? null;
          // Rejections are reported after the microtask queue drains.
          await new Promise((resolve) => realSetTimeout(resolve, 0));
          if (moduleScopeRefusals.length > 0) throw moduleScopeRefusals[0];
          for (const reason of unhandled.values()) {
            const message = reason instanceof Error ? reason.message : String(reason);
            throw new Error("Unhandled rejection: " + message);
          }
          const value = result ?? null;
          await host.assertResult(value);
          enqueue({ name: "exit", code: 0, result: value });
        } catch (error) {
          // Imports of configured and host modules were rewritten to paths
          // into the module directory. Name them as the code wrote them.
          const message = (error instanceof Error ? error.message : String(error))
            .replace(/(?:file:\\/\\/\\/bundle\\/|(?:\\.\\.?\\/)+)__modules__\\//g, "");
          enqueue({ name: "stderr", b64: toBase64(truncate(message) + "\\n") });
          enqueue({ name: "exit", code: 1 });
        }
        await writeChain;
        try {
          await writer.close();
        } catch {}
        await drained;
      }
    }
  `;
}

// A new Workspace has no directories, not even the root that code reads
// and writes by default. Create it the first time it's needed. A
// recursive mkdir records a change even when the directory exists, so
// look first rather than calling it on every run.
async function ensureDirectory(fs: WorkspaceBackendHost["fs"], path: string): Promise<void> {
  try {
    await fs.stat(path);
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") throw error;
    await fs.mkdir(path, { recursive: true });
  }
}

function assertLoaderGraph(
  modules: Record<string, string | { js?: string }>,
  maxSourceBytes: number,
) {
  const entries = Object.values(modules);
  if (entries.length > 256) {
    throw new Error("Workspace JavaScript loader graph exceeds 256 modules.");
  }
  const bytes = entries.reduce(
    (total, value) =>
      total +
      new TextEncoder().encode(typeof value === "string" ? value : (value.js ?? "")).byteLength,
    0,
  );
  if (bytes > maxSourceBytes) {
    throw new Error(`Workspace JavaScript loader graph exceeds ${maxSourceBytes} source bytes.`);
  }
}

// Something a scope closes when it ends: a started scoped context, or a
// live object with a disposer.
interface ScopeInstance {
  close?(end: WorkspaceModuleScopeEnd): void | Promise<void>;
}

interface ScopedContextInstance extends ScopeInstance {
  readonly value: unknown;
}

// The module an instance key belongs to: `context:<specifier>#<name>`
// or `object:<specifier>#<id>`.
function moduleOfInstance(key: string): string {
  const rest = key.slice(key.indexOf(":") + 1);
  const hash = rest.indexOf("#");
  return hash === -1 ? rest : rest.slice(0, hash);
}

// Let go of a scoped context's value: with its dispose option, or else
// its own Symbol.asyncDispose or Symbol.dispose.
async function disposeContext(
  context: CodemodeContextDefinition,
  value: unknown,
  end: WorkspaceModuleScopeEnd,
): Promise<void> {
  if (context.dispose !== undefined) {
    await (context.dispose as (value: unknown, end: WorkspaceModuleScopeEnd) => unknown)(
      value,
      end,
    );
    return;
  }
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return;
  const disposable = value as { [Symbol.asyncDispose]?: unknown; [Symbol.dispose]?: unknown };
  const dispose = disposable[Symbol.asyncDispose] ?? disposable[Symbol.dispose];
  if (typeof dispose === "function") await (dispose as (end: unknown) => unknown).call(value, end);
}

// One of the last events of a run, before #end numbers it.
type TailEvent =
  | { name: "stderr"; value: Uint8Array }
  | { name: "exit"; code: number; result?: WorkspaceRuntimeValue };

// The last events of a run that failed with an error.
function failure(error: unknown): TailEvent[] {
  const message = error instanceof Error ? error.message : String(error);
  return [
    { name: "stderr", value: new TextEncoder().encode(`${message}\n`) },
    { name: "exit", code: 1 },
  ];
}

const CLOSE_OUTPUT_TRUNCATED = "Host module output truncated.\n";

// What a run's scoped instances log as they close, kept within
// `room` bytes. Text is held until they are done; if it doesn't all
// fit, it's cut and ends with a note saying so, and the whole is cut
// at `room`.
function closeOutput(room: number) {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  return {
    write(text: string) {
      if (bytes > room || text === "") return;
      const chunk = encoder.encode(text);
      chunks.push(chunk);
      bytes += chunk.byteLength;
    },
    written(): Uint8Array[] {
      if (bytes <= room) return chunks;
      const text = chunks.map((chunk) => new TextDecoder().decode(chunk)).join("");
      const note = encoder.encode(CLOSE_OUTPUT_TRUNCATED).byteLength;
      let cut = truncateUtf8(text, Math.max(0, room - note - 1));
      if (cut !== "" && !cut.endsWith("\n")) cut += "\n";
      const kept = truncateUtf8(cut + CLOSE_OUTPUT_TRUNCATED, room);
      return kept === "" ? [] : [encoder.encode(kept)];
    },
  };
}

// The bytes of stdout and stderr a run has written so far.
function stdioBytes(events: readonly WorkspaceRuntimeEvent[]): number {
  let bytes = 0;
  for (const event of events) {
    if (event.name === "stdout" || event.name === "stderr") bytes += event.value.byteLength;
  }
  return bytes;
}

function truncateUtf8(value: string, maxBytes: number) {
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength <= maxBytes) return value;
  let prefix = bytes.slice(0, maxBytes);
  while (prefix.byteLength > 0) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(prefix);
    } catch {
      prefix = prefix.slice(0, -1);
    }
  }
  return "";
}

function assertEncodedSize(value: WorkspaceRuntimeValue, maxBytes: number, name: string) {
  const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  if (bytes > maxBytes) {
    throw new Error(`Workspace runtime ${name} exceeds ${maxBytes} bytes.`);
  }
}

function normalizeStdin(stdin: Uint8Array | string | undefined): Uint8Array {
  if (stdin === undefined) return new Uint8Array(0);
  if (typeof stdin === "string") return new TextEncoder().encode(stdin);
  if (stdin instanceof Uint8Array) return stdin;
  throw new Error("Workspace runtime stdin must be a string or Uint8Array.");
}

// The most bytes of `metadata` one execution can carry, counting the
// UTF-8 bytes of every key and value.
const MAX_METADATA_BYTES = 16 * 1024;

function assertStringRecord(
  record: Record<string, string> | undefined,
  maxBytes: number,
  name: "env" | "metadata",
): void {
  if (record === undefined) return;
  if (typeof record !== "object" || record === null || Array.isArray(record)) {
    throw new Error(`Workspace runtime ${name} must be a string-to-string record.`);
  }
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== "string") {
      throw new Error(
        `Workspace runtime ${name} value for ${JSON.stringify(key)} must be a string.`,
      );
    }
    bytes += encoder.encode(key).byteLength + encoder.encode(value).byteLength;
  }
  if (bytes > maxBytes) {
    throw new Error(`Workspace runtime ${name} exceeds ${maxBytes} bytes.`);
  }
}

function assertPositiveFinite(value: number, name: string) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`CodemodeBackend ${name} must be a positive finite number.`);
  }
}

function assertPositiveInteger(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`CodemodeBackend ${name} must be a positive integer.`);
  }
}

function assertInterruptPolicy(value: unknown): asserts value is WorkspaceRuntimeInterruptPolicy {
  if (!INTERRUPT_POLICIES.includes(value as WorkspaceRuntimeInterruptPolicy)) {
    throw new Error('onInterrupt must be "fail", "restart" or "replay".');
  }
}

function assertExecutionId(id: string) {
  if (typeof id !== "string" || id.length === 0) {
    throw new Error("Workspace runtime execution id must be a non-empty string.");
  }
  if (new TextEncoder().encode(id).byteLength > 256) {
    throw new Error("Workspace runtime execution id exceeds 256 bytes.");
  }
}

function addColumnIfMissing(
  host: WorkspaceModuleBackendHost,
  table: string,
  column: string,
  declaration: string,
) {
  const columns = host.db.all<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!columns.some((item) => item.name === column)) {
    host.db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
  }
}

function runtimeError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function disposeQuietly(value: { [Symbol.dispose]?: () => void }) {
  try {
    value[Symbol.dispose]?.();
  } catch {}
}

function recordedOutput(
  events: readonly WorkspaceRuntimeEvent[],
  name: "stdout" | "stderr",
): Uint8Array {
  const chunks = events.flatMap((event) => (event.name === name ? [event.value] : []));
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const SETTLED_OUTPUT_BYTES = 16 * 1024;

// The end of one of a run's streams, as text, for a detached run's exit.
function outputTail(events: readonly WorkspaceRuntimeEvent[], name: "stdout" | "stderr"): string {
  const bytes = recordedOutput(events, name);
  return new TextDecoder().decode(
    bytes.subarray(Math.max(0, bytes.byteLength - SETTLED_OUTPUT_BYTES)),
  );
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}
