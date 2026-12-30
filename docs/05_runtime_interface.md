# 05. Runtime Interface

Workspace exposes one execution router:

```ts
const handle = await workspace.runtime.exec(source, {
  backend: "container-shell",
  cwd: "/workspace",
  encoding: "utf8",
});

const result = await handle.result();
```

The backend ID defines how `source` is interpreted. Command runtimes accept shell syntax; module runtimes accept their documented programming language.

## API

```ts
interface WorkspaceRuntime {
  exec(source: string, options?: WorkspaceRuntimeExecOptions): Promise<WorkspaceRuntimeExecHandle>;
  getExec(id: string, options?: WorkspaceRuntimeGetOptions): Promise<WorkspaceRuntimeExecHandle>;
  killExec(id: string, options?: WorkspaceRuntimeKillOptions): Promise<void>;
  disposeExec(id: string, options?: WorkspaceRuntimeDisposeOptions): Promise<void>;
}

interface WorkspaceRuntimeExecOptions {
  id?: string;
  backend?: string;
  cwd?: string;
  encoding?: "utf8";
  input?: WorkspaceRuntimeValue;
  timeoutMs?: number;
  env?: Record<string, string>;
  stdin?: Uint8Array | string;
  metadata?: Record<string, string>;
  output?: { maxLines?: number; maxBytes?: number } | false;
}

interface WorkspaceRuntimeExecHandle extends ReadableStream<WorkspaceRuntimeEvent> {
  readonly id: string;
  readonly backend: string;
  result(): Promise<WorkspaceRuntimeResult>;
  kill(signal?: KillSignal): Promise<void>;
  [Symbol.dispose](): void;
}
```

`input` is accepted by callable backends and rejected by the rest; it carries a structured value that the callable backend returns a structured value for. `env` is accepted everywhere: command backends inherit it for the spawned command, and the JavaScript module backend exposes it through `process.env`. Its values apply to that execution only and do not change later executions. `stdin` is the caller-supplied standard input, accepted by backends that model it (the JavaScript module backend reads it through `process.stdin`). `cwd` is the command working directory or the base for durable relative module imports. `metadata` is for host modules: the JavaScript module backend hands it to every host module call as `context.execution.metadata` and keeps it from the run's code, and backends without host modules ignore it. A handle is single-consumer: call `result()` or consume its event stream, not both. Repeated `result()` calls return the same promise. `backend` records the resolved backend needed for later reattachment.

## Execution ids

`exec()` takes an `id`, or makes one up. An id addresses one execution on its backend until the execution is disposed, and the backend refuses to reuse it. `CodemodeBackend`'s errors for ids carry a `code`, so callers can branch on it rather than on the message:

| Code | Meaning |
| --- | --- |
| `EEXEC_BUSY` | `exec()` was given the id of an execution that's starting or running, or `disposeExec()` one that's running. |
| `EEXEC_EXISTS` | `exec()` was given the id of an execution that has ended but hasn't been disposed. |
| `ENOENT` | `getExec()`, `killExec()`, `detachExec()` or `disposeExec()` was given an id with no execution. |

