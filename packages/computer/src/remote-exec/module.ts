/**
 * `codemode:exec`: remote exec as a codemode module.
 *
 * `exec(argv, options)` takes the platform's `ctx.container.exec()` options, plus `encoding`, `push`, `pull` and
 * `lockTimeoutMs`, and returns the platform's `ExecProcess`: `pid`, `isPty`, `stdin`, `stdout`,
 * `stderr`, `exitCode`, `output()`, `kill()` and `resize()`. The process is a codemode object, so its
 * streams and its exit code work in every run, replayable ones included, and it ends with the scope
 * that made it: when the run ends, pauses, or releases it, the command is killed.
 *
 * `output()` reads both streams to the end, keeping their tails under the Workspace's output
 * settings (`output.ts`), and adds what the platform's doesn't have: `truncated` and the `sync`
 * reports. It can be called once, and only before either stream has been read: they're the same
 * pipes, not copies.
 */
import {
  createCodemodeModule,
  field,
  ISOLATE_WRAPPERS,
  promised,
  readable,
  writable,
} from "../runtime/codemode-module";
import type { CodemodeMemberInfo, CodemodeModule } from "../runtime/codemode-module";
import { unsafeToRepeat } from "../runtime/replay-safety";
import type { WorkspaceModuleCallContext, WorkspaceRuntimeValue } from "../runtime/types";
import {
  attachRemoteExec,
  remoteExec,
  type RemoteExecOptions,
  type RemoteProcess,
  DEFAULT_AGENT_PATH,
  unlessAborted,
} from "./exec";
import type { SyncFs } from "./fs";
import { ensureRemoteExec, type RemoteExecBinaries } from "./install";
import {
  type Captured,
  OutputCapture,
  outputSettings,
  type OutputSettings,
  type Truncation,
  type WorkspaceOutputOptions,
} from "./output";
import type { ReattachOptions } from "./reattach";
import { RemoteExecError } from "./session";
import type { SyncLimits, SyncReport } from "./sync";
import type { ExecTarget, ResolveTarget } from "./target";

export interface ExecModuleOptions {
  target: ResolveTarget;
  /** What every command's environment starts with, under the call's own `env`. */
  env?: (context: WorkspaceModuleCallContext) => Promise<Record<string, string>>;
  fs: () => SyncFs;
  /** The same value given to `new Workspace({ output })`. */
  output?: WorkspaceOutputOptions | false;
  workspaceRoot?: string;
  containerRoot?: string;
  agentPath?: string;
  /**
   * The remote-exec builds the Worker carries (`fileRemoteExec()` or `bundledRemoteExec()`),
   * copied to `agentPath` unless it already holds the same build. Leave it out when the image has
   * remote-exec at `agentPath` already.
   */
  binaries?: RemoteExecBinaries;
  limits?: Partial<SyncLimits>;
  /**
   * For code that may only read: commands run as `READ_ONLY_USER`, pushed files stay the image's, and
   * `pull` and `user` are refused. Pull writes through `fs`, past the backend's read-only guard.
   */
  readOnly?: boolean;
  /**
   * What the model reads about the module, in place of `EXEC_DESCRIPTION`. Build on it to add
   * what's true of your containers, such as their environment or how long a command may run.
   */
  description?: string;
  /**
   * How commands outlive a reset of either Durable Object, such as a deploy of its Worker: see
   * `RemoteExecConfig.reattach`. Reattaching goes through a fresh `target(context)` unless the
   * options name a target of their own.
   */
  reattach?: ReattachOptions;
}

/** What `output()` resolves with: text by default, bytes with `encoding: null`, plus sync and truncation reports. */
export interface RemoteExecOutput<E extends "utf8" | "utf-8" | null = "utf8"> {
  readonly stdout: E extends null ? ArrayBuffer : string;
  readonly stderr: E extends null ? ArrayBuffer : string;
  readonly exitCode: number;
  /** Where long output was saved, as the Workspace's output settings say. */
  readonly truncated?: Truncation;
  readonly sync: { readonly pushed: SyncReport; readonly pulled: SyncReport };
}

/** nobody: a read-only agent's commands can read what's pushed, but not change it. */
const READ_ONLY_USER = "65534:65534";

