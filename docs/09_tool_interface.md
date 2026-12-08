# 09. Tool interface (agents)

Computer ships a ready-made tool set for agents that use a `Workspace`, once for each of three agent libraries:

| Library | Entry point | Factory |
| --- | --- | --- |
| [AI SDK](https://github.com/vercel/ai) (`ai`) | `@cloudflare/computer/tools/ai-sdk` | `createAITools` |
| [pi](https://github.com/earendil-works/pi) (`@earendil-works/pi-ai`) | `@cloudflare/computer/tools/pi-ai` | `createPiTools` |
| [TanStack AI](https://tanstack.com/ai) (`@tanstack/ai`) | `@cloudflare/computer/tools/tanstack-ai` | `createTanStackTools` |

All three take the same options and build the same tools, with the same names, descriptions, schemas, and limits. Only the shape they return differs. Each entry point imports only `zod` and its own library's types, so a pi agent never loads `ai` and an AI SDK agent never loads pi. The individual AI SDK `create*Tool` functions and `WorkspaceFileStore` come from `@cloudflare/computer/tools`. `defineExec`, the `exec` tool with no agent library attached, comes from `@cloudflare/computer/tools/core`, which imports only `zod`.

The tools wrap three Workspace surfaces:

- `workspace.fs` for file reads, writes, edits, searches, listings, and deletion;
- `workspace.runtime.exec` for running commands and code on the Workspace's backends;
- `workspace.assets` for publishing generated files when an assets publisher is configured.

## What ships

| Export | Purpose |
| --- | --- |
| `createAITools` | Create the default AI SDK `ToolSet` for a Workspace. |
| `createPiTools` | Create pi tool declarations and the function that runs a pi tool call. |
| `createTanStackTools` | Create the TanStack AI tool list for a Workspace. |
| `createReadTool` | Stream text by line and pass images or PDFs to capable models. |
| `createWriteTool` | Write a whole file with a UTF-8 byte cap. |
| `createEditTool` | Apply atomic targeted replacements and return a unified diff. |
| `createListTool` | Page through one directory with file metadata. |
| `createFindTool` | Find paths with `*`, `**`, `?`, and `{a,b}` globs. |
| `createGrepTool` | Search text with regular expressions or fixed strings. |
| `createDeleteTool` | Delete a file or directory. |
| `createExecTool` | Run a command through a configured Workspace backend. |
| `createPublishTool` | Publish a workspace file through `workspace.assets`. |
| `WorkspaceFileStore` | Adapt `workspace.fs` to the store used by file tools. |
| `defineExec` | Build the `exec` tool's description, input schema, argument repair, and executor, for a library with no adapter here. |

Every tool set names its tools `read`, `ls`, `find`, `grep`, `write`, `edit`, and `delete`. `exec` appears when the Workspace has a backend, unless you pass `exec: { backends: {} }`. `publish` appears when assets are configured. In read-only mode the set is `read`, `ls`, `find`, and `grep`.

## Wiring up

```ts
import { Workspace } from "@cloudflare/computer";
import { createAITools } from "@cloudflare/computer/tools/ai-sdk";

export class Agent {
  workspace: Workspace;

  constructor(ctx: DurableObjectState) {
    this.workspace = new Workspace({ storage: ctx.storage });
  }

  getTools() {
    return createAITools({
      workspace: this.workspace,
      read: {
        maxBytes: 32 * 1024,
        maxLines: 800,
        includeLineNumbers: true,
        lineTruncation: { chars: 2000 },
      },
    });
  }
}
```

Pass the returned AI SDK `ToolSet` to `generateText`, `streamText`, or an agent framework hook such as `getTools()`.

`exec: { backends }` lists the backends the model can use, keyed by backend id. Leave it out to use every backend.

```ts
createAITools({ workspace });                                              // every backend
createAITools({ workspace, exec: { backends: { codemode: {} } } });        // just this one
createAITools({
  workspace,
  exec: { backends: { codemode: { description: "Use for data work." } } }, // with your own text
});
```

Each backend describes itself, and a `description` you pass comes first. `exec: { backends: {} }` means no exec tool. With one backend, `exec` has no `backend` argument and always runs there. With several, the model must name a backend on every call; there is no default.

`createPiTools` and `createTanStackTools` take `exec` the same way.

The Workspace can also be a client from `getWorkspace()`, in the Durable Object that owns it or in another Worker:

```ts
import { getWorkspace } from "@cloudflare/computer";

async function runTurn(env: Env, id: DurableObjectId, prompt: string) {
  using workspace = await getWorkspace(env.Agent.get(id));
  return generateText({ model, prompt, tools: createAITools({ workspace }) });
}
```

Tools built from an awaited client match tools built from the Workspace itself. The client answers `runtime.backends()` from a copy taken when it loads, so `exec` offers the same backends with the same descriptions, and `publish` appears only when the Workspace has an assets publisher. A client you have not awaited reports no backends or assets, so tools built from it have no `exec` or `publish`. Dispose the client after the tools are done with it.

## pi

pi keeps tool declarations apart from the code that runs them. `Context.tools` carries declarations with JSON Schema `parameters`, and the caller's own loop runs each call. `createPiTools` returns both, so they cannot drift apart.

```ts
import { createPiTools } from "@cloudflare/computer/tools/pi-ai";

const { tools, execute } = createPiTools({ workspace });

const message = await models.complete(model, { systemPrompt, messages, tools });
messages.push(message);

for (const block of message.content) {
  if (block.type !== "toolCall") continue;
  const { content, isError, details } = await execute(block);
  messages.push({
    role: "toolResult",
    toolCallId: block.id,
    toolName: block.name,
    content,
    details,
    isError,
    timestamp: Date.now(),
  });
}
```

`execute` checks the call's arguments against the tool's schema and returns pi `toolResult` content. A bad call or a failed tool comes back as `isError: true`, so the model can retry and the loop does not throw. `details` carries the tool's own output, such as `exec`'s exit code and streams, for the caller and its interface; it is absent when the call failed validation or threw, and for a `read` that returns an image, whose bytes are already in `content`. pi describes tool parameters with TypeBox, which also accepts plain JSON Schema, so the Zod schemas are converted to JSON Schema and pi needs nothing else. A field with a default stays optional for the model.

`read`, `write`, and `edit` carry byte offsets and long verbatim strings, so they ask for pi's `constrainedSampling`. A provider that supports it enforces the schema while sampling, and a malformed `edit` never reaches the tool. The declarations stay open. pi closes a schema itself when the provider supports strict mode, making every field required and the optional ones nullable. `execute` drops a null on an optional field that does not accept one. It also parses an `exec` `input` object sent as a string of JSON before validating it.

The default is `"prefer"`, which falls back to ordinary tool calling on a provider that cannot enforce a schema. `"require"` fails the request instead, for a pinned model known to support it. `false` turns it off and keeps the schemas open:

```ts
createPiTools({ workspace, constrainedSampling: "require" });
```

pi tool results carry text and images. An image from `read` comes back as an `image` block; a PDF comes back as text saying it cannot be attached. `exec` returns its final snapshot.

`forAISDKTools()` does the same for an AI SDK tool set, such as an agent's own. See [`codemode:tools`](17_isolate_javascript.md#codemodetools).

`forPiTools()` serves pi tools to isolate JavaScript as `codemode:tools`, through `createToolBindings()`. It takes the result of `createPiTools()` or executable pi tools of your own. See [`codemode:tools`](17_isolate_javascript.md#codemodetools).

## TanStack AI

A TanStack tool's `inputSchema` is a Standard Schema, which Zod implements, so the schemas pass through unchanged. The tools come back as a list, the shape `chat({ tools })`, `mergeAgentTools`, and `createToolRegistry` take. `format: "object"` keys them by name instead, for reaching one tool directly.

```ts
import { chat, toServerSentEventsResponse } from "@tanstack/ai";
import { createTanStackTools } from "@cloudflare/computer/tools/tanstack-ai";

const abortController = new AbortController();
const tools = createTanStackTools({ workspace, approve: "mutating" });

return toServerSentEventsResponse(chat({ adapter, messages, tools, abortController }));
```

| Option | Default | Notes |
| --- | --- | --- |
| `format` | `"array"` | `"object"` keys the tools by name. |
| `approve` | none | Tool names that pause for TanStack's `needsApproval`, or `"mutating"` for every tool that changes the Workspace. |
| `lazy` | none | Tool names, or `"all"`, to withhold from the prompt until TanStack's lazy discovery asks for them. |
| `streamEventName` | none | Forward each running `exec` snapshot through `emitCustomEvent` under this name. |

`write`, `edit`, `delete`, and `publish` have one fixed result shape, so they also carry an `outputSchema`. It covers failures too, because TanStack validates every return against it, and a success-only schema would replace the real error with a validation complaint. Paged tools such as `ls` have none.

An image or PDF from `read` comes back as a text part plus an `image` or `document` content part, the array shape `chat()` passes to the adapter as multimodal content instead of stringifying it.

Aborting the chat run through its `abortController` kills a running `exec`. A TanStack tool settles on one value, so `exec` returns its final snapshot.

## Options

```ts
createAITools({
  workspace,
  readonly?,
  assets?,
  read?,
  write?,
  edit?,
  exec?: { backends?, output?, metadata?, id?, detach? },
  root?,
});
```

| Option | Default | Notes |
| --- | --- | --- |
| `workspace` | required | A `Workspace` or structural equivalent. |
| `readonly` | `false` | Omit `write`, `edit`, `delete`, `exec`, and `publish`. Search remains available. |
| `root` | none | Confine the file tools and `publish` to one directory. See [Root](#root). |
| `assets` | `true` | Set to `false` to omit `publish`. |
| `read` | default caps | Options passed to `createReadTool`. |
| `write` | default caps | Options passed to `createWriteTool`. |
| `edit` | default caps | Options passed to `createEditTool`. |
| `exec.backends` | every backend | An `ExecBackends` map from backend id to `ExecBackendOptions` (`{ description? }`). `{}` omits `exec`. |
| `exec.output` | 2000 lines, 64 KiB | `{ maxLines?, maxBytes? }`: how much of each `exec` stream the model sees. See [`exec`](#exec). |
| `exec.metadata` | none | The `metadata` each `exec` run starts with, or `({ toolCallId }) => metadata` to pick it per call. See [Run metadata](#run-metadata). |
| `exec.id` | none | `({ toolCallId }) => id`: each `exec` run's id, so a call made again attaches to its run. See [Run ids](#run-ids). |
| `shell` | omitted | Deprecated, and ignored when `exec` is given. `{ backends }` becomes `exec: { backends }` and its output limits become `exec.output`; `defaultBackend` is ignored. |

`exec` is an `ExecToolSetOptions`, exported from `@cloudflare/computer/tools` with `ExecBackends` and `ExecBackendOptions`. `exec: {}` throws, as does any key other than `backends`, `output`, `metadata`, `id`, and `detach`: pass `exec: { backends: {} }` for no exec tool, or leave `exec` out for every backend.

`createPiTools` and `createTanStackTools` take the same options, plus their own listed above.

### Root

`root` confines `read`, `write`, `edit`, `delete`, `ls`, `find`, `grep`, and `publish` to one directory:

```ts
createAITools({ workspace, root: "/workspace" });
```

A relative path resolves against the root, and `.` and `..` are resolved before the check. A path that leaves the root is refused, and so is a path with a symbolic link at or below the root when the filesystem has `lstat`, as `workspace.fs` does. A refusal comes back as the tool's ordinary error result and touches nothing. `exec` is not affected: a backend confines itself, through its own `root`.

## `read`

```ts
createReadTool({
  store,
  maxLines?,
  maxBytes?,
  includeLineNumbers?,
  lineTruncation?,
  maxModelBytes?,
  mediaSniffBytes?,
});
```

| Option | Default | Notes |
| --- | --- | --- |
| `maxLines` | 2000 | Hard line cap per call. |
| `maxBytes` | 256 KiB | Hard UTF-8 output cap per call. |
| `includeLineNumbers` | `false` | Prefix text lines with `${lineNumber}\t`. |
| `lineTruncation` | omitted | Shorten each line by `{ bytes }` or `{ chars }` before applying `maxBytes`. |
| `maxModelBytes` | 3.5 MiB | Largest image or PDF encoded into model output. |
| `mediaSniffBytes` | 512 | Prefix read when the extension does not identify the file. |

Schema:

```ts
{
  path: string;
  offset?: number;     // 1-indexed start line
  byteOffset?: number; // byte continuation from the previous result
  limit?: number;
}
```

A truncated text result has `totalLines: null`, `nextOffset`, and `nextByteOffset`. Pass both continuations to the next call. A positive `byteOffset` is valid only with `offset`; `byteOffset: 0` starts from the beginning. `nextOffset` preserves line numbering, while `nextByteOffset` opens the next database-backed stream at that byte instead of transferring bytes already read. The workspace adapter uses one ranged stream per tool call, including across Workers RPC; it does not issue one eager range RPC per chunk. The AI SDK model output keeps the complete result as JSON when a read is truncated, empty, or explicitly positioned. Other complete text reads remain plain text.

Known image and PDF extensions are classified without a prefix read. Unknown extensions use a bounded magic-byte and UTF-8 sniff. SVG source is returned as text rather than inline media. During execution, the tool reads at most `maxModelBytes + 1` bytes and captures eligible image or PDF data in the result. The `toModelOutput` hook performs no filesystem I/O and emits an AI SDK `file` part from those captured bytes, so regenerated prompt history cannot observe later file changes. Other binary files return an unsupported binary result.

## `ls`

```ts
{
  path: string;
  limit?: number;  // default 200, maximum 1000
  offset?: number;
}
```

`ls` defaults to at most 200 entries and returns this shape:

```ts
{
  path: string;
  count: number;
  entries: Array<{
    name: string;
    size: number;
    mtime: number;
    isFile: boolean;
    isDirectory: boolean;
    isSymbolicLink: boolean;
  }>;
  nextOffset?: number;
}
```

Entries are in name order. A non-final page includes `nextOffset`; pass it as the next call's `offset`.

## `find`

```ts
{
  path?: string;      // default /workspace
  pattern: string;
  exclude?: string | string[];
  limit?: number;     // default 200, maximum 1000
  offset?: number;
}
```

The pattern is relative to `path`. `*` stays within one path segment, `**` crosses directories, `?` matches one non-separator character, and `{a,b}` matches either alternative. Results contain `path` and `type`; a non-final page includes `nextOffset`. Pagination reaches `workspace.fs.find`, which walks directory children in fixed-size pages and stops after collecting the requested page instead of materializing every match.

`exclude` takes one glob or a list, of the same shape, matched against the same relative path, and beats the inclusion pattern. An excluded directory is pruned rather than filtered, so `exclude: "node_modules/**"` keeps the walk out of a package tree instead of walking it and discarding the results: a glob ending in `/**` also excludes the directory it names.

## `grep`

```ts
{
  path?: string;          // default /workspace
  query: string;
  include?: string | string[];  // globs relative to path
  exclude?: string | string[];  // globs pruned from the walk
  regex?: boolean;        // default false
  ignoreCase?: boolean;   // default false
  context?: number;       // 0 through 10
  limit?: number;         // default 200, maximum 1000
  offset?: number;
}
```

The AI tool defaults to literal, case-sensitive matching. Set `regex: true` to interpret `query` as a regular expression and `ignoreCase: true` to ignore letter case. Matches include path, line number, text, and optional numbered context. Invalid regular expressions return a structured error. A non-final page includes `nextOffset`.

`exclude` works exactly as it does on `find`: globs of the same shape, matched against the same relative path, applied before `include` so an exclusion always wins. An excluded directory is pruned before its children are queried rather than being read and filtered, so `exclude: "node_modules/**"` keeps the search out of a package tree. Several `include` globs search files matching any of them. A single-file search has no traversal to prune, so `exclude` does not apply to it.

The tool passes `include`, `exclude`, `limit`, and `offset` through one `workspace.fs.grep` call. The storage search pages matching files and stops after the requested matches, so an included search does not build the full file or match list in the tool layer. Directory searches return matches in deterministic depth-first discovery order, then line order within each file. They are not globally sorted by full path.

The lower-level `workspace.fs.grep` uses the same literal, case-sensitive defaults. Its options also accept `limit`, `offset`, `include`, `exclude`, `context`, `regex`, and `ignoreCase`.

## `write`

```ts
createWriteTool({ store, maxBytes? }); // default 2 MiB
```

The schema is `{ path, content }`. Writing overwrites the file and preserves its existing mode. The tool rejects content over `maxBytes`.

## `edit`

```ts
createEditTool({ store, maxBytes?, maxDiffLines?, maxDiffBytes? }); // defaults 2 MiB, 2000, 128 KiB
```

The schema is:

```ts
{
  path: string;
  edits: Array<{ oldText: string; newText: string }>;
}
```

Every `oldText` must identify one unique, non-overlapping range in the original content. Exact matching is tried first. If that misses, the tool can locate the range after NFKC normalization, trailing-whitespace trimming, and common quote, dash, and space folding. Fuzzy normalization is lookup-only: the replacement is spliced into the original text, so content outside the matched range stays unchanged and the returned diff describes the bytes written. A fuzzy match whose normalized boundary cannot map unambiguously to the source is rejected; copy a larger exact range in that case.

The tool applies the batch atomically, preserves the byte order mark, line ending style, and file mode, and returns a unified patch plus `firstChangedLine`.

Diffing costs roughly the square of the number of changed lines, so the diff is bounded while the edit is not. When the replaced text, counted in lines on either side of each edit, exceeds `maxDiffLines`, the diff and patch are empty. Otherwise each is cut to `maxDiffBytes` on a character boundary. Either way the result sets `diffTruncated: true`.

`edit`, `write`, and `delete` share locks through the store's stable `lockIdentity`. Every `WorkspaceFileStore` over the same `workspace.fs` uses the same identity, including adapters created by separate `createAITools()` calls. A write cannot land between edit's read and write phases, while unrelated workspaces and paths remain independent. Recursive deletion also locks the whole subtree, so mutations to ancestors or descendants cannot interleave with it.

## `delete`

```ts
{
  path: string;
  recursive?: boolean;
}
```

The tool uses forced removal, so deleting a missing path succeeds. Set `recursive` to remove a non-empty directory. `readonly: true` omits this tool.

## `exec`

`exec` calls `workspace.runtime.exec` on the chosen backend and streams bounded output. `createExecTool({ workspace, backends?, maxBytes?, maxLines?, metadata? })` takes the same `backends` as the `exec` option, plus output limits and [metadata](#run-metadata).

Each backend's entry in the tool description joins two parts: your text, if any, and what the backend says about itself (`backend.description`, read through `workspace.runtime.backends()`). `CodemodeBackend` describes its source language and every module code can import, so the list stays in step with `modules`. `WorkerShellBackend` and `ContainerBackend` describe their command sets, network access, and startup cost. A backend that says nothing gets a one-line default, so add text for a custom backend.

The tool offers only the arguments that can work:

| Backends | Arguments |
| --- | --- |
| One shell backend | `command`, `cwd`, `env` |
| One callable backend | `command`, `cwd`, `env`, `input` (an object) |
| More than one | `command`, `cwd`, `backend` (required), `env`, plus `input` when any is callable |

A `backend` value the model sends anyway is dropped when only one backend is configured. The output still names the backend that ran.

`input` is an object of JSON values, described to the model as an input object. The declaration says only that it is an object, and the values are checked as JSON when a call is validated: declaring them would take a recursive schema, which serializes to a `$ref` that some providers reject. Offered any JSON value, some models send the object they mean as a string of JSON. A string that parses to an object is replaced by that object before validation, through the definition's `prepareArguments`; `createPiTools` applies it, and a caller of `defineExec` should too.

Long output follows pi's bash tool. Each of stdout and stderr shows its last `maxLines` lines (2000) or `maxBytes` (64 KiB), whichever is hit first. Set them with `exec: { output }` on a tool set, or on `createExecTool` directly. The tool passes the same limits to the runtime, which saves the full output to a Workspace file (see [Long output](./05_runtime_interface.md#long-output)), and the reply ends with a note naming it:

```text
line 2999
line 3000

[Showing lines 1001-3000 of 3000. Full output: /.computer/output/shell.exec-1.stdout.log]
```

The model can open that file with `read` or search it with `grep`. `streamMaxBytes` is ignored; memory per stream stays within a few times `maxBytes`.

### Run metadata

A run can carry `metadata`, a record of strings that host modules read and the model never sees (see [Host modules](./17_isolate_javascript.md#host-modules)). `metadata` on `createExecTool`, or `exec: { metadata }` on a tool set, is either the record itself or a function that picks it from the tool call's id, which each agent library passes. A throw fails the call without running anything.

```ts
// Inside an agent with one instance per conversation.
const tools = createAITools({
  workspace,
  exec: { metadata: ({ toolCallId }) => ({ conversation: this.name, toolCall: toolCallId }) },
});
```

A pi caller runs each call itself, so it can instead pass the metadata with the call: `execute(call, { metadata })`. Metadata passed with a call wins over `exec: { metadata }`. A caller of `defineExec` passes `metadata` or `toolCallId` on each `execute` the same way.

### Run ids

An agent loop can make a tool call again: a durable one replays a call whose result it hadn't saved when its object restarted. By default the exec tool then starts a second run. `id` on `createExecTool`, or `exec: { id }` on a tool set, picks each run's id from its tool call's id instead, and a call whose run already exists attaches to it: it reads the run from its start, whether it's still going or has ended, and returns its result as the first call would have. A call without a tool call id starts a run of its own. A call made while its run is still starting waits for it, so calls made at the same time share one run. Aborting any of them stops the run.

```ts
const tools = createPiTools({ workspace, exec: { id: ({ toolCallId }) => `exec:${toolCallId}` } });
```

The id must be unique to the tool call: a call attaches to any run with its id, and tool call ids are often unique only within one conversation, so add what tells the conversations apart. The tool attaches when the runtime refuses the id as taken (`EEXEC_EXISTS` or `EEXEC_BUSY`, see [Execution ids](./05_runtime_interface.md#execution-ids)), so `id` needs a runtime with `getExec()`, such as a `Workspace`'s, and a backend that keeps runs by id. `CodemodeBackend` keeps an ended run until it's disposed or pruned: after its `retentionMs` (an hour by default), or once it has more than `maxRetainedExecutions` (100). A call made again after that runs again. On a backend that doesn't keep runs, such as `WorkerShellBackend`, every call starts a run. With `detach`, a call that attaches takes a detached run back with `attachExec()`, as any run the tool reads, so its exit comes to the call; one that ended while detached replies with `status: "ended"`, as under [Detaching](#detaching). This is what a host otherwise does by making the runtime's `exec` return `getExec()` for the call's run.

### Detaching

By default, `exec` returns when its run ends. A run that waits for a person in [`ctx.interrupt()`](./17_isolate_javascript.md#waiting-for-an-answer), such as for an approval, can take hours, and the agent's turn waits with it: the agent can't tell anyone what it's doing until the answer comes. `detach` lets the tool return early and leave the run going on its own. It's experimental, and needs a backend that can [detach](./05_runtime_interface.md#detaching), such as a `CodemodeBackend` with `onDetachedExit`, which is where the run's exit goes.

```ts
const tools = createAITools({
  workspace,
  exec: {
    metadata: ({ toolCallId }) => ({ conversation: this.name, toolCall: toolCallId }),
    detach: true, // or { afterMs: 60_000 } to also detach a run still going after a minute
  },
});
```

With `detach`, the tool returns early in two cases: when a run pauses on `ctx.interrupt()` and finishes releasing after its other in-flight calls complete, or when `afterMs` passes while the run is still going. In both cases, the tool detaches the run through `runtime.detachExec()`, stops reading its event stream right away, and replies with `{ executionId, status, stdout, stderr, note }`. `status` is `"waiting"` or `"running"`. When `status` is `"waiting"`, the reply also includes `waiting` entries with each call's `callId` and payload. If `afterMs` passes while a run is still pausing, the tool detaches it right away with `status: "running"` instead of waiting for other in-flight calls. The run is still active, so keep serving its host calls as you would for any running run. The tool description and the reply's `note` tell the model the run carries on and its outcome arrives later. Aborting the model turn kills a run that hasn't detached, but leaves one that has alone. A run that ends before it detaches returns as usual, and its exit doesn't go to `onDetachedExit`. Runs on a backend that can't detach, such as shell and container backends, stay attached. A tool with no backend that can detach refuses `detach` when it's built.

The tool doesn't deliver the outcome itself. The backend's `onDetachedExit` hears it, and the app finds the conversation through the run's `metadata` and gives the agent a new message with it. `detach` needs a runtime with `pending()` and `detachExec()`, which a `Workspace`, `workspace.stub()` and a `getWorkspace()` client have.

A host can also reattach the tool to a detached run. When the call repeats, have the runtime's `exec` return `getExec()` for that run. `Workspace`, `workspace.stub()`, and `getWorkspace()` all support `attachExec()`. When `attachExec()` is available, the tool calls it before reading the run so the exit goes only to the tool, not also to `onDetachedExit`. If the run already ended while detached, the tool replies with `status: "ended"` because its outcome went to `onDetachedExit`. A `same-call` host never gets that reply, as described below.

If your host always reattaches on the same tool call and keeps the model's call open until the run finishes, pass `detach: { reattach: "same-call" }`. Detaching works the same way, including `afterMs`. Because the model never sees an early reply, the tool leaves detaching out of its description and writes the reply's `note` for the host instead. The tool detaches with `detachExec()`'s `keepUntilAttached` option so the backend keeps a run that ends while detached until the call returns. Repeating the call then gets the run's result as if the tool had read it live. To save full output to a file as on a live read, have your host's `getExec()` forward the `output` option that the tool passes to `exec()`. `onDetachedExit` still receives the exit so the host knows to repeat the call. [`examples/codemode`](../examples/codemode/README.md#making-the-same-tool-call-again) shows a host that does this.

Wire this tool carefully: it executes arbitrary shell commands inside the configured backend. Treat its output as untrusted text when including it in later model input. Pass `exec: { backends: {} }` or `readonly: true` when command execution is not part of the agent's job, and list backends explicitly when the Workspace has one the model should not use directly.

## `publish`

`publish` calls `workspace.assets.share`. It appears when assets are configured, `assets` is not `false`, and the tool set is not read-only. The default link expiry is one hour.

## `FileStore`

```ts
interface FileStat {
  size: number;
  mtime: number;
  mode?: number;
}

interface FileStore {
  readonly lockIdentity?: object;
  stat(path: string): Promise<FileStat | null>;
  readAll(path: string): Promise<Uint8Array | null>;
  readChunks(
    path: string,
    byteOffset?: number,
    byteLength?: number,
  ): AsyncIterable<Uint8Array>;
  write(path: string, bytes: Uint8Array, options?: { mode?: number }): Promise<void>;
}

interface MutableFileStore extends FileStore {
  remove(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
}
```

`readChunks` must stream without loading the full file at once. It yields no bytes at or beyond end of file; otherwise it yields exactly `min(byteLength ?? size - byteOffset, size - byteOffset)` bytes and throws when the path is missing. `readAll` is the explicit whole-file operation used only where the caller applies its own size bound or needs all content for an edit.

`lockIdentity` coordinates mutations across adapters that represent the same storage resource. Custom stores should share one identity when their instances can reach the same files.

`WorkspaceFileStore` adapts the corresponding `workspace.fs` methods. Its chunk iterator opens one ranged `readFile` stream, so seeking to a byte continuation neither transfers the preceding content nor issues one RPC invocation per chunk.

Code outside the tools can import `WorkspaceFileStore` from `@cloudflare/computer` without loading a tool library: `readAll` returns `null` for a missing file, and `write` creates parent directories. `WORKSPACE_ROOT` is the `/workspace` directory the backends and tools default to.

## Conventions for agents

- Tools take absolute paths. Pass `root` to resolve relative paths against a directory and refuse paths outside it, or resolve user input yourself before calling them. See [01. VFS](./01_vfs.md).
- The `read` tool returns line and byte continuation offsets. Pass both back on the next call instead of asking for the whole file again.
- Tell the model that each `edit` batch applies against the original file content. Treating each edit as an incremental change can produce overlapping edits, which the tool rejects.
- Describe every shell backend in plain language. The model reads these descriptions when deciding where to run a command.
- Treat `exec` output as untrusted text when including it in later model input.
- Use `readonly: true` for review, indexing, or support agents that should not modify the workspace.
