/**
 * One remote exec call, from the Durable Object's side: session, push, prepare,
 * the raw run, pull, close. The streams of the returned process are exec #2's own.
 */
import { hex, type SyncFs } from "./fs";
import {
  DEFAULT_DETACH_MS,
  isDisconnect,
  reattach as reattachJob,
  Stitch,
  type Attachment,
  type ReattachOptions,
} from "./reattach";
import { SessionClient, RemoteExecError } from "./session";
import {
  DEFAULT_LIMITS,
  pull,
  push,
  skippedReport,
  type SyncLimits,
  type SyncReport,
} from "./sync";
import { startProcess, type ExecTarget } from "./target";
import { normalizeGlobs, relativeCwd } from "./walk";

export const DEFAULT_AGENT_PATH = "/usr/local/bin/remote-exec";

export interface RemoteExecConfig {
  target: ExecTarget;
  fs: SyncFs;
  /** The workspace directory that maps to `containerRoot`. */
  workspaceRoot?: string;
  containerRoot?: string;
  agentPath?: string;
  limits?: Partial<SyncLimits>;
  /** Session id; defaults to a random one. */
  id?: string;
  /**
   * Let commands outlive the target's calls (protocol 2): a keeper in the container owns the
   * command and spools its output, and when the target's call breaks (the sandbox's Durable Object
   * was reset) remoteExec() reattaches through a fresh `target.exec()` and resumes the streams
   * where they were. Not for commands whose stdin is a stream or `"pipe"` (it can't be resumed),
   * or whose `input` is over `MAX_INPUT`: those run as before.
   */
  reattach?: boolean | ReattachOptions;
}

export interface RemoteExecOptions {
  push?: string[];
  pull?: string[];
  user?: string;
  /** Who pushed files belong to, `"uid:gid"`, or `""` to leave them root's. Defaults to `user`. */
  pushOwner?: string;
  cwd?: string;
  env?: Record<string, string>;
  stdin?: ReadableStream<Uint8Array> | "pipe";
  /**
   * The command's whole stdin, closed after it; instead of `stdin`. A command that can reattach
   * gets it from the keeper (at most `MAX_INPUT` bytes), so it survives a reset; others get it
   * streamed, as `stdin`.
   */
  input?: Uint8Array | string;
  stdout?: "pipe" | "ignore";
  stderr?: "pipe" | "ignore" | "combined";
  signal?: AbortSignal;
  lockTimeoutMs?: number;
}

export interface RemoteProcess {
  readonly id: string;
  readonly pid: number;
  readonly stdin: WritableStream<Uint8Array> | undefined;
  readonly stdout: ReadableStream<Uint8Array> | undefined;
  readonly stderr: ReadableStream<Uint8Array> | undefined;
  /** Resolves after the command exits and pull has finished. */
  readonly exitCode: Promise<number>;
  readonly pushed: SyncReport;
  readonly pulled: Promise<SyncReport>;
  /** Signals every process the command started. */
  kill(signal?: number): void;
  /** What an aborted `signal` does: SIGKILL everything the command started, and skip pull. */
  abort(): void;
}