/** What the model reads about `codemode:exec`, unless `createExecModule()` is given a `description`. */
export const EXEC_DESCRIPTION = [
  "Runs a command in a Linux container, copying workspace files in before and changed files back after.",
  '`const proc = await exec(["npm", "test"], { cwd: "/workspace/app", push: ["**"], pull: ["coverage/**"] })` returns a process like ctx.container.exec()\'s:',
  "`pid`, `stdin`, `stdout` and `stderr` streams, `exitCode`, `output()` and `kill()`.",
  "`const { stdout, stderr, exitCode, truncated, sync } = await proc.output()` waits for the command and reports what push and pull did.",
  "You can also call `await exec(argv, options).output()` directly. Both the streams and output() give UTF-8 strings by default. Pass `encoding: null` to exec for Uint8Array chunks and ArrayBuffers from output().",
  "output() reads the same pipes as the streams, so call it once and only before reading them.",
  'As with ctx.container.exec(), `exitCode` resolves, and each stream ends, only once both stdout and stderr have been read to the end or cancelled, and a pipe nobody reads blocks the command once it fills: read the streams together, call output(), cancel or `"ignore"` what you don\'t need.',
  'argv runs directly, with no shell: use `["sh", "-c", "..."]` for pipes and redirects.',
  "`push` globs are copied into the container before the command starts and `pull` globs are copied back before `exitCode` resolves; both respect .gitignore. Relative globs are relative to `cwd` (default /workspace), like the command's own paths; `/workspace/...` globs work too.",
  'Other options, as ctx.container.exec() takes them: `user` ("uid:gid"; by default the image\'s user, and root only on an image that runs as root or allows it), `env` (added over the image\'s), `stdin` ("pipe", a string or a ReadableStream), `stdout` ("pipe" or "ignore"), `stderr` ("pipe", "ignore" or "combined"), `signal`. Also `lockTimeoutMs`.',
  "File modes cross both ways. To make a workspace file executable, call node:fs `chmod` after writing it, or `chmod +x` in the command: writeFile's `mode` option isn't kept, and rewriting a file resets it to 644.",
  "Long output keeps its tail in output(); `truncated.stdout.path` then names a workspace file with all of it.",
  "Commands that push or pull run one at a time. Everything a command starts is stopped when it exits, and a command still running when the code ends, or pauses, is killed.",
].join(" ");

const GONE =
  "exec: this command is no longer running here: it was stopped when the run paused, or when the Durable Object restarted.";

/** How many bytes of `stream` code says it has, from a member's info. */
function deliveredOf(info: CodemodeMemberInfo | undefined, stream: "stdout" | "stderr"): number {
  return info?.delivered[stream] ?? 0;
}

/** Whether code has cancelled `stream`, from a member's info: it reads no more of it. */
function cancelledOf(info: CodemodeMemberInfo | undefined, stream: "stdout" | "stderr"): boolean {
  return info?.cancelled.includes(stream) ?? false;
}

/** A command this module started, while its scope lasts. */
interface Running {
  readonly proc: RemoteProcess;
  readonly settings: OutputSettings;
  readonly fs: SyncFs;
  readonly id: string;
  /** Read as a stream, or taken by output(): each pipe has one reader. */
  streamed: boolean;
  outputTaken: boolean;
  exited: boolean;
  /** The pipes as code's streams read them, once code has opened them. */
  readonly opened: Partial<Record<"stdout" | "stderr", ReadableStream<Uint8Array>>>;
  /** For a command reattached after a restart: the byte each pipe starts at. */
  readonly from?: { readonly stdout: number; readonly stderr: number };
}

/** `source` without its first `count` bytes. */
function skipBytes(source: ReadableStream<Uint8Array>, count: number): ReadableStream<Uint8Array> {
  let left = count;
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (left >= chunk.byteLength) {
          left -= chunk.byteLength;
          return;
        }
        controller.enqueue(left === 0 ? chunk : chunk.subarray(left));
        left = 0;
      },
    }),
  );
}

/**
 * The command's pipe as code reads it. Cancelling it drains the pipe instead: a pipe that isn't
 * read to its end holds the command's exit back, and the platform's exec() fails a process
 * whose stream is cancelled outright.
 */
function drainOnCancel(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { value, done } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: () => drain(reader),
    },
    { highWaterMark: 0 },
  );
}