On `CodemodeBackend`, a call by id waits for an execution with that id that's still starting, so `getExec()` right after a refused `exec()` finds it. The [`exec` tool's `id`](./09_tool_interface.md#run-ids) attaches to a tool call's run this way.

## Results

```ts
interface WorkspaceRuntimeResult {
  status: "completed" | "failed" | "cancelled";
  exitCode: number;
  stdout: Uint8Array | string;
  stderr: Uint8Array | string;
  value?: WorkspaceRuntimeValue;
  truncated?: { stdout?: TruncatedOutput; stderr?: TruncatedOutput };
  pushed: number;
  pulled: number;
  skipped: SkippedEntry[];
  sync:
    | { status: "complete"; applied: number; skipped: SkippedEntry[] }
    | { status: "pending"; applied: number; skipped: SkippedEntry[]; error: string };
}

type TruncatedOutput = (
  | { status: "saved"; path: string } // the full output, byte for byte
  | { status: "not-saved"; reason: string }
) & {
  totalBytes: number;
  totalLines: number;
  firstLine: number; // first line kept
  partialLine: boolean; // kept part starts mid-line (one line longer than maxBytes)
};
```

## Long output

Every backend's output goes through the same limits, modeled on pi's bash tool. A stream that fits 2000 lines and 64 KiB comes back whole. A longer one comes back as its last 2000 lines or 64 KiB, whichever is hit first, and its full output is saved byte for byte to a Workspace file, which `truncated.stdout.path` (or `stderr`) names:

```ts
const result = await (await ws.runtime.exec("npm test", { encoding: "utf8" })).result();
if (result.truncated?.stdout?.status === "saved") {
  const full = await ws.fs.readFile(result.truncated.stdout.path, "utf8");
}
```

```mermaid
flowchart LR
  B[backend events] --> S{over 2000 lines<br/>or 64 KiB?}
  S -- no --> R[result keeps all output]
  S -- yes --> F["/.computer/output/backend.id.stdout.log<br/>(full output, streamed)"]
  S -- yes --> T[result keeps the last lines<br/>+ truncated.stdout]
```

- Memory stays bounded: once a stream passes the limits, only a window of its end, a few times `maxBytes`, stays in memory. The rest streams into the file through the chunked writer, and a command that prints faster than storage writes waits for it rather than queueing output.
- A streaming caller still gets every chunk. The `exit` event carries the same `truncated` field, sent after the file is written.
- The file holds raw bytes, so binary output such as an image survives. Open it with `workspace.fs` or the `read` tool, which detects images by content.
- `new Workspace({ output })` sets the limits, the directory (`/.computer/output`) and how many files to keep (the newest 50). Cleanup only removes files it named (`*.stdout.log`, `*.stderr.log`). `output: false` keeps all output and saves nothing. `exec(..., { output })` overrides the limits for one run.
- The files are ordinary Workspace files. A container backend receives them on its next push like any other change.
- If saving fails, for example under a read-only mount, the entry has `status: "not-saved"` and a `reason`; the result still holds the last lines.

Command backends leave `value` unset. `codemode` uses `value` for the module's structured return value and reports a zero-entry completed sync. A command can complete while its post-command pull fails; in that case `sync.status` is `"pending"`, and the next `pull()` resumes the operation from its durable watermark without rerunning the command.

## Backend routing

```ts
await workspace.runtime.exec("grep -R TODO .", {
  backend: "worker-shell",
});

await workspace.runtime.exec("npm test", {
  backend: "container-shell",
});

await workspace.runtime.exec(
  `
    import fs from "node:fs/promises";
    export default async () => fs.readFile("/workspace/package.json", "utf8");
  `,
  { backend: "codemode" },
);
```

Omitting `backend` selects the first configured backend. Backend selection is routing, not authorization; public gateways must validate it against server-side policy.

`workspace.runtime.backends()` lists the registered backends in registration order, each with what it says about itself:

```ts
workspace.runtime.backends();
// [
//   { id: "codemode", protocol: "module", callable: true, description: "..." },
//   { id: "container-shell", protocol: "command", callable: false, description: "..." },
// ]
```

- `protocol` says what `exec` source means there: a shell command (`"command"`) or module source (`"module"`).
- `callable` says whether the backend takes structured `input` and returns a `value`.
- `description`, when present, is what the backend tells a model about itself. `CodemodeBackend` lists its source language and every module code can import, and `WorkerShellBackend` and `ContainerBackend` describe what they can run. The `exec` tool builds its description from these.

The list is fixed when the Workspace is constructed. A client from `getWorkspace()` takes a copy of it when the client loads, so once awaited the answer is the same locally and over RPC. Before then, the client reports no backends.

## Command synchronization

Command backends continue to use the existing synchronization bracket:

```text
push → spawn → events/result → pull
```

A backend with `sync: "none"`, such as `worker-shell`, shares the host store and reports zero push/pull counts. A Container has its own VFS and synchronizes changes before and after command execution. Fully draining either `result()` or the event stream completes the post-command pull before the stream closes.

The pre-command push is a safety gate, not a best-effort optimization. The push and spawn use the same backend handle. If that handle fails before dispatch, the reconnect retry repeats both steps on the replacement container so the command cannot skip its push. If the push still fails, `exec()` rejects before the spawn request is sent; `pushed: 0` means a successful push found no entries, not that synchronization failed. A failed post-command pull does not change the completed command result. The pull is fenced to the runtime UUID that ran the command, so reconnecting to an empty replacement cannot report a clean zero-entry sync. It reports `sync.status: "pending"` and records that UUID in Workspace storage. A later `pull()` finishes the sync against the original runtime when it can, and does not report complete until it has pulled every pending command's changes. If that runtime was replaced, the changes went with it: that `pull()` rejects once with a `WorkspaceSyncLostError` (`code: "ESYNC_LOST"`, with the lost ids in `runtimeIds`), and the next `pull()` synchronizes the live runtime.

Container connection failures also get one backend-internal reconnect attempt. Sync calls are safe to repeat. `getExec`, `killExec`, and `disposeExec` are retried only when the new connection reaches the same computerd runtime; a replacement container returns `EEXEC_LOST` instead of applying an old execution id to its new process table. `shell.exec` is different: the backend retries it only when connection setup failed or a locally disposed stub proves that no request was sent. If the transport fails after computerd may have accepted the spawn, the error states that the command may have started and the backend does not replay it. A failure while reading the event stream also invalidates the connection without rerunning the command.

Module backends use host capability calls against the authoritative Workspace and therefore require no push/pull round trip.

## Lifecycle differences

`container-shell` provides computerd's retained process log, replay, signals, and disposal. Execution handles are scoped to the UUID of the container process that accepted them, so they cannot target a reused execution id after process replacement. The latest UUID owner for each execution ID is stored in Workspace SQLite, with a bounded in-memory LRU cache, so direct by-ID operations preserve the fence across Durable Object incarnation and cache eviction.

`codemode` provides a Workspace-owned execution journal, retained result/events, host cancellation, and explicit disposal. Active Workers cannot be serialized across host restart; orphaned running records are reconciled to failed.

`worker-shell` intentionally preserves one-call, buffered-result behavior in this release. It does not retain executions for later reattachment or disposal. `timeoutMs` and a concurrent `killExec()` for a caller-supplied execution ID cooperatively abort just-bash at statement boundaries; by the time an ordinary `exec()` promise returns, the command has already settled. Use the Container or JavaScript isolate when detached execution and retained lifecycle are required.

## Detaching

Whoever starts an exec usually waits on it for its result. Sometimes that's the wrong thing to do: an exec waiting for a person in [`ctx.interrupt()`](./17_isolate_javascript.md#waiting-for-an-answer) can take hours, and an agent waiting on it can't tell anyone what's happening. Detaching an exec says that nothing waits on it any more. The exec keeps going, and when it exits, its backend hands how it ended to `onDetachedExit`. Only `CodemodeBackend` can detach so far, and only when it has `onDetachedExit`. Detaching is experimental.

```ts
const workspace = new Workspace({
  storage: ctx.storage,
  backends: [
    new CodemodeBackend({
      loader: env.LOADER,
      onInterrupt: "replay",
      onDetachedExit: async (exec) => {
        // exec: { id, backend, status, exitCode, result?, metadata, stdout, stderr, exitedAt }
        await conversations.get(exec.metadata.conversation).execEnded(exec);
      },
    }),
  ],
});

const exec = await workspace.runtime.exec(source, { metadata: { conversation: "c1" } });
if (!(await workspace.runtime.detachExec(exec.id))) {
  // It had already exited: read its result as usual.
}
```

`detachExec()` returns `false`, and changes nothing, if the exec has already exited. It checks and marks the exec in one step, so every exec ends up either attached, with its result going to whoever reads it, or detached, with its exit going to `onDetachedExit`, never both and never neither. The [`exec` tool](./09_tool_interface.md#detaching) detaches this way when it's built with `detach`. `detachExec()` throws for an exec on a backend that can't detach, and `runtime.backends()` lists which backends can, as `detachable`.

Pass `keepUntilAttached: true` when you will come back for the run's result, such as a host that repeats the same tool call. The backend keeps the exec and all its output after it exits until `attachExec()` takes it back. Reading it then gives the same result as reading it live. Retention leaves a kept exec alone up to `maxRetainedExecutions` kept execs. Past that limit, the backend drops the oldest one. `killExec()` and `disposeExec()` drop it too. `onDetachedExit` still receives the exit so you know to come back.

`attachExec()` undoes a `detachExec()` call when you return to read a detached run, for example when retrying a tool call after an approval arrives. Like `detachExec()`, it checks and clears the detached mark in one atomic step. Call it before `getExec()`:

- Returns `true` if the run is still active or was never detached. Its exit now goes to your reader instead of `onDetachedExit`.
- Returns `true` if the run already exited and was detached with `keepUntilAttached`. You can read its result, and the backend does not call `onDetachedExit` if it has not called it yet. Retention starts counting from that point.
- Returns `false` without changing anything if the run already exited while detached and was not kept. Its exit goes to `onDetachedExit`, so do not handle its result twice.

```ts
if (await workspace.runtime.attachExec(id)) {
  const result = await (await workspace.runtime.getExec(id)).result();
} else {
  // It ended while detached: onDetachedExit has it.
}
```

`status` is `"completed"`, `"failed"` or `"cancelled"`, and `stdout` and `stderr` hold the last 16 KiB of each. The backend saves this in the same transaction that ends the exec, and deletes it once `onDetachedExit` returns. If `onDetachedExit` throws, or the object restarts before it returns, it's called again the next time the backend connects or `runtime.recover()` runs. So `onDetachedExit` may hear about an exec more than once, and should treat its `id` as the key. A quick `onDetachedExit` that saves the exit to the app's own storage, and acts on it from there, keeps the window for a repeat small. Until `onDetachedExit` takes an exit, its exec's id stays taken, even once the exec is disposed or pruned, so a new exec can't reuse it and replace the exit. Execs that were never detached save nothing.

Nothing wakes a Durable Object after a deploy, so an app with detached execs should call `recover()` from an alarm while it has some it hasn't heard back from.

See [16. Execution runtime architecture](./16_code_execution.md) and [17. Isolate JavaScript](./17_isolate_javascript.md).
