# codemode example

A Cloudflare Worker + Durable Object that runs a Workspace whose
runtime evaluates **ECMAScript modules** in a **Dynamic Worker**
loaded through `env.LOADER`. It mirrors
[`examples/worker-shell`](../worker-shell) beat for beat — same DO
class, same routes, same R2 mount — but `exec` runs a JavaScript
module instead of a just-bash command.

## Architecture

```
client ─► Worker /c/<name>/{file,exec}
             │  (DO RPC calls)
             ▼
       DO (ContainerExample) ──► Workspace ──► CodemodeBackend
                                                    │
                                                    │  env.LOADER.load(...)
                                                    ▼
                                              Dynamic Worker
                                              (module runner)
                                                    │
                                                    │  evaluate(input, bridge)
                                                    ▼
                                          host capability bridge
                                          (fs, git, artifacts)
```

1. The DO constructs a `CodemodeBackend` from
   `@cloudflare/computer/backends/codemode`, passing only
   the Loader binding. Unlike the shell backend there is no
   `WorkspaceServiceProxy` loopback: the backend is self-contained
   and reaches the host through the `WorkspaceRuntimeBridge` it
   builds internally.
2. Each `exec(source, { backend: "codemode", input })`
   builds a module graph from the source, mints a fresh Dynamic
   Worker through `env.LOADER.load(...)`, and calls the runner's
   `evaluate(input, bridge)`. The module's default export receives
   the structured `input` and its return value becomes the
   result's `value`.
3. Filesystem, Git, and artifacts operations from inside the module
   round-trip through the bridge to the host DO's own store, so
   storage handles stay valid and one workspace per DO is the
   natural boundary.
