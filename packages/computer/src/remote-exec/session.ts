/**
 * The host's side of `remote-exec session` (exec #1): framed requests to its stdin, framed responses
 * from its stdout, strictly in order. Its stderr is the session's log.
 */
import { FrameReader } from "./framing";
import { decodeResponse, encodeRequest, type Request, type Response } from "./messages";
import { startProcess, type ExecTarget, type ResolvedProcess } from "./target";

export class RemoteExecError extends Error {
  override name = "RemoteExecError";
  constructor(
    readonly code: string,
    message: string,
    readonly errno = 0,
  ) {
    super(message);
  }
}

type ResponseOf<T extends Response["type"]> = Extract<Response, { type: T }>;

const MAX_LOG_LINES = 200;
/** How long a terminated session's output is still read, for its relay to hand the keeper Close. */
const TERMINATE_DRAIN_MS = 120_000;

export class SessionClient {
  readonly #process: ResolvedProcess;
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #reader: FrameReader;
  /** Serialises request/response exchanges: one reply in flight at a time. */
  #queue: Promise<unknown> = Promise.resolve();
  /** Serialises reads of the frame reader: a terminated session's drain follows any in flight. */
  #reads: Promise<unknown> = Promise.resolve();
  /** Rejects once the session is terminated, failing the exchange in progress at once. */
  readonly #ended: Promise<never>;
  #end!: (reason: unknown) => void;
  #closed = false;
  readonly logs: string[] = [];

  private constructor(process: ResolvedProcess) {
    if (!process.stdin || !process.stdout)
      throw new RemoteExecError("target", "the target didn't pipe the session's stdio");
    this.#process = process;
    this.#writer = process.stdin.getWriter();
    this.#reader = new FrameReader(process.stdout);
    this.#ended = new Promise<never>((_, reject) => {
      this.#end = reject;
    });
    this.#ended.catch(() => undefined);
    if (process.stderr) void this.#collectLogs(process.stderr);
  }

  #read(): Promise<Uint8Array | undefined> {
    const read = this.#reads.then(() => this.#reader.next());
    this.#reads = read.catch(() => undefined);
    return read;
  }

  /**
   * Start `remote-exec session`. With `attach`, a session for a command a keeper already has
   * (protocol 2): its first request is `reattach`, and a container without it answers `gone`.
   */
  static async start(
    target: ExecTarget,
    agentPath: string,
    id: string,
    options: { attach?: boolean } = {},
  ): Promise<SessionClient> {
    const argv = [agentPath, "session", "--id", id, ...(options.attach ? ["--attach"] : [])];
    const process = await startProcess(target, argv, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    return new SessionClient(process);
  }

  get exitCode(): Promise<number> {
    return this.#process.exitCode;
  }

  /** Send a request with no reply (push chunks). */
  async send(request: Request): Promise<void> {
    await this.#writer.write(encodeRequest(request));
  }

  /** Read the next response; an `error` response throws. */
  async next(): Promise<Response> {
    const frame = await Promise.race([this.#read(), this.#ended]);
    if (frame === undefined) {
      const tail = this.logs.slice(-5).join("\n");
      throw new RemoteExecError(
        "session",
        `the session ended unexpectedly${tail ? `:\n${tail}` : ""}`,
      );
    }
    const response = decodeResponse(frame);
    if (response.type === "error")
      throw new RemoteExecError(response.code, response.message, response.errno);
    return response;
  }

  async expect<T extends Response["type"]>(type: T): Promise<ResponseOf<T>> {
    const response = await this.next();
    if (response.type !== type)
      throw new RemoteExecError("protocol", `expected ${type}, got ${response.type}`);
    return response as ResponseOf<T>;
  }

  exclusive<T>(exchange: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(exchange, exchange);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  request<T extends Response["type"]>(request: Request, reply: T): Promise<ResponseOf<T>> {
    return this.exclusive(async () => {
      await this.send(request);
      return this.expect(reply);
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    try {
      await this.request({ type: "close" }, "closed");
    } finally {
      this.abort();
    }
  }

  /**
   * End a detachable session for good: to a keeper, stdin closing only means "detached", so send
   * Close first (it kills the command if it still runs), without waiting for the answer. The
   * exchange in progress fails at once, but the session's output is read on until it ends:
   * cancelling it could end the relay before it hands the keeper Close, or fail the keeper's
   * last answer, and either reads as a detach.
   */
  terminate(): void {
    if (this.#closed) return;
    this.#closed = true;
    void this.#writer.write(encodeRequest({ type: "close" })).catch(() => undefined);
    void this.#writer.close().catch(() => undefined);
    this.#end(new RemoteExecError("closed", "the session was closed"));
    void this.#drain();
  }

  async #drain(): Promise<void> {
    const deadline = Date.now() + TERMINATE_DRAIN_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), TERMINATE_DRAIN_MS);
    });
    try {
      while (Date.now() < deadline) {
        const frame = await Promise.race([this.#read(), late]);
        if (frame === undefined || frame === "late") break;
      }
    } catch {
      // The session's output broke: nothing more to read.
    } finally {
      clearTimeout(timer);
      await this.#reader.cancel();
    }
  }

  /**
   * Close the session's stdin. The session treats that as "the host is gone": it kills the
   * command and everything it started, removes its socket and exits.
   */
  abort(): void {
    if (this.#closed) return;
    this.#closed = true;
    void this.#writer.close().catch(() => undefined);
    void this.#reader.cancel().catch(() => undefined);
  }

  async #collectLogs(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let partial = "";
    try {
      for await (const chunk of stream) {
        partial += decoder.decode(chunk, { stream: true });
        const lines = partial.split("\n");
        partial = lines.pop() ?? "";
        for (const line of lines) {
          if (line) this.logs.push(line);
          if (this.logs.length > MAX_LOG_LINES) this.logs.shift();
        }
      }
    } catch {
      // The session went away; its logs end here.
    }
  }
}
