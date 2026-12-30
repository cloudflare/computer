import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type { ShellRPC, SyncRPC } from "@cloudflare/computer-rpc";
import type { WorkspaceBackend } from "../src/backend";
import { CodemodeBackend, type CodemodeBackendOptions } from "../src/backends/codemode/index";
import { createGitClient } from "../src/git/index";
import type {
  WorkspaceExecutionMetadata,
  WorkspaceRuntimePendingCall,
  WorkspaceRuntimeExecExit,
  WorkspaceRuntimePausedExec,
  WorkspaceRuntimeResumedExec,
  WorkspaceRuntimeValue,
  WorkspaceStub,
} from "../src/index";
import {
  callable,
  codemodeError,
  createCodemodeModule,
  fallback,
  field,
  iterable,
  promised,
  readable,
  unsafeToRepeat,
  type WorkspaceModuleScopeEnd,
  Workspace,
  writable,
} from "../src/index";
import { createArtifactsModule } from "../src/modules/artifacts";
import { type BrowserModuleSession, createBrowserModule } from "../src/modules/browser";
import { createContainerModule } from "../src/modules/container";
import { createGitModule } from "../src/modules/git";
import { defineExec, type ExecToolOutput } from "../src/tools/common/exec";

export interface Env {
  HOST: DurableObjectNamespace<HostDO>;
  LOADER: WorkerLoader;
}

// A command backend that stands in for the container. It echoes the
// command, working directory, one environment variable, and standard
// input, and exits with the length of the command.
function fakeContainerBackend(): WorkspaceBackend {
  const encoder = new TextEncoder();
  const shell: ShellRPC = {
    async exec(input) {
      const id = input.id ?? crypto.randomUUID();
      const stdin = input.stdin ? new TextDecoder().decode(input.stdin) : "";
      const stdout = `ran ${input.source} in ${input.cwd ?? "?"} with ${input.env?.WHO ?? "-"} and ${stdin || "-"}\n`;
      return {
        id,
        events: new ReadableStream({
          start(controller) {
            controller.enqueue({ id, seq: 1, name: "stdout", value: encoder.encode(stdout) });
            controller.enqueue({ id, seq: 2, name: "stderr", value: encoder.encode("warn\n") });
            controller.enqueue({ id, seq: 3, name: "exit", code: input.source.length % 256 });
            controller.close();
          },
        }),
      };
    },
    getExec: () => Promise.reject(new Error("not used")),
    killExec: () => Promise.resolve(),
    disposeExec: () => Promise.resolve(),
  };
  // SAFETY: The fake backend declares sync "none", so the Workspace never calls these methods.
  const sync = new Proxy(
    {},
    { get: () => () => Promise.reject(new Error("sync: none")) },
  ) as SyncRPC;
  return {
    id: "container-shell",
    type: "fake-container",
    async connect() {
      return { rpc: { sync, shell }, sync: "none", close: async () => {} };
    },
  };
}

// Durable execution tests restart the object with ctx.abort(). Module
// state outlives the object, so it counts host calls across the restart
// and holds the gate a run waits on until the object restarts.
const durableCalls = new Map<string, number>();
// Each call onWait was told about.
const waits: WorkspaceRuntimePendingCall[] = [];
// Each run onPaused was told about, with the session events and host calls the run had
// made by then, and whether each call into its Dynamic Worker had ended.
const pauses: Array<{
  exec: WorkspaceRuntimePausedExec;
  events: string[];
  calls: Record<string, number>;
  evaluations: boolean[];
}> = [];

// Each run onResumed was told about, with the session events the run had made by then.
const resumes: Array<{ exec: WorkspaceRuntimeResumedExec; events: string[] }> = [];
// Each exit onDetachedExit was handed, as often as it was handed it.
const exits: WorkspaceRuntimeExecExit[] = [];
// Execs whose next onDetachedExit call throws, as a hook that couldn't
// reach its app would.
const refuseExit = new Set<string>();
let gateOpen = false;
// The compatibility date the last restart deployed for runs, if it changed it.
let deployedDate: string | undefined;
// Named gates a run can wait on after the first, for a second restart.
const opened = new Set<string>();
// The execution each executionGate call was told it belongs to.
const executions: Array<{
  id: string;
  metadata: WorkspaceExecutionMetadata;
}> = [];

// What codemode:test-session instances did, and each approve call, in
// order, such as "start 1" or "close paused 1".
const sessionEvents: Array<{ id: string; event: string }> = [];

// How many codemode:test-session instances each execution started.
const sessionCounts = new Map<string, number>();

// Paused closes held until the test lets them go, by execution id.
const heldCloses = new Map<string, () => void>();

// Each call into a watched backend's Dynamic Workers, by the `RUN` in its run's env, and whether
// it has ended. One that never ends keeps the Durable Object in memory.
const evaluations: Array<{ run: string; ended: boolean }> = [];

// The Worker Loader, noting each `evaluate()` call in `evaluations`.
function watchedLoader(loader: WorkerLoader): CodemodeBackendOptions["loader"] {
  type Entrypoint = {
    evaluate(
      input: unknown,
      host: unknown,
      context: { env: Record<string, string> },
    ): Promise<void>;
  } & Partial<Disposable>;
  return {
    load(code) {
      const worker = loader.load(code) as ReturnType<WorkerLoader["load"]> & Partial<Disposable>;
      return {
        getEntrypoint(name, options) {
          const entrypoint = worker.getEntrypoint(name, options) as unknown as Entrypoint;
          return {
            evaluate(input: unknown, host: unknown, context: { env: Record<string, string> }) {
              const evaluation = { run: context.env.RUN ?? "", ended: false };
              evaluations.push(evaluation);
              const done = entrypoint.evaluate(input, host, context);
              const end = () => {
                evaluation.ended = true;
              };
              done.then(end, end);
              return done;
            },
            [Symbol.dispose]: () => entrypoint[Symbol.dispose]?.(),
          };
        },
        [Symbol.dispose]: () => worker[Symbol.dispose]?.(),
      };
    },
  };
}

function countCall(name: string): number {
  const count = (durableCalls.get(name) ?? 0) + 1;
  durableCalls.set(name, count);
  return count;
}