4. `BackendHandle.sync` is `"none"`. There's a single authoritative
   store (the DO's SQLite); push and pull short-circuit.
   `pushed` / `pulled` are always zero.

The DO is a thin host; the Dynamic Worker lifecycle is the loader's
problem. A run keeps advancing while its event stream is consumed, so
the request that drains the handle holds the object resident until the
run finishes.

## Paths

`PUT /c/<name>/file/workspace/hello.txt` writes
`/workspace/hello.txt`, and
`GET /c/<name>/file/workspace/r2/x` reads `/workspace/r2/x` —
the URL and the on-disk path always match. Any URL outside
`/workspace` returns 400.

`exec` runs with `cwd` defaulting to `/workspace`. The source is
an ECMAScript module; its default export may be a function that
receives the request's `input` value and returns a
JSON-compatible result. The Dynamic Worker has
`globalOutbound: null`, so the module can't reach the public
internet on its own.

## R2 mount

Identical to the worker-shell example. Seed once with:

```sh
npm run seed:r2:local --workspace @example/computer-codemode

# or after deploy
npm run seed:r2 --workspace @example/computer-codemode
```

## Bundled skill

`src/skills/exec/SKILL.md` explains how `exec` works on this backend,
for an agent working in the workspace. It ships inside the Worker
upload through the `find_additional_modules` rule in `wrangler.jsonc`,
and `WorkerBundle("skills")` copies it to `/workspace/.agents/skills`
as a read-only mount. When a deploy changes the file, each workspace
picks up the new copy on its next start.

```sh
curl http://localhost:8787/c/demo/file/workspace/.agents/skills/exec/SKILL.md
```

## HTTP surface

```
PUT  /c/<name>/file/workspace/<path>   raw body → writeFile at /workspace/<path>
GET  /c/<name>/file/workspace/<path>   octet-stream of /workspace/<path>
                                       (any path outside /workspace returns 400)
POST /c/<name>/exec                    { source, input?, cwd?, env?, stdin? }
                                       cwd defaults to /workspace
                                       → JSON { status, exitCode, stdout, stderr, value }
GET  /c/<name>/pending                 JSON list of calls waiting for an answer
POST /c/<name>/respond                 { id, callId, answer } answers one
POST /c/<name>/tool                    { callId, source } runs source as the exec tool
                                       → the tool's last reply
```

## Run it locally

No Docker, no extra build step. The module runner ships inside
`@cloudflare/computer/backends/codemode`;
`CodemodeBackend` mints the Dynamic Worker through the
Loader binding internally so the DO constructor stays a one-line
backend invocation.

```sh
npm run dev --workspace @example/computer-codemode
```

Smoke test:

```sh
curl http://127.0.0.1:8787/

echo 'hello' | curl -X PUT --data-binary @- \
  http://127.0.0.1:8787/c/demo/file/workspace/hello.txt

curl http://127.0.0.1:8787/c/demo/file/workspace/hello.txt

curl -X POST http://127.0.0.1:8787/c/demo/exec \
  -H 'content-type: application/json' \
  -d '{"source":"import { readFile } from \"node:fs/promises\";\nexport default async () => (await readFile(\"/workspace/hello.txt\", \"utf8\")).trim();"}'

curl -X POST http://127.0.0.1:8787/c/demo/exec \
  -H 'content-type: application/json' \
  -d '{"source":"export default (input) => input.n * 2;","input":{"n":21}}'

curl -X POST http://127.0.0.1:8787/c/demo/exec \
  -H 'content-type: application/json' \
  -d '{"source":"export default async () => { let s = \"\"; for await (const c of process.stdin) s += new TextDecoder().decode(c); return process.env.WHO + \":\" + s; };","env":{"WHO":"demo"},"stdin":"piped"}'
```

`env` populates `process.env` (only the values you pass; the host
environment is never exposed), and `stdin` is readable through
`process.stdin`. `console.log` / `console.error` and
`process.stdout` / `process.stderr` writes come back as the result's
`stdout` and `stderr`.

## Waiting for an answer

The backend provides a `codemode:approval` module. Its `ask(question)` function waits in `ctx.interrupt()` until someone answers. Start a run that asks a question in one terminal. The request stays open until the run ends:

```sh
curl -X POST http://127.0.0.1:8787/c/demo/exec \
  -H 'content-type: application/json' \
  -d '{"source":"import { ask } from \"codemode:approval\";\nexport default async () => `answered: ${await ask(\"ship it?\")}`;"}'
```

The backend releases the run's isolate while it waits, and its `onPaused` hook logs the pause in the `wrangler dev` output. In another terminal, list the waiting call and answer it:

```sh
curl http://127.0.0.1:8787/c/demo/pending

curl -X POST http://127.0.0.1:8787/c/demo/respond \
  -H 'content-type: application/json' \
  -d '{"id":"<id>","callId":"<callId>","answer":"yes"}'
```

The run starts again from the top. This time `ask()` returns `"yes"`, and the first request returns `"value": "answered: yes"`. The backend's `onResumed` hook logs the resume in the `wrangler dev` output. See [Waiting for an answer](../../docs/17_isolate_javascript.md#waiting-for-an-answer).

## Making the same tool call again

An agent's host cannot always keep a request open while a person decides. `/c/<name>/tool` runs source through the `exec` tool with `detach: { reattach: "same-call" }`. That models a host that keeps the agent's tool call open and repeats it later. A run that waits returns right away:

```sh
curl -X POST http://127.0.0.1:8787/c/demo/tool \
  -H 'content-type: application/json' \
  -d '{"callId":"call-1","source":"import { ask } from \"codemode:approval\";\nexport default async () => {\n  const answer = await ask(\"ship it?\");\n  await new Promise((resolve) => setTimeout(resolve, 5000));\n  return `answered: ${answer}`;\n};"}'
```

The reply includes `"status": "waiting"`, the pending call in `waiting`, and a `note` telling the host to repeat the call. Answer the call through `/c/demo/respond` as above, using `call-1` as the `id`. Then repeat the same call within five seconds while the run is still going. The tool finds the run by its `callId`, reattaches with `attachExec()`, and replies with its `result`. If the run ends while no call is watching it, the backend keeps it for that call. `onDetachedExit` logs that the run ended, and repeating the call still returns its `result`.

Each call ID stays bound to the source it first ran. Sending the same ID with different source returns 409. Repeating a call after the backend stops keeping its run returns an `error` instead of running the code again. The backend keeps the last 100 runs for up to an hour, and apart from them the last 100 runs kept for a call. The example remembers the last 1,000 call IDs; a call older than that whose run is still kept still gets its result. If a result is too long to show, the tool saves it to a file and names that file in the reply's `path`. See [Detaching](../../docs/09_tool_interface.md#detaching).

## Layout

```
examples/codemode/
  wrangler.jsonc    Worker + DO + worker_loaders binding
  src/index.ts      Worker handler + DO (ContainerExample)
  src/skills/       Files mounted read-only at /workspace/.agents/skills
```

Nothing else. The Dynamic Worker module runner ships from
`@cloudflare/computer/backends/codemode`.

## Known limitations

- **Exec is run-and-collect.** The handler awaits
  `handle.result()` and emits one JSON response.
- **One execution at a time by default.** The backend admits a
  single execution per workspace unless configured otherwise, and
  bounds completed-execution retention by time and count.
