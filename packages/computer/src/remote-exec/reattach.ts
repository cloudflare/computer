/**
 * Reattaching to a command that outlived its execs (protocol 2), which every command does: when
 * the target's calls break,
 * typically because the sandbox's Durable Object was reset by a deploy, the container's keeper still
 * runs the command and spools its output. `remoteExec()` then starts `remote-exec session --attach`
 * and a new `remote-exec run` through a fresh `target.exec()`, asks for the output from the bytes
 * it already delivered, and carries on: callers see one uninterrupted stdout and stderr and the
 * command's real exit code.
 */
import { hex } from "./fs";
import { PROTOCOL } from "./messages";
import { RemoteExecError, SessionClient } from "./session";
import { startProcess, type ExecTarget, type ResolvedProcess } from "./target";

export interface ReattachOptions {
  /**
   * How long the container keeps a command nobody is attached to, and so how long to keep trying
   * to reattach after a disconnect. Default 3 minutes.
   */
  retentionMs?: number;
  /**
   * The target for each reattach. A stub to a reset Durable Object can stay broken, so a host
   * that can should mint a new one here. Defaults to the config's target.
   */
  target?: () => ExecTarget | Promise<ExecTarget>;
  /**
   * Which errors mean "the target's call broke, the container may be fine": reconnect and carry
   * on. Defaults to `isDisconnect()`.
   */
  shouldReconnect?: (error: unknown) => boolean;
  /** Called before each reattach attempt, for logs. */
  onReattach?: (event: ReattachEvent) => void;
}

export interface ReattachEvent {
  attempt: number;
  error: unknown;
  stdoutFrom: number;
  stderrFrom: number;
}

export const DEFAULT_RETENTION_MS = 3 * 60 * 1000;

/** `options.retentionMs`, checked: a command must outlive its execs for a while. */
export function retentionMs(options: ReattachOptions): number {
  const ms = options.retentionMs ?? DEFAULT_RETENTION_MS;
  if (!Number.isFinite(ms) || ms < 1 || ms > 0xffffffff)
    throw new RangeError("exec: reattach.retentionMs must be at least 1 and fit 32 bits");
  return Math.floor(ms);
}

/** Before reattach attempt `attempt` + 1: exponential, capped, with full jitter. */
export function backoff(attempt: number, random = Math.random): number {
  return Math.floor(random() * Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS));
}

const BACKOFF_BASE_MS = 200;
const BACKOFF_MAX_MS = 5_000;

const DISCONNECTS = [
  "Network connection lost",
  "disconnected prematurely",
  "abortAllDurableObjects",
  "Durable Object reset",
  "Durable Object's code has been updated",
  "was reset",
  "broken stub",
];

export function isDisconnect(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return DISCONNECTS.some((m) => message.includes(m));
}

/**
 * One stream as callers see it, fed by one attachment's stream after another. `delivered` counts
 * the bytes handed to the caller, which is where a reattach resumes.
 */
export class Stitch {
  delivered: number;
  readonly stream: ReadableStream<Uint8Array>;
  #controller!: ReadableStreamDefaultController<Uint8Array>;
  #waiters: (() => void)[] = [];
  #gen = 0;
  #reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  #cancelled = false;
  #done = false;

  /** `delivered`: where the stream starts, for one that someone has read part of already. */
  constructor(delivered = 0) {
    this.delivered = delivered;
    this.stream = new ReadableStream<Uint8Array>({
      start: (c) => {
        this.#controller = c;
      },
      pull: () => this.#wake(),
      cancel: () => {
        this.#cancelled = true;
        this.#wake();
      },
    });
  }

  #wake(): void {
    for (const w of this.#waiters.splice(0)) w();
  }