/** Read a pipe to its end, discarding it, in the background. */
function drain(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  void (async () => {
    for (;;) if ((await reader.read()).done) return;
  })().catch(() => undefined);
}

/** The process as its object's state keeps it: enough to find it again, and its shape. */
interface ProcessState {
  readonly id: string;
  readonly pid: number;
  readonly stdin: boolean;
  readonly stdout: boolean;
  readonly stderr: boolean;
  /**
   * A keeper in the container holds the command, so a process rebuilt after a restart picks it up
   * again by `id`. Its `pull` and `cwd` are kept so it pulls back as it would have. Missing in
   * state from before every command had a keeper.
   */
  readonly detachable?: {
    readonly pull: readonly string[];
    readonly cwd: string | null;
    /** The command's `signal`, which the bridge gives back after a restart, still aborting it. */
    readonly signal?: AbortSignal;
  };
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value))
    throw new TypeError(`exec: ${what} must be an object`);
  return value as Record<string, unknown>;
}

function strings(value: unknown, what: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
    throw new TypeError(`exec: ${what} must be an array of strings`);
  return value as string[];
}

function str(value: unknown, what: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new TypeError(`exec: ${what} must be a string`);
  return value;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  what: string,
): T | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !allowed.includes(value as T))
    throw new TypeError(`exec: ${what} must be one of ${allowed.join(", ")}`);
  return value as T;
}

const OPTION_KEYS = new Set([
  // ctx.container.exec()'s.
  "cwd",
  "env",
  "user",
  "signal",
  "pty",
  "stdin",
  "stdout",
  "stderr",
  // Remote exec's own.
  "encoding",
  "push",
  "pull",
  "lockTimeoutMs",
]);

/** The options code passed; a string `stdin` other than "pipe" is the command's `input`. */
function parseOptions(raw: unknown): RemoteExecOptions {
  const o = record(raw, "options");
  for (const key of Object.keys(o))
    if (!OPTION_KEYS.has(key)) throw new TypeError(`exec: unknown option ${JSON.stringify(key)}`);
  if (o.pty !== undefined && o.pty !== null && o.pty !== false)
    throw new TypeError("exec: remote exec has no pty");
  if (
    o.encoding !== undefined &&
    o.encoding !== null &&
    o.encoding !== "utf8" &&
    o.encoding !== "utf-8"
  )
    throw new TypeError('exec: encoding must be "utf8", "utf-8" or null');
  const env = record(o.env, "env");
  for (const [k, v] of Object.entries(env))
    if (typeof v !== "string")
      throw new TypeError(`exec: env ${JSON.stringify(k)} must be a string`);
  const stdin = o.stdin;
  if (
    stdin !== undefined &&
    stdin !== null &&
    typeof stdin !== "string" &&
    !(stdin instanceof ReadableStream)
  )
    throw new TypeError('exec: stdin must be "pipe", a string or a ReadableStream');
  const signal = o.signal;
  if (signal !== undefined && signal !== null && !(signal instanceof AbortSignal))
    throw new TypeError("exec: signal must be an AbortSignal");
  const options: RemoteExecOptions = {
    push: strings(o.push, "push"),
    pull: strings(o.pull, "pull"),
    user: str(o.user, "user"),
    cwd: str(o.cwd, "cwd"),
    env: env as Record<string, string>,
    stdout: oneOf(o.stdout, ["pipe", "ignore"] as const, "stdout"),
    stderr: oneOf(o.stderr, ["pipe", "ignore", "combined"] as const, "stderr"),
  };
  if (stdin === "pipe" || stdin instanceof ReadableStream) {
    options.stdin = stdin as NonNullable<RemoteExecOptions["stdin"]>;
  }
  if (signal instanceof AbortSignal) options.signal = signal;
  if (typeof o.lockTimeoutMs === "number") options.lockTimeoutMs = o.lockTimeoutMs;
  // "pipe" asks for a writable stdin; any other string is the command's input.
  if (typeof stdin === "string" && stdin !== "pipe") options.input = stdin;
  return options;
}