// Records each scope's session start and close. `use()` reads the
// scoped context, which starts it, and returns the session's number
// within its run. A run's metadata can ask it to hold a paused close
// until /session-release, and to log `closeLog` when the run ends.
const sessionModule = createCodemodeModule();
sessionModule.context(
  "session",
  async ({ id, metadata }) => {
    const instance = (sessionCounts.get(id) ?? 0) + 1;
    sessionCounts.set(id, instance);
    sessionEvents.push({ id, event: `start ${instance}` });
    // Slow enough that a run's concurrent first calls overlap.
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { id, metadata, instance };
  },
  {
    scoped: true,
    async dispose({ id, metadata, instance }, end) {
      sessionEvents.push({ id, event: `close ${end.reason} ${instance}` });
      if (end.reason === "paused" && metadata.holdClose !== undefined) {
        await new Promise<void>((resolve) => heldCloses.set(id, resolve));
        heldCloses.delete(id);
      }
      if (end.reason !== "paused" && metadata.closeLog !== undefined) {
        end.log(`${metadata.closeLog}\n`);
      }
      sessionEvents.push({ id, event: `closed ${instance}` });
    },
  },
);
const testSession = sessionModule.module({
  use: async (_args, ctx) =>
    (await (ctx as unknown as { session: Promise<{ instance: number }> }).session).instance,
});

// A stand-in for an agents Browser. Each browser scope's sessions,
// locks, calls and closes go in sessionEvents under "browser:<scope>".
const fakeBrowser = {
  functionDocs: () => ({ functions: "- `browser.cdp({ method })`", rules: [] }),
  session({ scope, lock }: { scope: string; lock?: boolean }): BrowserModuleSession {
    const id = `browser:${scope}`;
    let locked = false;
    if (lock === true) sessionEvents.push({ id, event: "open" });
    const fn = (name: string) => async (input: unknown) => {
      sessionEvents.push({ id, event: `${name} ${JSON.stringify(input ?? null)}` });
      return { name };
    };
    return {
      functions: { cdp: fn("cdp"), spec: fn("spec") },
      waitedForLockMs: 0,
      async lock() {
        locked = true;
        sessionEvents.push({ id, event: "lock" });
      },
      async close() {
        if (lock === true) sessionEvents.push({ id, event: "close" });
        return locked ? { notices: [`notice from ${scope}`] } : undefined;
      },
    };
  },
};
const testBrowser = createBrowserModule({
  browser: fakeBrowser,
  scope: ({ metadata }) => metadata.browserScope ?? "shared",
});

// Objects: a job that starts runs. Each call counts itself; a run notes
// when it's disposed, under the execution that made it.
const jobsModule = createCodemodeModule({
  description: "Test jobs: `createJob(name)` returns a job whose `start(ref)` returns a run.",
});
const TestRun = jobsModule.define("Run", ({ id, run }: { id: string; run: string }) => ({
  wait: async () => {
    countCall(`wait ${id}`);
    return { id, status: "done" };
  },
  [Symbol.asyncDispose]: async (end: WorkspaceModuleScopeEnd) => {
    sessionEvents.push({ id: run, event: `dispose ${id} ${end.reason}` });
  },
}));
const TestJob = jobsModule.define("Job", ({ id, run }: { id: string; run: string }) => ({
  start: async ([ref]) => {
    countCall(`start ${id}`);
    return TestRun({ id: `${id}/${String(ref)}`, run });
  },
  fail: async () => {
    throw Object.assign(new Error("no such ref"), { code: "ENOREF" });
  },
}));
const testJobs = jobsModule.module({
  createJob: async ([name], ctx) => {
    countCall(`create ${String(name)}`);
    return TestJob({ id: String(name), run: ctx.execution.id });
  },
  richer: async ([when]) => {
    countCall("richer");
    const at = when as unknown as Date;
    // SAFETY: A codemode module can return values the journal can keep; the type only names JSON.
    return {
      isDate: at instanceof Date,
      next: new Date(at.getTime() + 1),
      big: 2n ** 70n,
      bytes: new Uint8Array([1, 2]),
      buffer: new ArrayBuffer(4),
    } as never;
  },
  // Each holds a Map, Set or RegExp, which Workers RPC can carry and the journal doesn't.
  collection: async ([name]) =>
    ({
      map: new Map([["a", 1]]),
      set: [new Set([1])],
      regexp: { match: /a+b/gi },
      mapOfUrl: new Map([["a", new URL("https://example.test/x")]]),
      // Workers RPC sends an error's fields too.
      errorWithMapOfUrl: Object.assign(new Error("e"), {
        urls: new Map([["a", new URL("https://example.test/x")]]),
      }),
    })[String(name)] as never,
  failRich: async () => {
    countCall("failRich");
    throw Object.assign(new RangeError("too far"), {
      code: "EFAR",
      details: { limit: 3 },
      at: new Date(7),
    });
  },
  watch: async ([onEvent]) =>
    `watched ${await (onEvent as unknown as (event: string) => Promise<string>)("built")}`,
  logs: async () => {
    const encoder = new TextEncoder();
    // SAFETY: A run that doesn't replay can take a stream; the type only names JSON.
    return new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("line 1\n"));
        controller.enqueue(encoder.encode("line 2\n"));
        controller.close();
      },
    }) as never;
  },
});

// Error classes: two codemode modules export the same ToolError, and each throws it. A plain
// host module throws it too, and both throw an error that only names itself ToolError.
const TestToolError = codemodeError("ToolError", { props: ["code", "actionId"] });
const testAgent = createCodemodeModule().module({
  failTool: async () => {
    countCall("agent failTool");
    throw new TestToolError("owner is required", { code: "failed", actionId: "a1" });
  },
  failNamed: async () => {
    throw Object.assign(new Error("named"), { name: "ToolError", code: "failed" });
  },
  ToolError: TestToolError,
});
const testTools = createCodemodeModule().module({
  failTool: async () => {
    countCall("tools failTool");
    throw new TestToolError("denied", { code: "denied" });
  },
  ToolError: TestToolError,
});

// The root module, imported as "codemode", whose objects and error class work as any module's.
const rootModule = createCodemodeModule({ description: "The test root." });
const RootGreeter = rootModule.define("Greeter", ({ name }: { name: string }) => ({
  say: async () => `hello ${name}`,
}));
const testRoot = rootModule.module({
  greet: async ([name]) => RootGreeter({ name: String(name) }),
  ToolError: TestToolError,
});