  /** Copy `source` to the caller until it ends (resolves) or breaks (rejects). */
  async feed(source: ReadableStream<Uint8Array>): Promise<void> {
    const gen = ++this.#gen;
    const reader = source.getReader();
    this.#reader = reader;
    for (;;) {
      const { done, value } = await reader.read();
      if (gen !== this.#gen) return;
      if (done) return;
      // A caller that stopped reading still lets the command finish: drop the bytes.
      if (this.#cancelled) continue;
      this.#controller.enqueue(value);
      this.delivered += value.byteLength;
      while (!this.#cancelled && gen === this.#gen && (this.#controller.desiredSize ?? 1) <= 0)
        await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }

  /** Stop the current feed: nothing it reads from now on reaches the caller. */
  detach(): void {
    this.#gen++;
    this.#wake();
    void this.#reader?.cancel().catch(() => undefined);
    this.#reader = undefined;
  }

  close(): void {
    if (this.#done) return;
    this.#done = true;
    if (!this.#cancelled) {
      try {
        this.#controller.close();
      } catch {
        // Already closed or errored.
      }
    }
  }

  error(e: unknown): void {
    if (this.#done) return;
    this.#done = true;
    try {
      this.#controller.error(e);
    } catch {
      // Already closed or errored.
    }
  }
}

export interface Attachment {
  session: SessionClient;
  run: ResolvedProcess;
  pid: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reattach to job `id` until it works, `gone` says the job is no more, or `retentionMs` passes,
 * after which the keeper has let it go. Each attempt is a fresh `target.exec()` for the session
 * and one for `run`. A command whose stdin hadn't ended is stopped: what was being written to it
 * when the call broke is lost.
 */
export async function reattach(
  id: string,
  agentPath: string,
  defaultTarget: ExecTarget,
  options: ReattachOptions,
  streams: { stdout: "pipe" | "ignore"; stderr: "pipe" | "ignore" },
  from: () => { stdoutFrom: number; stderrFrom: number },
  cause: unknown,
): Promise<Attachment> {
  const deadline = Date.now() + retentionMs(options);
  let last = cause;
  for (let attempt = 1; ; attempt++) {
    const offsets = from();
    options.onReattach?.({ attempt, error: last, ...offsets });
    let session: SessionClient | undefined;
    try {
      const target = options.target ? await options.target() : defaultTarget;
      session = await SessionClient.start(target, agentPath, id, { attach: true });
      const r = await session.request({ type: "reattach", ...offsets }, "reattached");
      if (r.protocol !== PROTOCOL)
        throw new RemoteExecError("protocol", `the keeper speaks protocol ${r.protocol}`);
      if (r.stdinOpen && !r.exited) {
        // Closing ends the keeper, and the command with it.
        await session.close().catch(() => undefined);
        throw new RemoteExecError(
          "stdin",
          `exec: the command was stopped after its connection broke (${errorText(cause)}): its stdin was still open, and what was being written to it is lost. A command carries on after a restart once its stdin has ended.`,
        );
      }
      const run = await startProcess(
        target,
        [agentPath, "run", "--session", id, "--token", hex(r.token)],
        streams,
      );
      const { pid } = await session.request({ type: "awaitStart" }, "started");
      return { session, run, pid };
    } catch (error) {
      session?.abort();
      // The keeper took this id, but its command never started: the caller may start it again.
      if (
        error instanceof RemoteExecError &&
        (error.code === "unstarted" || error.code === "stdin")
      )
        throw error;
      if (
        error instanceof RemoteExecError &&
        (error.code === "gone" || error.code === "protocol")
      ) {
        throw new RemoteExecError(
          error.code,
          `exec: the command is lost after its connection broke (${errorText(cause)}): ${error.message}`,
          error.errno,
        );
      }
      last = error;
      if (Date.now() >= deadline) {
        throw new RemoteExecError(
          "reattach",
          `exec: couldn't reattach to the command after its connection broke (${errorText(cause)}): ${errorText(error)}`,
        );
      }
      await sleep(Math.min(backoff(attempt), Math.max(0, deadline - Date.now())));
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