function readOnlyOptions(options: RemoteExecOptions): RemoteExecOptions {
  if (options.pull !== undefined)
    throw new TypeError(
      "exec: this agent can only read files, so it can't pull files back into the workspace",
    );
  if (options.user !== undefined)
    throw new TypeError(
      `exec: this agent can only read files, so its commands run as nobody (${READ_ONLY_USER}) and it can't choose a user`,
    );
  return { ...options, user: READ_ONLY_USER, pushOwner: "" };
}

function signalOf(value: unknown): number {
  const signal = value === undefined || value === null ? 15 : value;
  if (typeof signal !== "number" || !Number.isInteger(signal) || signal < 1 || signal > 64)
    throw new RangeError("exec: signal must be 1 to 64");
  return signal;
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * Read both pipes to the end, keeping their tails, then wait for the exit and the pull. If `signal`
 * aborts first, because the run was cancelled or the call passed its deadline, nobody is left to
 * read the output: the command is killed, which skips its pull, and this settles as soon as it has
 * exited. A bridge that's cancelling a run waits for its calls to settle, so a call that waited for
 * the command to exit on its own would hold the cancel up for as long as the command ran.
 */
async function takeOutput(running: Running, signal: AbortSignal): Promise<RemoteExecOutput<null>> {
  if (running.outputTaken) throw new TypeError("exec: output() can only be called once");
  if (running.streamed)
    throw new TypeError(
      "exec: output() reads stdout and stderr, so it can't be called once either has been read",
    );
  running.outputTaken = true;
  const { proc } = running;
  const kill = () => {
    if (!running.exited) proc.abort();
  };
  if (signal.aborted) kill();
  else signal.addEventListener("abort", kill, { once: true });
  try {
    return await readOutput(running);
  } finally {
    signal.removeEventListener("abort", kill);
  }
}

/** Both pipes' tails, the exit code and the sync reports, once the command has exited. */
async function readOutput({ proc, fs, settings, id }: Running): Promise<RemoteExecOutput<null>> {
  const capture = async (
    stream: ReadableStream<Uint8Array> | undefined,
    which: string,
  ): Promise<Captured> =>
    stream === undefined
      ? { kept: new Uint8Array() }
      : new OutputCapture(fs, settings, `${id}.${which}.log`).consume(stream);
  const [out, err, exitCode] = await Promise.all([
    capture(proc.stdout, "stdout"),
    capture(proc.stderr, "stderr"),
    proc.exitCode,
  ]);
  const truncated: Truncation = {};
  if (out.truncated) truncated.stdout = out.truncated;
  if (err.truncated) truncated.stderr = err.truncated;
  return {
    stdout: arrayBuffer(out.kept),
    stderr: arrayBuffer(err.kept),
    exitCode,
    ...(Object.keys(truncated).length > 0 ? { truncated } : {}),
    sync: { pushed: proc.pushed, pulled: await proc.pulled },
  };
}

/** A command's job id: the call's id, hashed to a short, plain name. */
async function jobId(callId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(callId));
  return `j${[...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// Decode in the isolate so the bridge journals bytes and resumes at byte offsets. Replaying
// the reads rebuilds each decoder, including any partial character at the point of interruption.
const EXEC_CLIENT = `start => {
  // Outside replay, Workers RPC carries stdin directly and accepts only byte chunks.
  function byteStream(source) {
    const encoder = new TextEncoder();
    let reader;
    let pending = "";
    return new ReadableStream({
      async pull(controller) {
        reader ??= source.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done || typeof value !== "string") {
            if (pending) controller.enqueue(encoder.encode(pending));
            pending = "";
            if (done) {
              reader.releaseLock();
              controller.close();
            } else controller.enqueue(value);
            return;
          }
          // A high surrogate may pair with the next string's first code unit.
          const text = pending + value;
          const last = text.charCodeAt(text.length - 1);
          pending = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : "";
          const complete = pending ? text.slice(0, -1) : text;
          if (!complete) continue;
          controller.enqueue(encoder.encode(complete));
          return;
        }
      },
      cancel: reason => (reader ?? source).cancel(reason),
    }, { highWaterMark: 0 });
  }
  function textStream(source) {
    const decoder = new TextDecoder();
    const reader = source.getReader();
    return new ReadableStream({
      async pull(controller) {
        for (;;) {
          const { value, done } = await reader.read();
          const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
          if (text) controller.enqueue(text);
          if (done) controller.close();
          if (done || text) return;
        }
      },
      cancel: reason => reader.cancel(reason),
    }, { highWaterMark: 0 });
  }
  function textProcess(proc) {
    const pipes = new Map();
    const output = async () => {
      const result = await proc.output();
      const decoder = new TextDecoder();
      return { ...result, stdout: decoder.decode(result.stdout), stderr: decoder.decode(result.stderr) };
    };
    return new Proxy(proc, {
      get(target, key) {
        if (key === "output") return output;
        if (key !== "stdout" && key !== "stderr") return target[key];
        if (!pipes.has(key)) {
          const pipe = target[key];
          pipes.set(key, pipe === null ? null : textStream(pipe));
        }
        return pipes.get(key);
      },
    });
  }
  return (...args) => {
    const options = args[1];
    if (options?.stdin instanceof ReadableStream && !Array.isArray(options) && !options.stdin.locked) {
      args[1] = { ...options, stdin: byteStream(options.stdin) };
    }
    const binary = options?.encoding === null;
    const started = start(...args);
    const pending = binary ? started : started.then(textProcess);
    pending.output = () => pending.then(proc => proc.output());
    return pending;
  };
}`;

export function createExecModule(options: ExecModuleOptions): CodemodeModule {
  const settings = outputSettings(options.output);
  const agentPath = options.agentPath ?? DEFAULT_AGENT_PATH;
  const reattach = options.reattach ?? {};
  /**
   * exec()'s calls with a stream as stdin, which aren't safe to repeat: a replay answers the
   * stream's chunks from the journal and sends them nowhere, so a command started again would
   * never get them. Bad options count as such.
   */
  const streamsStdin = ([, rawOptions]: readonly WorkspaceRuntimeValue[]) =>
    parseOptions(rawOptions).stdin instanceof ReadableStream;
  // The commands this module is running, by id, while the scopes that started them last. A
  // process rebuilt in a later scope, or after a restart, finds nothing here.
  const running = new Map<string, Running>();
  // The commands their scopes let go of, here: they were killed, and mustn't be reattached to.
  const released = new Set<string>();
  let installed: Promise<unknown> | undefined;

  const target = async (context: WorkspaceModuleCallContext): Promise<ExecTarget> => {
    const t = await options.target(context);
    installed ??= ensureRemoteExec(t, agentPath, options.binaries).catch((e: unknown) => {
      installed = undefined;
      throw e;
    });
    await installed;
    return t;
  };

  const module = createCodemodeModule({
    description: options.description ?? EXEC_DESCRIPTION,
    [ISOLATE_WRAPPERS]: new Map([["exec", EXEC_CLIENT]]),
  });

  // Reattaches in progress, by command id, so a stream, the exit code and output() opened at
  // once share one.
  const attaching = new Map<string, Promise<Running>>();

  const Process = module.define("Process", (state: ProcessState) => {
    /**
     * The command, from this module's memory or, for one rebuilt after the Durable Object
     * restarted, by reattaching to its keeper. `info` says how much of each stream code
     * already has (a replayed run gets those bytes from its journal), so the streams carry on
     * from there; a method, which has no info, reattaches from the start.
     */
    const live = async (
      context: WorkspaceModuleCallContext,
      info?: CodemodeMemberInfo,
    ): Promise<Running> => {
      const entry = running.get(state.id);
      if (entry !== undefined) return entry;
      if (state.detachable === undefined || released.has(state.id)) throw new Error(GONE);
      const pending = attaching.get(state.id);
      if (pending !== undefined) return pending;
      const detachable = state.detachable;
      const attached = (async () => {
        const fs = options.fs();
        // Where this call says code is: no further on in either stream than the call that opens
        // it, which may come later and skips ahead.
        const from = { stdout: deliveredOf(info, "stdout"), stderr: deliveredOf(info, "stderr") };
        // A stream code cancelled before the restart was being drained: its output is ignored
        // now, as nothing would read it, and it mustn't hold the command's exit back.
        const wants = (which: "stdout" | "stderr") =>
          state[which] && !cancelledOf(info, which) ? "pipe" : "ignore";
        const proc = await attachRemoteExec(
          {
            target: await target(context),
            fs,
            agentPath,
            reattach: { target: () => options.target(context), ...reattach },
            ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
            ...(options.containerRoot ? { containerRoot: options.containerRoot } : {}),
            ...(options.limits ? { limits: options.limits } : {}),
          },
          state.id,
          {
            stdout: wants("stdout"),
            stderr: wants("stderr"),
            pull: [...detachable.pull],
            ...(detachable.cwd === null ? {} : { cwd: detachable.cwd }),
            ...(detachable.signal === undefined ? {} : { signal: detachable.signal }),
            from,
          },
        );
        const rebuilt: Running = {
          proc,
          settings,
          fs,
          id: state.id,
          streamed: false,
          outputTaken: false,
          exited: false,
          opened: {},
          from,
        };
        const exited = () => {
          rebuilt.exited = true;
        };
        proc.exitCode.then(exited, exited);
        running.set(state.id, rebuilt);
        return rebuilt;
      })();
      attaching.set(state.id, attached);
      try {
        return await attached;
      } finally {
        attaching.delete(state.id);
      }
    };
    const pipe =
      (which: "stdout" | "stderr") =>
      async (context: WorkspaceModuleCallContext, info: CodemodeMemberInfo) => {
        const entry = await live(context, info);
        if (entry.outputTaken) throw new TypeError(`exec: output() has already read ${which}`);
        let stream = entry.proc[which];
        // Cancelled before a restart, so reattached without it: nothing is left for code to read.
        if (stream === undefined && entry.from !== undefined && state[which])
          return (entry.opened[which] ??= new ReadableStream<Uint8Array>({
            start: (controller) => controller.close(),
          }));
        if (stream === undefined) throw new TypeError(`exec: ${which} isn't piped`);
        entry.streamed = true;
        if (entry.opened[which] === undefined && entry.from !== undefined) {
          // Reattached from what an earlier call said code had: this stream's own call knows
          // better, and code gets the bytes between from its journal.
          const skip = deliveredOf(info, which) - entry.from[which];
          if (skip < 0)
            throw new Error(`exec: ${which} can't go back ${-skip} bytes after a restart`);
          if (skip > 0) stream = skipBytes(stream, skip);
        }
        return (entry.opened[which] ??= drainOnCancel(stream));
      };
    return {
      pid: field(state.pid),
      isPty: field(false),
      stdin: state.stdin
        ? writable(async (context) => {
            const stream = (await live(context)).proc.stdin;
            // Rebuilt after a restart: the command carried on only because its stdin had ended.
            if (stream === undefined)
              throw new TypeError("exec: this command's stdin ended before the restart");
            return stream;
          })
        : field(null),
      stdout: state.stdout ? readable(pipe("stdout")) : field(null),
      stderr: state.stderr ? readable(pipe("stderr")) : field(null),
      // After the pull, so its files are in the workspace by then.
      exitCode: promised(async (context, info) => (await live(context, info)).proc.exitCode),
      output: async (_args, context) => takeOutput(await live(context), context.signal) as never,
      kill: async ([signal], context) => {
        const number = signalOf(signal);
        (await live(context)).proc.kill(number);
        return null;
      },
      resize: async () => {
        throw new TypeError("exec: remote exec has no pty, so it can't be resized");
      },
      // The scope that made it ended, paused, or let it go: kill what's still running, which also
      // skips its pull. A pipe nobody reads holds the command's exit back, and with it the end of
      // its session and the root's lock, so drain whatever is still unread.
      [Symbol.asyncDispose]: async () => {
        const entry = running.get(state.id);
        if (entry === undefined) return;
        running.delete(state.id);
        released.add(state.id);
        if (!entry.exited) entry.proc.abort();
        for (const which of ["stdout", "stderr"] as const) {
          const opened = entry.opened[which];
          const source = entry.proc[which];
          if (opened !== undefined) {
            // Code's stream: the bridge may still hold its reader, so cancel through it if not.
            if (!opened.locked) void opened.cancel().catch(() => undefined);
          } else if (source !== undefined && !source.locked) {
            drain(source.getReader());
          }
        }
      },
    };
  });

  return module.module({
    // A command's id comes from the call's alone, so running the call again finds the keeper the
    // first attempt started, and reattaches to it instead. Only a stream as stdin can't be sent
    // again: an interruption while such a command starts fails the run.
    exec: unsafeToRepeat(async ([argv, rawOptions], context) => {
      if (!options.readOnly && context.access !== "read-write")
        throw new Error("codemode:exec requires Workspace write access.");
      const args = strings(argv, "argv");
      if (!args?.length) throw new TypeError("exec: argv must be a non-empty array of strings");
      const parsed = parseOptions(rawOptions);
      const own = options.readOnly ? readOnlyOptions(parsed) : parsed;
      const execOptions: RemoteExecOptions = {
        ...own,
        env: { ...(await options.env?.(context)), ...own.env },
      };
      // Before anything reaches the container, not even the install check.
      if (execOptions.signal?.aborted) {
        const error = new Error("The operation was aborted");
        error.name = "AbortError";
        throw error;
      }
      // Until it has started, the command is this call's: when the call is aborted, because the
      // run was cancelled or the call passed its deadline, the start is given up, as an abort of
      // code's own signal gives it up. Once it has started, its Process is what stops it.
      const starting = new AbortController();
      const giveUp = () => starting.abort(context.signal.reason);
      if (context.signal.aborted) giveUp();
      else context.signal.addEventListener("abort", giveUp, { once: true });
      const signal =
        execOptions.signal === undefined
          ? starting.signal
          : AbortSignal.any([execOptions.signal, starting.signal]);
      const fs = options.fs();
      const id = await jobId(context.callId);
      const run = async () => {
        const config = {
          target: await unlessAborted(target(context), signal),
          fs,
          agentPath,
          id,
          reattach: { target: () => options.target(context), ...reattach },
          ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
          ...(options.containerRoot ? { containerRoot: options.containerRoot } : {}),
          ...(options.limits ? { limits: options.limits } : {}),
        };
        for (let attempt = 1; ; attempt++) {
          try {
            return await remoteExec(config, args, { ...execOptions, signal });
          } catch (error) {
            if (!(error instanceof RemoteExecError && error.code === "exists")) throw error;
          }
          // An earlier attempt of this call got as far as the keeper, and lost the answer (the
          // Durable Object restarted meanwhile, say): carry on with its command. Code has read
          // nothing, and written nothing: one whose stdin was still open is stopped. If the
          // command never started, the keeper lets go of the id: start it here.
          try {
            return await attachRemoteExec(config, id, {
              stdout: execOptions.stdout ?? "pipe",
              stderr: execOptions.stderr ?? "pipe",
              pull: execOptions.pull ?? [],
              ...(execOptions.cwd === undefined ? {} : { cwd: execOptions.cwd }),
              signal,
            });
          } catch (error) {
            if (!(error instanceof RemoteExecError && error.code === "unstarted") || attempt >= 3)
              throw error;
          }
        }
      };
      const start = async (): Promise<RemoteProcess> => {
        try {
          return await run();
        } catch (error) {
          // A container replaced since the last install (a fresh image, a lost snapshot) no longer
          // has the binary: forget that it was installed and try once more. Errors about the call
          // itself (a bad option, a command that can't start, an abort) aren't retried. A stream
          // passed as stdin can only be read once, so neither is a call that took one.
          if (
            error instanceof TypeError ||
            (error instanceof Error && error.name === "AbortError") ||
            (error instanceof RemoteExecError && error.code !== "session") ||
            execOptions.stdin instanceof ReadableStream
          ) {
            throw error;
          }
          installed = undefined;
          return await run();
        }
      };
      let proc: RemoteProcess;
      try {
        proc = await start();
      } finally {
        context.signal.removeEventListener("abort", giveUp);
      }
      const entry: Running = {
        proc,
        settings,
        fs,
        id,
        streamed: false,
        outputTaken: false,
        exited: false,
        opened: {},
      };
      const exited = () => {
        entry.exited = true;
      };
      proc.exitCode.then(exited, exited);
      running.set(id, entry);
      return Process({
        id,
        pid: proc.pid,
        stdin: execOptions.stdin === "pipe",
        stdout: (execOptions.stdout ?? "pipe") === "pipe",
        stderr: (execOptions.stderr ?? "pipe") === "pipe",
        detachable: {
          pull: execOptions.pull ?? [],
          cwd: execOptions.cwd ?? null,
          ...(execOptions.signal === undefined ? {} : { signal: execOptions.signal }),
        },
      });
    }, streamsStdin),
  });
}

export { RemoteExecError };