// A process-like object for members that aren't methods: `pid` and `name` fields, an
// `exitCode` promise that settles after a moment, a `stdout` of three chunks, one larger than a
// call carries, and a `stdin` whose writes go in `streamInputs` by run. Each open and settle is
// counted, so a test can tell what a replay didn't do again.
const streamInputs = new Map<string, string[]>();
const streamsModule = createCodemodeModule();
const StreamProc = streamsModule.define("Proc", ({ id, run }: { id: string; run: string }) => ({
  pid: field(7),
  name: field(id),
  exitCode: promised(async () => {
    countCall(`settle ${id}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    return 42;
  }),
  stdout: readable(() => {
    countCall(`open stdout ${id}`);
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("line 1\n"));
        controller.enqueue(encoder.encode("x".repeat(2000)));
        controller.enqueue(encoder.encode("end\n"));
        controller.close();
      },
    });
  }),
  stdin: writable(() => {
    countCall(`open stdin ${id}`);
    const decoder = new TextDecoder();
    return new WritableStream<Uint8Array>({
      write(chunk) {
        const inputs = streamInputs.get(run) ?? [];
        inputs.push(decoder.decode(chunk));
        streamInputs.set(run, inputs);
      },
      close() {
        countCall(`close stdin ${id}`);
      },
    });
  }),
  [Symbol.asyncDispose]: async (end: WorkspaceModuleScopeEnd) => {
    sessionEvents.push({ id: run, event: `dispose ${id} ${end.reason}` });
  },
}));
// Objects that take a moment to let go, as closing a real resource would: a stream whose
// cancel waits, and an object whose disposal waits. Each start and end of either goes in
// sessionEvents under the run.
const lettingGo = async (run: string, what: string) => {
  sessionEvents.push({ id: run, event: `start ${what}` });
  await new Promise((resolve) => setTimeout(resolve, 200));
  sessionEvents.push({ id: run, event: `end ${what}` });
};
const SlowStream = streamsModule.define(
  "SlowStream",
  ({ id, run }: { id: string; run: string }) => ({
    stdout: readable(
      () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode("line\n"));
          },
          cancel: () => lettingGo(run, `cancel ${id}`),
        }),
    ),
  }),
);
const SlowDispose = streamsModule.define(
  "SlowDispose",
  ({ id, run }: { id: string; run: string }) => ({
    name: field(id),
    [Symbol.asyncDispose]: (end: WorkspaceModuleScopeEnd) =>
      lettingGo(run, `dispose ${id} ${end.reason}`),
  }),
);
// A scoped context, and a stream whose cancel waits for it to close, as a
// stream served by a scoped connection would. Each tap close, and each
// start and end of the stream's cancel, goes in sessionEvents under the run.
const tapsClosed = new Map<string, { closed: Promise<void>; close: () => void }>();
streamsModule.context(
  "tap",
  async ({ id }) => {
    let close!: () => void;
    const closed = new Promise<void>((resolve) => (close = resolve));
    tapsClosed.set(id, { closed, close });
    return { id };
  },
  {
    scoped: true,
    async dispose({ id }, end) {
      sessionEvents.push({ id, event: `close tap ${end.reason}` });
      tapsClosed.get(id)?.close();
    },
  },
);
const TappedStream = streamsModule.define(
  "TappedStream",
  ({ id, run }: { id: string; run: string }) => ({
    stdout: readable(
      () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode("line\n"));
          },
          async cancel() {
            sessionEvents.push({ id: run, event: `start cancel ${id}` });
            await tapsClosed.get(run)?.closed;
            sessionEvents.push({ id: run, event: `end cancel ${id}` });
          },
        }),
    ),
  }),
);
const testStreams = streamsModule.module({
  spawn: async ([name], ctx) => {
    countCall(`spawn ${String(name)}`);
    return StreamProc({ id: String(name), run: ctx.execution.id });
  },
  slowStream: async ([name], ctx) => SlowStream({ id: String(name), run: ctx.execution.id }),
  slowDispose: async ([name], ctx) => SlowDispose({ id: String(name), run: ctx.execution.id }),
  tappedStream: async ([name], ctx) => {
    await (ctx as unknown as { tap: Promise<unknown> }).tap;
    return TappedStream({ id: String(name), run: ctx.execution.id });
  },
  // Reads a stream argument to its end, as text.
  upload: async ([stream]) => {
    countCall("upload");
    return await new Response(stream as unknown as ReadableStream).text();
  },
  // Settles once the signal in its options aborts, with the reason it got.
  whenAborted: async ([options]) => {
    const { signal } = options as unknown as { signal: AbortSignal };
    if (!(signal instanceof AbortSignal)) return "not a signal";
    if (!signal.aborted) {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    }
    const reason = signal.reason as Error;
    return `${reason.name}: ${reason.message}`;
  },
  // How many characters the run's stdin writes carried. The test backend's calls carry 1 KiB.
  received: async (_args, ctx) => (streamInputs.get(ctx.execution.id) ?? []).join("").length,
});

// Exported objects: `main` and `other` are Servers, like an MCP host's, with a field, a method,
// a fallback that answers any tool name, and a Client of their own in `$`. Each call is counted.
const objectsModule = createCodemodeModule({
  description: "Test objects: `main` and `other` answer any tool.",
});
const TestClient = objectsModule.define("Client", ({ name }: { name: string }) => ({
  server: field(name),
  describe: async ([tool]) => {
    countCall(`describe ${name}`);
    return `${name} has ${String(tool)}`;
  },
}));
const TestServer = objectsModule.define("Server", ({ name }: { name: string }) => ({
  name: field(name),
  $: field(TestClient({ name })),
  ping: async () => {
    countCall(`ping ${name}`);
    return `pong ${name}`;
  },
  [fallback]: (tool: string) =>
    callable(
      async (args) => {
        countCall(`tool ${name}.${tool}`);
        return { tool, args: [...args] };
      },
      {
        raw: async (args) => {
          countCall(`raw ${name}.${tool}`);
          return { raw: tool, args: [...args] };
        },
        all: async (args) => {
          countCall(`all ${name}.${tool}`);
          return { all: tool, args: [...args] };
        },
        // Three pages, each read counted, and a close counted with the cursor it stopped at.
        pages: iterable<{ cursor: number }, { cursor: number; tool: string }>({
          start: () => ({ cursor: 0 }),
          next: async ({ cursor }) => {
            if (cursor >= 3) return { done: true };
            if (tool === "fails_at_1" && cursor === 1) throw new Error("page 1 is unavailable");
            countCall(`page ${name}.${tool} ${cursor}`);
            return { value: { cursor, tool }, state: { cursor: cursor + 1 } };
          },
          close: async ({ cursor }) => {
            countCall(`close ${name}.${tool} ${cursor}`);
          },
        }),
      },
    ),
}));
// A catalog whose `list` returns a page, or with `all` every item. Its `name` is a method,
// like any other.
const TestCatalog = objectsModule.define("Catalog", () => ({
  list: callable(async ([cursor]) => ({ page: cursor ?? "first" }), {
    all: async () => ["a", "b"],
    name: async () => "catalog",
  }),
}));
// An iterator whose state holds what only the host should see.
const TestPager = objectsModule.define("Pager", () => ({
  items: iterable<{ cursor: number; token: string }, number>({
    start: () => ({ cursor: 0, token: "host-only" }),
    next: async ({ cursor, token }) =>
      cursor >= 2 ? { done: true } : { value: cursor, state: { cursor: cursor + 1, token } },
  }),
}));
// A field whose data has an own "__proto__" key, which must stay a key.
const TestOdd = objectsModule.define("Odd", () => ({
  info: field(JSON.parse('{"__proto__": {"admin": true}, "ok": 1}') as unknown),
}));
const testObjects = objectsModule.module({
  main: TestServer({ name: "main" }),
  other: TestServer({ name: "other" }),
  plain: async () => "plain",
  catalog: TestCatalog({}),
  pager: TestPager({}),
  odd: TestOdd({}),
  makeOdd: async () => TestOdd({}),
  connect: async ([name]) => TestServer({ name: String(name) }),
});

// The interface codemode modules are meant to build, under scheme "agent": a root module with
// `help`, `search`, a `resources` object whose `list` is callable, and `ToolError`, and
// `agent:tools`, whose `github` answers any tool, with `.raw`, `.all` and `.pages`, and has its
// client as `$`. Every call counts itself, prefixed "agent".
const AgentToolError = codemodeError("ToolError", { props: ["code", "server", "tool"] });
const agentCore = createCodemodeModule({
  description: "The agent: `help()`, `search(words)`, `resources` and `ToolError`.",
});
const AgentResources = agentCore.define("Resources", () => ({
  list: callable(
    async () => {
      countCall("agent resources.list");
      return { items: ["r1"], next: "c1" };
    },
    {
      all: async () => {
        countCall("agent resources.list.all");
        return ["r1", "r2"];
      },
    },
  ),
}));
const agentRoot = agentCore.module({
  help: async () => {
    countCall("agent help");
    return "Call tools as server.tool(args).";
  },
  search: async ([words]) => {
    countCall("agent search");
    return [{ server: "github", tool: "list_issues", words: String(words) }];
  },
  resources: AgentResources({}),
  ToolError: AgentToolError,
});
const agentToolsModule = createCodemodeModule({ description: "Each MCP server's tools." });
const AgentClient = agentToolsModule.define("Client", ({ name }: { name: string }) => ({
  describe: async ([tool]) => {
    countCall(`agent describe ${name}`);
    return `${name}.${String(tool)}`;
  },
}));
const AgentServer = agentToolsModule.define("Server", ({ name }: { name: string }) => ({
  $: field(AgentClient({ name })),
  [fallback]: (tool: string) =>
    callable(
      async ([args]) => {
        countCall(`agent call ${name}.${tool}`);
        if (tool === "create_issue") {
          throw new AgentToolError(`${name}.${tool}: owner is required`, {
            code: "failed",
            server: name,
            tool,
          });
        }
        return { tool, args: args ?? null };
      },
      {
        raw: async () => {
          countCall(`agent raw ${name}.${tool}`);
          return { content: [{ type: "text", text: tool }] };
        },
        all: async () => {
          countCall(`agent all ${name}.${tool}`);
          return { items: [1, 2, 3, 4, 5, 6] };
        },
        pages: iterable<{ page: number }, { page: number; items: number[] }>({
          start: () => ({ page: 0 }),
          next: async ({ page }) => {
            if (page >= 3) return { done: true };
            countCall(`agent page ${name}.${tool} ${page}`);
            return {
              value: { page, items: [page * 2 + 1, page * 2 + 2] },
              state: { page: page + 1 },
            };
          },
          close: async ({ page }) => {
            countCall(`agent close ${name}.${tool} ${page}`);
          },
        }),
      },
    ),
}));
const agentTools = agentToolsModule.module({ github: AgentServer({ name: "github" }) });
const AGENT_BACKEND = "agent";

function agentBackend(env: Env) {
  return new CodemodeBackend({
    id: AGENT_BACKEND,
    loader: env.LOADER,
    scheme: "agent",
    maxStdioBytes: 4096,
    onWait: (call) => void waits.push(call),
    modules: {
      agent: agentRoot,
      "agent:tools": agentTools,
      "agent:host": {
        async approve(args, ctx) {
          const action = String(args[0]);
          countCall(`agent ask:${action}`);
          const answer = await ctx.interrupt({ kind: "approval", action });
          countCall(`agent answered:${action}`);
          return answer;
        },
      },
    },
  });
}

// The Worker Loader resolves imports differently under the legacy and
// the new module registry, so the same backend runs on both.
const NEW_REGISTRY_BACKEND = "codemode-new-registry";
const NETWORK_BACKEND = "codemode-network";
// A backend whose runs replay by default, as the exec tool's runs need
// to wait for an answer: the tool doesn't choose a run's policy.
const REPLAY_BACKEND = "codemode-replay";
// A backend whose runs may stream only 8 KiB.
const SMALL_STREAMS_BACKEND = "codemode-small-streams";
// A backend whose calls into its Dynamic Workers are noted in `evaluations`.
const WATCHED_BACKEND = "codemode-watched";

// Set while a test needs a run's isolate not to start: the Worker Loader
// refuses it ("load"), or its entrypoint fails before the runner gets to
// run anything ("evaluate").
let refuseLoads: "load" | "evaluate" | undefined;

function refusableLoader(
  loader: CodemodeBackendOptions["loader"],
): CodemodeBackendOptions["loader"] {
  return {
    load(code) {
      if (refuseLoads === "load") throw new Error("The loader refused the run.");
      if (refuseLoads === "evaluate") {
        const refused = {
          evaluate: () => Promise.reject(new Error("The isolate refused the run.")),
        };
        return { getEntrypoint: () => refused } as unknown as ReturnType<typeof loader.load>;
      }
      return loader.load(code);
    },
  };
}

function codemodeBackend(
  env: Env,
  overrides: Partial<
    Pick<
      CodemodeBackendOptions,
      | "id"
      | "compatibilityFlags"
      | "loader"
      | "egress"
      | "maxStdioBytes"
      | "onInterrupt"
      | "maxStreamBytes"
    >
  > = {},
) {
  return new CodemodeBackend({
    ...overrides,
    loader: refusableLoader(overrides.loader ?? env.LOADER),
    maxStdioBytes: overrides.maxStdioBytes ?? 64,
    maxCapabilityBytes: 1024,
    ...(deployedDate === undefined ? {} : { compatibilityDate: deployedDate }),
    onWait: (call) => void waits.push(call),
    onPaused: (exec) =>
      void pauses.push({
        exec,
        events: sessionEvents.filter((item) => item.id === exec.id).map((item) => item.event),
        calls: Object.fromEntries(durableCalls),
        evaluations: evaluations
          .filter((evaluation) => evaluation.run === exec.id)
          .map((evaluation) => evaluation.ended),
      }),
    onResumed: (exec) =>
      void resumes.push({
        exec,
        events: sessionEvents.filter((item) => item.id === exec.id).map((item) => item.event),
      }),
    onDetachedExit: (exec) => {
      if (refuseExit.delete(exec.id)) throw new Error("the app is away");
      exits.push(exec);
    },
    maxConcurrentCapabilityCalls: 2,
    modules: {
      "math-kit": "export const double = (value) => value * 2;",
      counter: "let count = 0; export const bump = () => ++count;",
      facade: `import { double } from "math-kit"; import { echo } from "codemode:test-host"; export const both = async (value) => ({ doubled: double(value), echoed: await echo(value) });`,
      "codemode:git": createGitModule(),
      "codemode:artifacts": createArtifactsModule(),
      "codemode:container": createContainerModule(),
      "codemode:test-session": testSession,
      "codemode:browser": testBrowser,
      "codemode:test-jobs": testJobs,
      "codemode:test-streams": testStreams,
      "codemode:test-objects": testObjects,
      "codemode:test-agent": testAgent,
      codemode: testRoot,
      "codemode:test-tools": testTools,
      "codemode:test-host": {
        async echo(args) {
          return { args: [...args] };
        },
        async sum(args) {
          return args.reduce<number>(
            (total, value) => total + (typeof value === "number" ? value : 0),
            0,
          );
        },
        async delete(args) {
          return { deleted: args[0] ?? null };
        },
        async tick(args) {
          return countCall(String(args[0] ?? "tick"));
        },
        // Never settles before the object restarts.
        async gate() {
          countCall("gate");
          if (!gateOpen) await new Promise(() => undefined);
          return "open";
        },
        // Never settles before a restart opens it by name.
        async hold(args) {
          const name = String(args[0]);
          countCall(name);
          if (!opened.has(name)) await new Promise(() => undefined);
          return "open";
        },
        // The execution the call belongs to.
        async execution(_args, ctx) {
          return { ...ctx.execution, metadata: { ...ctx.execution.metadata } };
        },
        // The gate, noting which execution each call belongs to.
        async executionGate(_args, ctx) {
          executions.push({ ...ctx.execution, metadata: { ...ctx.execution.metadata } });
          countCall("gate");
          if (!gateOpen) await new Promise(() => undefined);
          return { ...ctx.execution, metadata: { ...ctx.execution.metadata } };
        },
        // The gate, for a call that mustn't run twice.
        unsafeGate: unsafeToRepeat(async () => {
          countCall("gate");
          if (!gateOpen) await new Promise(() => undefined);
          return "open";
        }),
        async invalidResult() {
          // SAFETY: The test hands the bridge a non-JSON value on purpose to check that it rejects it.
          return new Date() as never;
        },
        async failTool() {
          throw new TestToolError("from a host module", { code: "host" });
        },
        async failNamed() {
          throw Object.assign(new Error("named"), { name: "ToolError", code: "failed" });
        },
        async largeError() {
          throw new Error("x".repeat(5000));
        },
        async slow() {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return null;
        },
        // Settles after args[0] milliseconds and counts the call as args[1].
        async wait(args) {
          await new Promise((resolve) => setTimeout(resolve, Number(args[0])));
          return countCall(String(args[1] ?? "wait"));
        },
        // Counts when it starts and again when it settles, and stops early
        // if its call is aborted.
        async slowTick(args, ctx) {
          countCall(`start:${String(args[1])}`);
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, Number(args[0]));
            ctx.signal.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(ctx.signal.reason);
            });
          });
          return countCall(String(args[1]));
        },
        // Waits for an answer, then returns it.
        async approve(args, ctx) {
          const action = String(args[0]);
          countCall(`ask:${action}`);
          sessionEvents.push({ id: ctx.execution.id, event: "approve" });
          const answer = await ctx.interrupt({ kind: "approval", action });
          countCall(`answered:${action}`);
          return answer;
        },
        // Like approve, but awaits first, as a real lookup would.
        async approveLater(args, ctx) {
          const action = String(args[0]);
          await new Promise((resolve) => setTimeout(resolve, 50));
          return ctx.interrupt({ kind: "approval", action });
        },
        async marker() {
          return {
            __workspace_codec__: { version: 1, type: "bytes", data: [1] },
            keep: true,
          };
        },
      },
    },
  });
}

export class HostDO extends DurableObject<Env> {
  readonly #workspace: Workspace;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#workspace = new Workspace({
      storage: ctx.storage,
      waitUntil: ctx.waitUntil.bind(ctx),
      git: createGitClient(),
      backends: [
        codemodeBackend(env),
        codemodeBackend(env, {
          id: NEW_REGISTRY_BACKEND,
          compatibilityFlags: ["nodejs_compat", "new_module_registry"],
          // Local workerd still marks the new registry experimental.
          loader: {
            load: (code: Parameters<Env["LOADER"]["load"]>[0]) =>
              env.LOADER.load({ ...code, allowExperimental: true }),
          },
        }),
        codemodeBackend(env, { id: REPLAY_BACKEND, onInterrupt: "replay" }),
        codemodeBackend(env, {
          id: NETWORK_BACKEND,
          egress: { mode: "http-gateway", gateway: ctx.exports.TestGateway },
          maxStdioBytes: 4096,
        }),
        codemodeBackend(env, { id: SMALL_STREAMS_BACKEND, maxStreamBytes: 8192 }),
        codemodeBackend(env, {
          id: WATCHED_BACKEND,
          loader: watchedLoader(env.LOADER),
          onInterrupt: "replay",
        }),
        agentBackend(env),
        fakeContainerBackend(),
      ],
    });
  }

  async writeFile(path: string, source: string) {
    await this.#workspace.fs.mkdir(path.slice(0, path.lastIndexOf("/")) || "/workspace", {
      recursive: true,
    });
    await this.#workspace.fs.writeFile(path, source);
  }

  async symlink(target: string, path: string) {
    await this.#workspace.fs.mkdir(path.slice(0, path.lastIndexOf("/")) || "/", {
      recursive: true,
    });
    await this.#workspace.fs.symlink(target, path);
  }

  getWorkspace(): WorkspaceStub {
    return this.#workspace.stub();
  }

  readFile(path: string) {
    return this.#workspace.fs.readFile(path, "utf8");
  }

  async runRuntime(input: {
    source: string;
    cwd?: string;
    value?: WorkspaceRuntimeValue;
    id?: string;
    env?: Record<string, string>;
    stdin?: string;
    backend?: string;
  }) {
    const handle = await this.#workspace.runtime.exec(input.source, {
      backend: input.backend ?? "codemode",
      cwd: input.cwd,
      input: input.value,
      id: input.id,
      env: input.env,
      stdin: input.stdin,
      encoding: "utf8",
    });
    return { id: handle.id, result: await handle.result() };
  }

  async startRuntime(input: { source: string; id: string }) {
    const handle = await this.#workspace.runtime.exec(input.source, {
      backend: "codemode",
      id: input.id,
    });
    void handle.result().catch(() => undefined);
    return handle.id;
  }

  async getRuntime(id: string, resume?: "tail", network?: boolean, backend?: string) {
    try {
      const handle = await this.#workspace.runtime.getExec(id, {
        backend: backend ?? (network === true ? NETWORK_BACKEND : "codemode"),
        encoding: "utf8",
        resume,
      });
      return { ok: true as const, result: await handle.result() };
    } catch (error) {
      return {
        ok: false as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async startDurable(input: {
    source: string;
    id: string;
    onInterrupt?: "fail" | "restart" | "replay";
    network?: boolean;
    metadata?: Record<string, string>;
    detach?: boolean;
  }) {
    gateOpen = false;
    opened.clear();
    durableCalls.clear();
    executions.length = 0;
    await this.#workspace.fs.mkdir("/workspace", { recursive: true });
    const handle = await this.#workspace.runtime.exec(input.source, {
      backend: input.network === true ? NETWORK_BACKEND : "codemode",
      id: input.id,
      onInterrupt: input.onInterrupt,
      metadata: input.metadata,
    });
    void handle.result().catch(() => undefined);
    if (input.detach === true) await this.#workspace.runtime.detachExec(handle.id);
    // Let the run reach the gate.
    for (let attempt = 0; attempt < 500 && !durableCalls.has("gate"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return handle.id;
  }

  async startWaiting(input: {
    source: string;
    id: string;
    onInterrupt?: "fail" | "restart" | "replay";
    timeoutMs?: number;
    metadata?: Record<string, string>;
    backend?: string;
    env?: Record<string, string>;
  }) {
    durableCalls.clear();
    waits.length = 0;
    const handle = await this.#workspace.runtime.exec(input.source, {
      backend: input.backend ?? "codemode",
      env: input.env,
      id: input.id,
      onInterrupt: input.onInterrupt ?? "replay",
      timeoutMs: input.timeoutMs,
      metadata: input.metadata,
    });
    void handle.result().catch(() => undefined);
    return handle.id;
  }

  pending() {
    return this.#workspace.runtime.pending();
  }

  waits() {
    return waits;
  }

  pauses(id: string) {
    return pauses.filter((pause) => pause.exec.id === id);
  }

  resumes(id: string) {
    return resumes.filter((resume) => resume.exec.id === id);
  }

  evaluations(run: string) {
    return evaluations.filter((evaluation) => evaluation.run === run);
  }

  // Runs source through the exec tool with `detach`, as an agent would,
  // and returns the tool's last reply.
  async execDetached(source: string, metadata: Record<string, string>) {
    const exec = defineExec({
      workspace: this.#workspace,
      backends: { [REPLAY_BACKEND]: {} },
      metadata,
      detach: true,
    });
    let reply: ExecToolOutput | undefined;
    for await (const snapshot of exec.execute({ command: source })) reply = snapshot;
    return reply;
  }

  // Runs source through the exec tool with `detach`, as run `id`, and
  // reads that run again when it's already there, as a host does that
  // calls the tool again for a run it left waiting. `sameCall` detaches
  // as a host that makes the same call again does.
  async execReattaching(source: string, id: string, sameCall = false) {
    const runtime = this.#workspace.runtime;
    const exec = defineExec({
      workspace: {
        runtime: {
          exec: async (command, options) => {
            try {
              return await runtime.getExec(id, {
                backend: REPLAY_BACKEND,
                encoding: "utf8",
                output: options.output,
              });
            } catch (error) {
              if ((error as { code?: string }).code !== "ENOENT") throw error;
              return runtime.exec(command, { ...options, backend: REPLAY_BACKEND, id });
            }
          },
          pending: () => runtime.pending(),
          detachExec: (execId, options) => runtime.detachExec(execId, options),
          attachExec: (execId, options) => runtime.attachExec(execId, options),
          backends: () => runtime.backends(),
        },
      },
      backends: { [REPLAY_BACKEND]: {} },
      detach: sameCall ? { reattach: "same-call" } : true,
    });
    let reply: ExecToolOutput | undefined;
    for await (const snapshot of exec.execute({ command: source })) reply = snapshot;
    return reply;
  }

  exits(id: string) {
    return exits.filter((exec) => exec.id === id);
  }

  refuseExit(id: string) {
    refuseExit.add(id);
  }

  async detachExec(id: string, backend?: string) {
    return this.#workspace.runtime.detachExec(id, { backend });
  }

  async respond(id: string, callId: string, value: WorkspaceRuntimeValue, backend?: string) {
    try {
      // Answer on the backend the call waits on, which pending() names.
      const target =
        backend ??
        (await this.#workspace.runtime.pending()).find(
          (call) => call.id === id && call.callId === callId,
        )?.backend;
      await this.#workspace.runtime.respond(id, callId, value, { backend: target });
      return { ok: true as const };
    } catch (error) {
      const { code, message } = error as { code?: string; message: string };
      return { ok: false as const, code, message };
    }
  }

  // Restart the object, as a deploy or crash would.
  refuseLoads(refuse: "load" | "evaluate" | undefined) {
    refuseLoads = refuse;
  }

  restart(open?: string, date?: string) {
    gateOpen = true;
    deployedDate = date;
    if (open !== undefined) opened.add(open);
    this.ctx.abort("test restart");
  }

  async recover() {
    await this.#workspace.runtime.recover();
  }

  durableCalls() {
    return Object.fromEntries(durableCalls);
  }

  executions() {
    return executions;
  }

  sessionEvents(id: string) {
    return sessionEvents.filter((event) => event.id === id).map((event) => event.event);
  }

  releaseClose(id: string) {
    const release = heldCloses.get(id);
    release?.();
    return release !== undefined;
  }

  killRuntime(id: string, backend?: string) {
    return this.#workspace.runtime.killExec(id, { backend: backend ?? "codemode" });
  }

  disposeRuntime(id: string) {
    return this.#workspace.runtime.disposeExec(id, { backend: "codemode" });
  }
}

class ModuleProbeBridge extends RpcTarget {
  read(path: string): string {
    return `host:${path}`;
  }
}

async function drainToString(readable: ReadableStream<Uint8Array>): Promise<string> {
  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
  }
  reader.releaseLock();
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

class StdioProbeBridge extends RpcTarget {
  #sinkResult = "";

  // Direction C (stdout path): worker passes a ReadableStream as an
  // argument; host drains it.
  async sink(readable: ReadableStream<Uint8Array>): Promise<void> {
    this.#sinkResult = await drainToString(readable);
  }

  sinkResult(): string {
    return this.#sinkResult;
  }
}

// The network a run with egress reaches. It counts each request, so a
// test can tell whether a replay sent it again.
export class TestGateway extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const count = countCall("fetch");
    // `/bytes/<n>` answers n bytes, 4 KiB at a time, without a content-length.
    const bytes = /^\/bytes\/(\d+)$/.exec(new URL(request.url).pathname);
    if (bytes !== null) {
      let left = Number(bytes[1]);
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (left === 0) return controller.close();
            const chunk = new Uint8Array(Math.min(4096, left)).fill(120);
            left -= chunk.byteLength;
            controller.enqueue(chunk);
          },
        }),
      );
    }
    return new Response(
      `${request.method} ${new URL(request.url).pathname} ${await request.text()} #${count}`,
      {
        headers: { "x-count": String(count) },
      },
    );
  }
}

export default class extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const url = new URL(request.url);
    // `object` picks a fresh Workspace; the default is shared by every test.
    const name = url.searchParams.get("object") ?? "script-runner";
    const stub = this.env.HOST.get(this.env.HOST.idFromName(name));

    try {
      if (url.pathname === "/module-probe") {
        const worker = this.env.LOADER.load({
          compatibilityDate: "2026-06-17",
          compatibilityFlags: ["nodejs_compat"],
          mainModule: "runner.js",
          modules: {
            "runner.js": `
              import { WorkerEntrypoint } from "cloudflare:workers";
              import { install } from "workspace:capabilities";
              export default class extends WorkerEntrypoint {
                async evaluate(bridge) {
                  install(bridge);
                  globalThis.__probeBridge = bridge;
                  const user = await import("./user.js");
                  return user.default();
                }
              }
            `,
            "workspace:capabilities": {
              js: `
                let bridge;
                export function install(value) { bridge = value; }
                export function call(name, ...args) {
                  if (!bridge) throw new Error("Workspace capabilities are not installed");
                  return bridge[name](...args);
                }
              `,
            },
            "node:fs/promises": {
              js: `
                export const tag = "trusted";
                export function readFile(path) { return globalThis.__probeBridge.read(path); }
              `,
            },
            "helper.js": `export const suffix = "relative";`,
            "user.js": `
              import { readFile } from "node:fs/promises";
              import { suffix } from "./helper.js";
              export default async function run() {
                const dynamic = await import("node:fs/promises");
                return [await readFile("/workspace/probe.txt"), suffix, dynamic.tag].join("|");
              }
            `,
          },
          globalOutbound: null,
        });
        const entrypoint = worker.getEntrypoint() as unknown as {
          evaluate(bridge: ModuleProbeBridge): Promise<string>;
          [Symbol.dispose]?: () => void;
        };
        try {
          return new Response(await entrypoint.evaluate(new ModuleProbeBridge()));
        } finally {
          entrypoint[Symbol.dispose]?.();
          (worker as unknown as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
        }
      }
      if (url.pathname === "/stdio-probe") {
        const worker = this.env.LOADER.load({
          compatibilityDate: "2026-06-17",
          compatibilityFlags: ["nodejs_compat"],
          mainModule: "runner.js",
          modules: {
            "runner.js": `
              import { WorkerEntrypoint } from "cloudflare:workers";
              export default class extends WorkerEntrypoint {
                async evaluate(bridge, stdin) {
                  const results = {};
                  try {
                    results.stdin = await (async () => {
                      const reader = stdin.getReader();
                      const parts = [];
                      while (true) {
                        const next = await reader.read();
                        if (next.done) break;
                        parts.push(new TextDecoder().decode(next.value));
                      }
                      return parts.join("");
                    })();
                  } catch (error) {
                    results.stdin = "ERR:" + (error instanceof Error ? error.message : String(error));
                  }
                  try {
                    const transform = new IdentityTransformStream();
                    const writer = transform.writable.getWriter();
                    const done = bridge.sink(transform.readable);
                    await writer.write(new TextEncoder().encode("from-isolate"));
                    await writer.close();
                    await done;
                    results.sink = "ok";
                  } catch (error) {
                    results.sink = "ERR:" + (error instanceof Error ? error.message : String(error));
                  }
                  return results;
                }
              }
            `,
          },
          globalOutbound: null,
        });
        const entrypoint = worker.getEntrypoint() as unknown as {
          evaluate(
            bridge: StdioProbeBridge,
            stdin: ReadableStream<Uint8Array>,
          ): Promise<Record<string, string>>;
          [Symbol.dispose]?: () => void;
        };
        const bridge = new StdioProbeBridge();
        const stdinTransform = new IdentityTransformStream();
        void (async () => {
          const writer = stdinTransform.writable.getWriter();
          await writer.write(new TextEncoder().encode("from-host"));
          await writer.close();
        })();
        try {
          const results = await entrypoint.evaluate(bridge, stdinTransform.readable);
          return Response.json({ ...results, sinkResult: bridge.sinkResult() });
        } finally {
          entrypoint[Symbol.dispose]?.();
          (worker as unknown as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
        }
      }
      if (url.pathname === "/runtime") {
        return Response.json(
          await stub.runRuntime(
            (await request.json()) as {
              source: string;
              cwd?: string;
              value?: WorkspaceRuntimeValue;
              id?: string;
              env?: Record<string, string>;
              stdin?: string;
              backend?: string;
            },
          ),
        );
      }

      // Runs code through the Workspace stub, as another Worker would.
      if (url.pathname === "/runtime-stub") {
        const body = (await request.json()) as {
          source: string;
          metadata?: Record<string, string>;
        };
        // SAFETY: The object's getWorkspace returns a WorkspaceStub; RPC typing can't follow it that deep.
        using workspace = (await stub.getWorkspace()) as unknown as WorkspaceStub;
        using handle = await workspace.runtime.exec(body.source, {
          backend: "codemode",
          encoding: "utf8",
          metadata: body.metadata,
        });
        return Response.json(await handle.result());
      }

      if (url.pathname === "/runtime-start") {
        return Response.json({
          id: await stub.startRuntime((await request.json()) as { source: string; id: string }),
        });
      }

      if (url.pathname === "/runtime-get") {
        const response = await stub.getRuntime(
          url.searchParams.get("id") ?? "missing",
          url.searchParams.get("resume") === "tail" ? "tail" : undefined,
          url.searchParams.has("network"),
          url.searchParams.get("backend") ?? undefined,
        );
        return response.ok
          ? Response.json(response.result)
          : Response.json({ error: response.error }, { status: 400 });
      }

      if (url.pathname === "/durable-start") {
        return Response.json({
          id: await stub.startDurable(
            (await request.json()) as {
              source: string;
              id: string;
              onInterrupt?: "fail" | "restart" | "replay";
              network?: boolean;
              metadata?: Record<string, string>;
              detach?: boolean;
            },
          ),
        });
      }

      if (url.pathname === "/refuse-loads") {
        const refuse = url.searchParams.get("refuse");
        await stub.refuseLoads(refuse === "load" || refuse === "evaluate" ? refuse : undefined);
        return new Response(null, { status: 204 });
      }

      if (url.pathname === "/durable-restart") {
        await stub
          .restart(
            url.searchParams.get("open") ?? undefined,
            url.searchParams.get("date") ?? undefined,
          )
          .catch(() => undefined);
        return new Response(null, { status: 204 });
      }

      if (url.pathname === "/durable-recover") {
        await stub.recover();
        return new Response(null, { status: 204 });
      }

      if (url.pathname === "/interrupt-start") {
        return Response.json({
          id: await stub.startWaiting(
            (await request.json()) as {
              source: string;
              id: string;
              onInterrupt?: "fail" | "restart" | "replay";
              timeoutMs?: number;
              metadata?: Record<string, string>;
              backend?: string;
              env?: Record<string, string>;
            },
          ),
        });
      }

      if (url.pathname === "/interrupt-pauses") {
        return Response.json(await stub.pauses(url.searchParams.get("id") ?? ""));
      }

      if (url.pathname === "/interrupt-resumes") {
        return Response.json(await stub.resumes(url.searchParams.get("id") ?? ""));
      }

      if (url.pathname === "/evaluations") {
        return Response.json(await stub.evaluations(url.searchParams.get("run") ?? ""));
      }

      if (url.pathname === "/interrupt-waits") {
        return Response.json(await stub.waits());
      }

      if (url.pathname === "/exec-detached") {
        const body = (await request.json()) as {
          source: string;
          metadata: Record<string, string>;
        };
        return Response.json(await stub.execDetached(body.source, body.metadata));
      }

      if (url.pathname === "/exec-reattaching") {
        const body = (await request.json()) as { source: string; id: string; sameCall?: boolean };
        return Response.json(
          await stub.execReattaching(body.source, body.id, body.sameCall === true),
        );
      }

      if (url.pathname === "/exits") {
        return Response.json(await stub.exits(url.searchParams.get("id") ?? ""));
      }

      if (url.pathname === "/detach") {
        const id = url.searchParams.get("id") ?? "";
        const backend = url.searchParams.get("backend") ?? undefined;
        try {
          return Response.json({ detached: await stub.detachExec(id, backend) });
        } catch (error) {
          return Response.json({ error: String(error) }, { status: 400 });
        }
      }

      if (url.pathname === "/refuse-exit") {
        await stub.refuseExit(url.searchParams.get("id") ?? "");
        return new Response(null, { status: 204 });
      }

      if (url.pathname === "/interrupt-pending") {
        return Response.json(await stub.pending());
      }

      if (url.pathname === "/interrupt-respond") {
        const body = (await request.json()) as {
          id: string;
          callId: string;
          value: WorkspaceRuntimeValue;
          backend?: string;
        };
        return Response.json(await stub.respond(body.id, body.callId, body.value, body.backend));
      }

      if (url.pathname === "/session-release") {
        return Response.json(await stub.releaseClose(url.searchParams.get("id") ?? ""));
      }

      if (url.pathname === "/session-events") {
        return Response.json(await stub.sessionEvents(url.searchParams.get("id") ?? ""));
      }

      if (url.pathname === "/durable-executions") {
        return Response.json(await stub.executions());
      }

      if (url.pathname === "/durable-calls") {
        return Response.json(await stub.durableCalls());
      }

      if (url.pathname === "/runtime-kill") {
        await stub.killRuntime(
          url.searchParams.get("id") ?? "missing",
          url.searchParams.get("backend") ?? undefined,
        );
        return new Response(null, { status: 204 });
      }

      if (url.pathname === "/runtime-dispose") {
        await stub.disposeRuntime(url.searchParams.get("id") ?? "missing");
        return new Response(null, { status: 204 });
      }

      if (url.pathname === "/write") {
        await stub.writeFile(
          url.searchParams.get("path") ?? "/workspace/script.js",
          await request.text(),
        );
        return new Response(null, { status: 204 });
      }

      if (url.pathname === "/symlink") {
        await stub.symlink(
          url.searchParams.get("target") ?? "/outside-secret.txt",
          url.searchParams.get("path") ?? "/workspace/outside-link",
        );
        return new Response(null, { status: 204 });
      }

      if (url.pathname === "/read") {
        return new Response(
          await stub.readFile(url.searchParams.get("path") ?? "/workspace/result.txt"),
        );
      }

      return new Response("not found", { status: 404 });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 400 },
      );
    }
  }
}