export class ExecSyncError extends Error {
  override name = "ExecSyncError";
  constructor(
    message: string,
    readonly exitCode: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

function abortError(): Error {
  const e = new Error("The operation was aborted");
  e.name = "AbortError";
  return e;
}

/**
 * Wait for a step that can't be stopped, such as a container coming up or the binary being
 * installed, unless `signal` aborts first. The step carries on, so a later call can use it; once
 * nobody is waiting for it, `discard` gets what it resolves with, to let go of.
 */
export function unlessAborted<T>(
  step: Promise<T>,
  signal: AbortSignal | undefined,
  discard?: (value: T) => void,
): Promise<T> {
  if (signal === undefined) return step;
  let waiting = true;
  void step.then(
    (value) => {
      if (!waiting) discard?.(value);
    },
    () => undefined,
  );
  if (signal.aborted) {
    waiting = false;
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      waiting = false;
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void step.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function mapCwd(cwd: string | undefined, workspaceRoot: string, containerRoot: string): string {
  const rel = relativeCwd(cwd, workspaceRoot);
  if (rel === undefined) {
    // An absolute path elsewhere in the container is the caller's to choose.
    if (cwd?.startsWith("/")) return cwd;
    throw new TypeError(`exec: cwd ${JSON.stringify(cwd)} reaches outside ${workspaceRoot}`);
  }
  return rel ? `${containerRoot.replace(/\/$/, "")}/${rel}` : containerRoot;
}

function checkUser(user: string | undefined): string {
  if (user === undefined || user === "") return "";
  if (!/^\d+:\d+$/.test(user))
    throw new TypeError(`exec: user must be numeric "uid:gid", got ${JSON.stringify(user)}`);
  return user;
}

/** The most `input` a command that can reattach takes: the keeper holds it. */
export const MAX_INPUT = 1024 * 1024;

/** The bytes of `input`. */
function inputBytes(input: Uint8Array | string | undefined): Uint8Array | undefined {
  return typeof input === "string" ? new TextEncoder().encode(input) : input;
}

/** Whether remoteExec() runs this command under a keeper, so it can reattach. */
export function isDetachable(
  reattach: RemoteExecConfig["reattach"],
  options: Pick<RemoteExecOptions, "stdin" | "input">,
): boolean {
  return (
    !!reattach &&
    options.stdin === undefined &&
    (inputBytes(options.input)?.byteLength ?? 0) <= MAX_INPUT
  );
}

/** A stream of `bytes`, for a command's stdin. */
function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

export async function remoteExec(
  config: RemoteExecConfig,
  argv: string[],
  options: RemoteExecOptions = {},
): Promise<RemoteProcess> {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== "string")) {
    throw new TypeError("exec: argv must be a non-empty array of strings");
  }
  if (options.signal?.aborted) throw abortError();
  if (options.input !== undefined && options.stdin !== undefined)
    throw new TypeError("exec: pass stdin or input, not both");
  const workspaceRoot = config.workspaceRoot ?? "/workspace";
  const containerRoot = config.containerRoot ?? "/workspace";
  const agentPath = config.agentPath ?? DEFAULT_AGENT_PATH;
  const limits = { ...DEFAULT_LIMITS, ...config.limits };
  const pushGlobs = normalizeGlobs(options.push, workspaceRoot, options.cwd);
  const pullGlobs = normalizeGlobs(options.pull, workspaceRoot, options.cwd);
  const cwd = mapCwd(options.cwd, workspaceRoot, containerRoot);
  const user = checkUser(options.user);
  const pushOwner = options.pushOwner === undefined ? user : checkUser(options.pushOwner);
  const id = config.id ?? `x${hex(crypto.getRandomValues(new Uint8Array(12)))}`;

  const reattach: ReattachOptions | undefined =
    config.reattach === true ? {} : config.reattach || undefined;
  const detachable = reattach !== undefined && isDetachable(reattach, options);
  const input = inputBytes(options.input);
  // Under a keeper, the command's stdin and its stderr are the keeper's: `run` only carries
  // what it spooled, and a combined stderr is in stdout's spool already.
  const runStdin = detachable
    ? undefined
    : (options.stdin ?? (input === undefined ? undefined : bytesStream(input)));
  const runStderr = detachable && options.stderr === "combined" ? "ignore" : options.stderr;

  const signal = options.signal;
  // The platform's exec() waits for a container that's still coming up, which can take as long as
  // the container takes to start. A session that starts after the abort is ended straight away.
  const session = await unlessAborted(
    SessionClient.start(config.target, agentPath, id),
    signal,
    (late) => late.abort(),
  );
  let started = false;
  let aborted = false;
  let exited = false;
  const signalCommand = (sig: number) => {
    if (exited) return;
    void session.request({ type: "signal", signal: sig }, "signaled").catch(() => undefined);
  };
  // One listener for the whole call. Before the command starts (waiting for the lock, pushing,
  // preparing), an abort ends the session, which fails the step in progress and never starts the
  // command; after, it SIGKILLs everything the command started and skips pull.
  const onAbort = () => {
    aborted = true;
    if (started) signalCommand(9);
    else session.abort();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    const begun = await session.request(
      {
        type: "begin",
        id,
        root: containerRoot,
        lock: pushGlobs.length + pullGlobs.length > 0,
        lockTimeoutMs: options.lockTimeoutMs ?? 60_000,
        ...(detachable ? { detachMs: reattach.detachMs ?? DEFAULT_DETACH_MS } : {}),
      },
      "begun",
    );
    const pushed = pushGlobs.length
      ? await push(
          session,
          config.fs,
          workspaceRoot,
          containerRoot,
          pushGlobs,
          pushOwner,
          limits,
          begun.lockWaitMs,
        )
      : { report: skippedReport(begun.lockWaitMs), hashes: new Map<string, Uint8Array>() };
    const { token } = await session.request(
      {
        type: "prepare",
        spec: {
          argv,
          cwd,
          env: options.env ?? {},
          user,
          ...(detachable && input !== undefined ? { stdin: input } : {}),
          ...(detachable && options.stderr === "combined" ? { mergeStderr: true } : {}),
        },
        pull: { root: containerRoot, globs: pullGlobs },
      },
      "prepared",
    );
    const run = await startProcess(
      config.target,
      [agentPath, "run", "--session", id, "--token", hex(token)],
      {
        ...(runStdin === undefined ? {} : { stdin: runStdin }),
        stdout: options.stdout ?? "pipe",
        stderr: runStderr ?? "pipe",
      },
    );
    const { pid } = await session.request({ type: "awaitStart" }, "started");
    // An abort that landed while the session answered has ended it already.
    if (aborted) throw abortError();
    started = true;

    if (detachable) {
      signal?.removeEventListener("abort", onAbort);
      return detached({
        config,
        id,
        agentPath,
        options,
        reattach,
        first: { session, run, pid },
        pushed,
        pullGlobs,
        limits,
        lockWaitMs: begun.lockWaitMs,
        aborted,
      });
    }

    let resolvePulled!: (r: SyncReport) => void;
    let rejectPulled!: (e: unknown) => void;
    const pulled = new Promise<SyncReport>((resolve, reject) => {
      resolvePulled = resolve;
      rejectPulled = reject;
    });
    pulled.catch(() => undefined);

    const exitCode = (async () => {
      let code: number;
      try {
        code = await run.exitCode;
      } catch (caught) {
        // Without the abort, the remote-exec session keeps its root's lock until it times out.
        session.abort();
        // With reattach, say why this one didn't: it's the caller's choice of stdin.
        const error =
          reattach !== undefined && (reattach.isDisconnect ?? isDisconnect)(caught)
            ? new RemoteExecError(
                "gone",
                `exec: the command was stopped when the connection to its container broke: only a command whose stdin isn't "pipe" or a stream outlives a restart (${caught instanceof Error ? caught.message : String(caught)})`,
              )
            : caught;
        rejectPulled(error);
        throw error;
      } finally {
        exited = true;
        signal?.removeEventListener("abort", onAbort);
      }
      try {
        if (aborted || pullGlobs.length === 0) {
          resolvePulled(skippedReport(begun.lockWaitMs));
          await session.close().catch(() => session.abort());
          return code;
        }
        const report = await pull(
          session,
          config.fs,
          workspaceRoot,
          pushed.hashes,
          limits,
          begun.lockWaitMs,
        );
        resolvePulled(report);
        await session.close().catch(() => session.abort());
        return code;
      } catch (error) {
        session.abort();
        rejectPulled(error);
        throw new ExecSyncError(
          `exec: the command exited ${code}, but pull failed: ${error instanceof Error ? error.message : String(error)}`,
          code,
          {
            cause: error,
          },
        );
      }
    })();

    return {
      id,
      pid,
      stdin: run.stdin,
      stdout: run.stdout,
      stderr: run.stderr,
      exitCode,
      pushed: pushed.report,
      pulled,
      abort: onAbort,
      kill: (signal = 15) => {
        if (!Number.isInteger(signal) || signal < 1 || signal > 64)
          throw new RangeError("exec: signal must be 1 to 64");
        signalCommand(signal);
      },
    };
  } catch (error) {
    if (!started) {
      session.abort();
      signal?.removeEventListener("abort", onAbort);
      // Whatever the step in progress failed with, the reason is the abort.
      if (aborted) throw abortError();
    }
    if (error instanceof RemoteExecError && error.code === "spawn") {
      // Match the platform: a command that can't start rejects exec().
      throw new RemoteExecError("spawn", `exec: ${error.message}`, error.errno);
    }
    throw error;
  }
}

/**
 * Close a kept command's session. Only a keeper that couldn't spool all the output fails it, with
 * `lost`: the output the caller got is incomplete. Any other failure just ends the session.
 */
async function closeKept(session: SessionClient): Promise<void> {
  try {
    await session.close();
  } catch (error) {
    session.terminate();
    if (error instanceof RemoteExecError && error.code === "lost") throw error;
  }
}

export interface AttachOptions {
  stdout?: "pipe" | "ignore";
  /** As the command was started: a combined stderr is in stdout's stream. */
  stderr?: "pipe" | "ignore" | "combined";
  /** The command's `pull` and `cwd`, so its changes are pulled back as they would have been. */
  pull?: string[];
  cwd?: string;
  signal?: AbortSignal;
  /** How much of each stream the caller already has: the streams carry on after those bytes. */
  from?: { stdout?: number; stderr?: number };
}

/**
 * Pick up a command that `remoteExec()` started with `reattach`, by its id (`RemoteProcess.id`),
 * when whoever started it is gone: the host's Durable Object restarted, say, and a replayed run
 * wants the command it started before. The process carries on as `remoteExec()`'s does, from the
 * bytes `from` says the caller has, to the command's real exit code, and pulls back as the
 * command would have. What push did isn't known here, so `pushed` reports it as skipped.
 * Fails with `RemoteExecError("gone")` when the command is no more: the container was replaced,
 * or nobody reattached within `detachMs`, or it was never detachable.
 */
export async function attachRemoteExec(
  config: RemoteExecConfig,
  id: string,
  options: AttachOptions = {},
): Promise<RemoteProcess> {
  // An aborted signal still attaches: the command may be running, and only then can it be killed,
  // which the process does at once, skipping the pull.
  const workspaceRoot = config.workspaceRoot ?? "/workspace";
  const agentPath = config.agentPath ?? DEFAULT_AGENT_PATH;
  const limits = { ...DEFAULT_LIMITS, ...config.limits };
  const pullGlobs = normalizeGlobs(options.pull, workspaceRoot, options.cwd);
  const reattach: ReattachOptions = config.reattach === true ? {} : config.reattach || {};
  const streams = {
    stdout: options.stdout ?? "pipe",
    stderr: options.stderr === "ignore" || options.stderr === "combined" ? "ignore" : "pipe",
  } as const;
  const from = { stdout: options.from?.stdout ?? 0, stderr: options.from?.stderr ?? 0 };
  const first = await reattachJob(
    id,
    agentPath,
    config.target,
    reattach,
    streams,
    () => ({ stdoutFrom: from.stdout, stderrFrom: from.stderr }),
    new Error("the host restarted"),
  );
  return detached({
    config,
    id,
    agentPath,
    options: { ...options, stdout: streams.stdout, stderr: streams.stderr },
    reattach,
    first,
    pushed: { report: skippedReport(0), hashes: new Map<string, Uint8Array>() },
    pullGlobs,
    limits,
    lockWaitMs: 0,
    aborted: false,
    from,
  });
}

interface DetachedArgs {
  config: RemoteExecConfig;
  id: string;
  agentPath: string;
  options: RemoteExecOptions;
  reattach: ReattachOptions;
  first: Attachment;
  pushed: { report: SyncReport; hashes: Map<string, Uint8Array> };
  pullGlobs: string[];
  limits: SyncLimits;
  lockWaitMs: number;
  aborted: boolean;
  /** Where the streams start: what whoever reads them already has. */
  from?: { stdout: number; stderr: number };
}

/**
 * The process of a detachable command: its streams and exit code survive the target's calls
 * breaking, by reattaching (reattach.ts) until the command's real exit code arrives.
 */
function detached(args: DetachedArgs): RemoteProcess {
  const { config, id, agentPath, options, reattach, pushed, pullGlobs, limits, lockWaitMs } = args;
  // A combined stderr is in stdout's spool, so there's no stderr to follow.
  const streams = {
    stdout: options.stdout ?? "pipe",
    stderr: options.stderr === "ignore" || options.stderr === "combined" ? "ignore" : "pipe",
  } as const;
  const stdout = streams.stdout === "pipe" ? new Stitch(args.from?.stdout) : undefined;
  const stderr = streams.stderr === "pipe" ? new Stitch(args.from?.stderr) : undefined;
  const signal = options.signal;
  let current = args.first;
  let aborted = args.aborted;
  let exited = false;
  const signalCommand = (sig: number) => {
    if (exited) return;
    void current.session
      .request({ type: "signal", signal: sig }, "signaled")
      .catch(() => undefined);
  };
  const onAbort = () => {
    aborted = true;
    signalCommand(9);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();

  let resolvePulled!: (r: SyncReport) => void;
  let rejectPulled!: (e: unknown) => void;
  const pulled = new Promise<SyncReport>((resolve, reject) => {
    resolvePulled = resolve;
    rejectPulled = reject;
  });
  pulled.catch(() => undefined);

  const fail = (error: unknown) => {
    stdout?.error(error);
    stderr?.error(error);
    current.session.terminate();
    rejectPulled(error);
  };

  const exitCode = (async () => {
    let code: number;
    try {
      for (;;) {
        const { run } = current;
        const feeds = [
          stdout && run.stdout ? stdout.feed(run.stdout) : undefined,
          stderr && run.stderr ? stderr.feed(run.stderr) : undefined,
        ].filter((f) => f !== undefined);
        try {
          // run exits with the command's status once the keeper has delivered all its output.
          [code] = await Promise.all([run.exitCode, ...feeds]);
          break;
        } catch (error) {
          if (!(reattach.isDisconnect ?? isDisconnect)(error)) throw error;
          // Stop the old attachment before counting what it delivered: from here on, nothing it
          // still reads reaches the caller, so the counts are exact.
          stdout?.detach();
          stderr?.detach();
          await Promise.allSettled(feeds);
          current.session.abort();
          current = await reattachJob(
            id,
            agentPath,
            config.target,
            reattach,
            streams,
            () => ({ stdoutFrom: stdout?.delivered ?? 0, stderrFrom: stderr?.delivered ?? 0 }),
            error,
          );
          // A kill sent while we were away went to the old session.
          if (aborted) signalCommand(9);
        }
      }
    } catch (error) {
      exited = true;
      signal?.removeEventListener("abort", onAbort);
      fail(error);
      throw error;
    }
    exited = true;
    signal?.removeEventListener("abort", onAbort);
    stdout?.close();
    stderr?.close();
    const session = current.session;
    try {
      if (aborted || pullGlobs.length === 0) {
        await closeKept(session);
        resolvePulled(skippedReport(lockWaitMs));
        return code;
      }
      const report = await pull(
        session,
        config.fs,
        config.workspaceRoot ?? "/workspace",
        pushed.hashes,
        limits,
        lockWaitMs,
      );
      resolvePulled(report);
      await closeKept(session);
      return code;
    } catch (error) {
      session.terminate();
      rejectPulled(error);
      if (error instanceof RemoteExecError && error.code === "lost") throw error;
      throw new ExecSyncError(
        `exec: the command exited ${code}, but pull failed: ${error instanceof Error ? error.message : String(error)}`,
        code,
        { cause: error },
      );
    }
  })();

  return {
    id,
    get pid() {
      return current.pid;
    },
    stdin: undefined,
    stdout: stdout?.stream,
    stderr: stderr?.stream,
    exitCode,
    pushed: pushed.report,
    pulled,
    abort: onAbort,
    kill: (sig = 15) => {
      if (!Number.isInteger(sig) || sig < 1 || sig > 64)
        throw new RangeError("exec: signal must be 1 to 64");
      signalCommand(sig);
    },
  };
}
