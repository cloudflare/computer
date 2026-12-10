import { SQLiteTestStorage } from "@cloudflare/dofs/testing";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { WorkspaceModuleBackend } from "../../runtime/types";
import { Workspace } from "../../workspace";
import {
  defineExec,
  type ExecStreamEvent,
  type ExecToolOutput,
  type ExecWorkspaceLike,
} from "./exec";
import { resolveToolOptions } from "./options";

// A runtime that records the metadata each run was started with.
function recordingWorkspace(): { workspace: ExecWorkspaceLike; metadata: unknown[] } {
  const metadata: unknown[] = [];
  const workspace: ExecWorkspaceLike = {
    runtime: {
      async exec(_command, options) {
        metadata.push(options.metadata);
        return {
          result: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        };
      },
      backends: () => [{ id: "sh", protocol: "command", callable: false }],
    },
  };
  return { workspace, metadata };
}

async function last(output: AsyncIterable<ExecToolOutput>): Promise<ExecToolOutput | undefined> {
  let value: ExecToolOutput | undefined;
  for await (const chunk of output) value = chunk;
  return value;
}

describe("defineExec metadata", () => {
  it("starts each run with the metadata it was given", async () => {
    const { workspace, metadata } = recordingWorkspace();
    const exec = defineExec({ workspace, metadata: { conversation: "c1" } });

    await last(exec.execute({ command: "true" }));

    expect(metadata).toEqual([{ conversation: "c1" }]);
  });

  it("picks each run's metadata from its tool call's id", async () => {
    const { workspace, metadata } = recordingWorkspace();
    const exec = defineExec({
      workspace,
      metadata: ({ toolCallId }) => ({ toolCall: toolCallId }),
    });

    await last(exec.execute({ command: "true" }, { toolCallId: "call-1" }));
    await last(exec.execute({ command: "true" }, { toolCallId: "call-2" }));

    expect(metadata).toEqual([{ toolCall: "call-1" }, { toolCall: "call-2" }]);
  });

  it("uses the metadata a call passes instead", async () => {
    const { workspace, metadata } = recordingWorkspace();
    const exec = defineExec({ workspace, metadata: { conversation: "configured" } });

    await last(exec.execute({ command: "true" }, { metadata: { conversation: "passed" } }));

    expect(metadata).toEqual([{ conversation: "passed" }]);
  });

  it("starts runs without metadata when none is given", async () => {
    const { workspace, metadata } = recordingWorkspace();
    const exec = defineExec({ workspace });

    await last(exec.execute({ command: "true" }));

    expect(metadata).toEqual([undefined]);
  });

  it("reports a failure to pick metadata as the call's error, without running", async () => {
    const { workspace, metadata } = recordingWorkspace();
    const exec = defineExec({
      workspace,
      metadata: () => {
        throw new Error("no conversation");
      },
    });

    await expect(last(exec.execute({ command: "true" }))).resolves.toEqual({
      command: "true",
      cwd: null,
      backend: "sh",
      error: "no conversation",
    });
    expect(metadata).toEqual([]);
  });
});

describe("defineExec id", () => {
  // A runtime whose runs are taken once started: starting one again
  // fails as the runtime does, and getExec() reads it back.
  function runsById(fail?: Error) {
    const started: Array<{ id: string | undefined; command: string }> = [];
    const attached: Array<{ id: string; options: unknown }> = [];
    const outcome = (id: string) => ({
      id,
      result: async () => ({ exitCode: 0, stdout: `ran ${id}\n`, stderr: "" }),
    });
    const workspace: ExecWorkspaceLike = {
      runtime: {
        async exec(command, options) {
          if (fail !== undefined) throw fail;
          if (options.id !== undefined && started.some((run) => run.id === options.id)) {
            throw Object.assign(new Error(`execution ${options.id} already exists`), {
              code: "EEXEC_EXISTS",
            });
          }
          started.push({ id: options.id, command });
          return outcome(options.id ?? "random");
        },
        async getExec(id, options) {
          attached.push({ id, options });
          return outcome(id);
        },
        backends: () => [{ id: "js", protocol: "module", callable: true }],
      },
    };
    return { workspace, started, attached };
  }

  it("starts each run with the id it picks from the tool call's id", async () => {
    const { workspace, started } = runsById();
    const exec = defineExec({ workspace, id: ({ toolCallId }) => `agent-1:${toolCallId}` });

    await last(exec.execute({ command: "a" }, { toolCallId: "call-1" }));
    await last(exec.execute({ command: "b" }, { toolCallId: "call-2" }));

    expect(started).toEqual([
      { id: "agent-1:call-1", command: "a" },
      { id: "agent-1:call-2", command: "b" },
    ]);
  });

  it("starts a run of its own for a call with no tool call id", async () => {
    const { workspace, started } = runsById();
    const exec = defineExec({ workspace, id: ({ toolCallId }) => `agent-1:${toolCallId}` });

    await last(exec.execute({ command: "a" }));
    await last(exec.execute({ command: "a" }));

    expect(started).toEqual([
      { id: undefined, command: "a" },
      { id: undefined, command: "a" },
    ]);
  });

  it("attaches a call made again to the run it started, from the start", async () => {
    const { workspace, started, attached } = runsById();
    const exec = defineExec({ workspace, id: ({ toolCallId }) => toolCallId, maxLines: 10 });

    const first = await last(exec.execute({ command: "a" }, { toolCallId: "call-1" }));
    const again = await last(exec.execute({ command: "a" }, { toolCallId: "call-1" }));

    expect(started).toHaveLength(1);
    expect(attached).toEqual([
      {
        id: "call-1",
        options: {
          backend: "js",
          encoding: "utf8",
          resume: "full",
          output: expect.objectContaining({ maxLines: 10 }),
        },
      },
    ]);
    expect(again).toEqual(first);
    expect(again).toMatchObject({ exitCode: 0, stdout: "ran call-1\n" });
  });

  it("reports any other failure to start as the call's error", async () => {
    const { workspace, attached } = runsById(new Error("no room"));
    const exec = defineExec({ workspace, id: ({ toolCallId }) => toolCallId });

    const output = await last(exec.execute({ command: "a" }, { toolCallId: "call-1" }));

    expect(output).toMatchObject({ error: "no room" });
    expect(attached).toEqual([]);
  });

  it("takes back a run it attached to, and kills it when aborted", async () => {
    const kills: string[] = [];
    const attached: string[] = [];
    let finish = () => {};
    const done = new Promise<void>((resolve) => (finish = resolve));
    const workspace: ExecWorkspaceLike = {
      runtime: {
        async exec() {
          throw Object.assign(new Error("execution call-1 is already running"), {
            code: "EEXEC_BUSY",
          });
        },
        getExec: async (id) => ({
          id,
          result: async () => {
            await done;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
          kill: async () => {
            kills.push(id);
            finish();
          },
        }),
        pending: async () => [],
        detachExec: async () => true,
        attachExec: async (id) => {
          attached.push(id);
          return true;
        },
        backends: () => [{ id: "js", protocol: "module", callable: true, detachable: true }],
      },
    };
    const exec = defineExec({ workspace, id: ({ toolCallId }) => toolCallId, detach: true });
    const abort = new AbortController();

    const call = last(
      exec.execute({ command: "a" }, { toolCallId: "call-1", abortSignal: abort.signal }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    abort.abort();
    await call;

    expect(attached).toEqual(["call-1"]);
    expect(kills).toEqual(["call-1"]);
  });

  it("needs a runtime that can find a run by id", () => {
    const { workspace } = recordingWorkspace();
    expect(() => defineExec({ workspace, id: ({ toolCallId }) => toolCallId })).toThrow(
      /id needs a runtime with getExec\(\)/,
    );
  });
});

describe("defineExec input", () => {
  const callable: ExecWorkspaceLike = {
    runtime: {
      exec: async () => ({ result: async () => ({ exitCode: 0, stdout: "", stderr: "" }) }),
      backends: () => [{ id: "js", protocol: "module", callable: true }],
    },
  };

  it("declares input as an object, with no definitions to point into", () => {
    const json = z.toJSONSchema(defineExec({ workspace: callable }).inputSchema, {
      target: "draft-7",
      io: "input",
    });

    expect(JSON.stringify(json)).not.toContain("$ref");
    expect(json).not.toHaveProperty("definitions");
    expect(json.properties?.input).toMatchObject({ type: "object" });
  });

  it("accepts nested JSON, and refuses values JSON can't carry", () => {
    const { inputSchema } = defineExec({ workspace: callable });
    const parse = (input: unknown) => inputSchema.safeParse({ command: "x", input }).success;

    expect(parse({ a: [1, "two", { three: null }], b: true })).toBe(true);
    expect(parse({ a: Number.NaN })).toBe(false);
    expect(parse({ a: new Date(0) })).toBe(false);
    expect(parse({ a: () => 1 })).toBe(false);
    expect(parse([1, 2])).toBe(false);
  });
});

describe("defineExec result bound", () => {
  it("saves a return value past the output limit to a file", async () => {
    const written: Array<{ path: string; size: number }> = [];
    const big = "x".repeat(200_000);
    const workspace: ExecWorkspaceLike = {
      runtime: {
        async exec() {
          return { result: async () => ({ exitCode: 0, stdout: "", stderr: "", value: big }) };
        },
        backends: () => [{ id: "js", protocol: "module", callable: true }],
        async saveResult(name, content) {
          const path = `/out/${name}.result.json`;
          written.push({ path, size: content.length });
          return { saved: true, path };
        },
      },
    };
    const exec = defineExec({ workspace });
    const out = (await last(exec.execute({ command: "x" }, { toolCallId: "call1" }))) as {
      result: { truncated: boolean; path: string; preview: string };
    };
    expect(JSON.stringify(out).length).toBeLessThan(20_000);
    expect(out.result.truncated).toBe(true);
    expect(written).toEqual([{ path: out.result.path, size: 200_002 }]);
    expect(out.result.path).toMatch(/call1\.result\.json$/);
  });

  it("keeps a small return value whole", async () => {
    const workspace: ExecWorkspaceLike = {
      runtime: {
        async exec() {
          return { result: async () => ({ exitCode: 0, stdout: "", stderr: "", value: { a: 1 } }) };
        },
        backends: () => [{ id: "js", protocol: "module", callable: true }],
      },
    };
    const out = (await last(defineExec({ workspace }).execute({ command: "x" }))) as {
      result: unknown;
    };
    expect(out.result).toEqual({ a: 1 });
  });
});

// A callable module backend whose every run returns `value`.
function returningBackend(value: string): WorkspaceModuleBackend {
  let runs = 0;
  const events = (id: string) =>
    new ReadableStream({
      start(controller) {
        controller.enqueue({ id, seq: 1, name: "exit", code: 0, result: value });
        controller.close();
      },
    });
  return {
    protocol: "module",
    id: "js",
    type: "test",
    callable: true,
    connect: async () => ({
      async exec(input) {
        runs += 1;
        const id = input.id ?? `run-${runs}`;
        return { id, events: events(id) };
      },
      async getExec(input) {
        return { id: input.id, events: events(input.id) };
      },
      async killExec() {},
      async disposeExec() {},
    }),
  };
}

function execOptionsOf(tools: ReturnType<typeof resolveToolOptions>) {
  if (tools.exec === undefined) throw new Error("tool set has no exec");
  return tools.exec;
}

describe("defineExec result saved by the Workspace", () => {
  it("saves under the Workspace output dir, readable through a rooted tool set", async () => {
    const ws = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [returningBackend("y".repeat(200_000))],
      output: { dir: "/workspace/.output" },
    });
    const tools = resolveToolOptions({ workspace: ws, root: "/workspace" });
    const exec = defineExec(execOptionsOf(tools));
    const out = (await last(exec.execute({ command: "x" }, { toolCallId: "call1" }))) as {
      result: { path: string };
    };
    expect(out.result.path).toBe("/workspace/.output/call1.result.json");
    const saved = await tools.read.store.readAll(out.result.path);
    expect(saved?.length).toBe(200_002);
  });

  it("prunes saved results with the Workspace's keep", async () => {
    let now = 0;
    const ws = new Workspace({
      storage: new SQLiteTestStorage(),
      backends: [returningBackend("y".repeat(200_000))],
      now: () => (now += 1000),
      output: { dir: "/logs", keep: 2 },
    });
    const exec = defineExec(execOptionsOf(resolveToolOptions({ workspace: ws })));
    for (const id of ["a", "b", "c"]) {
      await last(exec.execute({ command: "x" }, { toolCallId: id }));
    }
    const names = (await ws.fs.readdir("/logs")).map((entry) => entry.name).sort();
    expect(names).toEqual(["b.result.json", "c.result.json"]);
  });
});

// A run that prints a line, then stays running until `finish()`, as a
// run waiting for an approval does. `waiting` lists what pending()
// reports for it. detachExec() succeeds while the run is going, after
// `detachDelay` if set, as the runtime's does.
function runningWorkspace(
  backends: Array<{
    id: string;
    protocol: "module" | "command";
    callable: boolean;
    detachable: boolean;
  }> = [{ id: "codemode", protocol: "module", callable: true, detachable: true }],
) {
  const state = {
    killed: 0,
    ended: false,
    detached: [] as string[],
    // The options each detachExec() call passed.
    detachOptions: [] as Array<Record<string, unknown> | undefined>,
    detachDelay: undefined as Promise<void> | undefined,
    waiting: [] as Array<{
      id: string;
      callId: string;
      payload: unknown;
      paused?: boolean;
      backend?: string;
    }>,
    finish: (_code: number) => {},
    // Whether the tool stopped reading the run's events.
    cancelled: false,
    // The runs attachExec() took back, and what it answers.
    attached: [] as string[],
    attachable: true,
  };
  const workspace: ExecWorkspaceLike = {
    runtime: {
      async exec() {
        let finish!: (code: number) => void;
        const finished = new Promise<number>((resolve) => (finish = resolve));
        state.finish = (code) => {
          state.ended = true;
          finish(code);
        };
        // A stream of the run's events, as the Workspace's handle is.
        let printed = false;
        const events = new ReadableStream<ExecStreamEvent>(
          {
            async pull(controller) {
              if (!printed) {
                printed = true;
                controller.enqueue({ name: "stdout", value: "asking\n" });
                return;
              }
              controller.enqueue({ name: "exit", code: await finished });
              controller.close();
            },
            cancel() {
              state.cancelled = true;
            },
          },
          { highWaterMark: 0 },
        );
        return Object.assign(events, {
          id: "run-1",
          result: async () => ({ exitCode: await finished, stdout: "asking\n", stderr: "" }),
          kill: async () => {
            state.killed += 1;
          },
        });
      },
      pending: async () => state.waiting,
      async detachExec(id, options) {
        state.detachOptions.push(options);
        const going = !state.ended;
        await state.detachDelay;
        if (going) state.detached.push(id);
        return going;
      },
      async attachExec(id) {
        state.attached.push(id);
        state.detached = state.detached.filter((item) => item !== id);
        return state.attachable;
      },
      backends: () => backends,
    },
  };
  return { workspace, state };
}

describe("defineExec detach", () => {
  it("returns once the run waits for an answer, and leaves it running", async () => {
    const { workspace, state } = runningWorkspace();
    const exec = defineExec({ workspace, detach: true });
    const output = last(exec.execute({ command: "refund()" }));
    state.waiting = [{ id: "run-1", callId: "run-1:2", payload: { kind: "approval" } }];

    expect(await output).toMatchObject({
      backend: "codemode",
      executionId: "run-1",
      status: "waiting",
      stdout: "asking\n",
      waiting: [{ callId: "run-1:2", payload: { kind: "approval" } }],
    });
    expect(state.detached).toEqual(["run-1"]);
    expect(state.killed).toBe(0);
  });

  it("waits for the run to pause before it returns", async () => {
    const { workspace, state } = runningWorkspace();
    const exec = defineExec({ workspace, detach: true });
    const output = last(exec.execute({ command: "refund()" }));
    const call = { id: "run-1", callId: "run-1:2", payload: { kind: "approval" } };
    // Its other calls are still running, and may need whoever started it.
    state.waiting = [{ ...call, paused: false }];
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(state.detached).toEqual([]);
    state.waiting = [{ ...call, paused: true }];

    expect(await output).toMatchObject({ status: "waiting", waiting: [{ callId: "run-1:2" }] });
    expect(state.detached).toEqual(["run-1"]);
  });

  it("stops reading the run's events as soon as it detaches", async () => {
    const { workspace, state } = runningWorkspace();
    const exec = defineExec({ workspace, detach: true });
    const output = last(exec.execute({ command: "refund()" }));
    state.waiting = [{ id: "run-1", callId: "run-1:2", payload: null, paused: true }];

    expect(await output).toMatchObject({ status: "waiting" });
    // Not once the run next prints or ends, which may take hours.
    await vi.waitFor(() => expect(state.cancelled).toBe(true), { timeout: 200 });
    expect(state.killed).toBe(0);
  });

  it("takes back a run it reads, so a run it detached before gives the tool its exit", async () => {
    const { workspace, state } = runningWorkspace();
    const exec = defineExec({ workspace, detach: true });
    const output = last(exec.execute({ command: "refund()" }));
    await vi.waitFor(() => expect(state.attached).toEqual(["run-1"]));
    state.finish(0);

    expect(await output).toMatchObject({ exitCode: 0, stdout: "asking\n" });
    expect(state.detached).toEqual([]);
  });

  it("replies that a run which ended detached has its outcome on the way", async () => {
    const { workspace, state } = runningWorkspace();
    state.attachable = false;
    const exec = defineExec({ workspace, detach: true });

    expect(await last(exec.execute({ command: "refund()" }))).toMatchObject({
      executionId: "run-1",
      status: "ended",
      note: expect.stringContaining("Don't run it again"),
    });
    // Its exit went to the Workspace, so the tool leaves the run's events alone.
    expect(state.cancelled).toBe(true);
    expect(state.killed).toBe(0);
  });

  it("lets go of a handle it won't read for a run that ended detached, as a stub's is", async () => {
    let disposed = 0;
    const workspace: ExecWorkspaceLike = {
      runtime: {
        // An RPC stub's handle has a disposer, and no stream to cancel.
        async exec() {
          return {
            id: "run-1",
            result: () => new Promise<never>(() => undefined),
            [Symbol.dispose]: () => {
              disposed += 1;
            },
          };
        },
        pending: async () => [],
        detachExec: async () => false,
        attachExec: async () => false,
        backends: () => [{ id: "codemode", protocol: "module", callable: true, detachable: true }],
      },
    };
    const exec = defineExec({ workspace, detach: true });

    expect(await last(exec.execute({ command: "refund()" }))).toMatchObject({ status: "ended" });
    expect(disposed).toBe(1);
  });

  it("only counts waits that belong to its own run", async () => {
    const { workspace, state } = runningWorkspace();
    state.waiting = [{ id: "someone-else", callId: "someone-else:1", payload: null }];
    const exec = defineExec({ workspace, detach: true });
    const output = last(exec.execute({ command: "refund()" }));
    await new Promise((resolve) => setTimeout(resolve, 400));
    state.finish(0);

    expect(await output).toMatchObject({ exitCode: 0, stdout: "asking\n" });
    expect(state.detached).toEqual([]);
  });

  it("only counts waits on its own run's backend, where another uses the same id", async () => {
    const { workspace, state } = runningWorkspace();
    const exec = defineExec({ workspace, detach: true });
    const output = last(exec.execute({ command: "refund()" }));
    state.waiting = [
      { id: "run-1", backend: "elsewhere", callId: "run-1:1", payload: null, paused: false },
      { id: "run-1", backend: "codemode", callId: "run-1:2", payload: null, paused: true },
    ];

    expect(await output).toMatchObject({ status: "waiting", waiting: [{ callId: "run-1:2" }] });
    expect(state.detached).toEqual(["run-1"]);
  });

  it("returns once the run has gone on for afterMs", async () => {
    const { workspace, state } = runningWorkspace();
    const exec = defineExec({ workspace, detach: { afterMs: 50 } });

    expect(await last(exec.execute({ command: "research()" }))).toMatchObject({
      executionId: "run-1",
      status: "running",
      stdout: "asking\n",
    });
    expect(state.killed).toBe(0);
  });

  it("returns a run that ends before it detaches as usual", async () => {
    const { workspace, state } = runningWorkspace();
    const exec = defineExec({ workspace, detach: { afterMs: 5_000 } });
    const output = last(exec.execute({ command: "lookup()" }));
    state.finish(0);

    const settled = await output;
    expect(settled).toMatchObject({ exitCode: 0, stdout: "asking\n" });
    expect(settled).not.toHaveProperty("status");
    expect(state.detached).toEqual([]);
  });

  it("replies as detached when the run ends while its detach goes through", async () => {
    const { workspace, state } = runningWorkspace();
    let release!: () => void;
    state.detachDelay = new Promise((resolve) => (release = resolve));
    const exec = defineExec({ workspace, detach: { afterMs: 10 } });
    const output = last(exec.execute({ command: "research()" }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    // The runtime took the detach, so the exit goes to the Workspace:
    // the tool mustn't hand it to the model as well.
    state.finish(0);
    release();

    expect(await output).toMatchObject({ executionId: "run-1", status: "running" });
    expect(state.detached).toEqual(["run-1"]);
  });

  it("stays attached when the run ended before its detach could go through", async () => {
    const { workspace, state } = runningWorkspace();
    const exec = defineExec({ workspace, detach: { afterMs: 10 } });
    const output = last(exec.execute({ command: "research()" }));
    state.ended = true;
    await new Promise((resolve) => setTimeout(resolve, 30));
    state.finish(0);

    const settled = await output;
    expect(settled).toMatchObject({ exitCode: 0, stdout: "asking\n" });
    expect(settled).not.toHaveProperty("status");
  });

  it("doesn't kill a run whose detach went through as the turn aborted", async () => {
    const { workspace, state } = runningWorkspace();
    let release!: () => void;
    state.detachDelay = new Promise((resolve) => (release = resolve));
    const exec = defineExec({ workspace, detach: { afterMs: 10 } });
    const abort = new AbortController();
    const output = last(exec.execute({ command: "research()" }, { abortSignal: abort.signal }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    // The runtime has taken the detach, but the tool hasn't heard back.
    abort.abort();
    release();

    expect(await output).toMatchObject({ executionId: "run-1", status: "running" });
    expect(state.killed).toBe(0);
  });

  it("still kills a run that hadn't detached when the turn aborts", async () => {
    const { workspace, state } = runningWorkspace();
    const exec = defineExec({ workspace, detach: { afterMs: 5_000 } });
    const abort = new AbortController();
    const output = last(exec.execute({ command: "research()" }, { abortSignal: abort.signal }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    abort.abort();
    await vi.waitFor(() => expect(state.killed).toBe(1));
    state.finish(130);

    expect(await output).toMatchObject({ exitCode: 130 });
  });

  it("doesn't kill a detached run when the turn aborts afterwards", async () => {
    const { workspace, state } = runningWorkspace();
    const exec = defineExec({ workspace, detach: { afterMs: 20 } });
    const abort = new AbortController();

    await last(exec.execute({ command: "research()" }, { abortSignal: abort.signal }));
    abort.abort();

    expect(state.killed).toBe(0);
  });

  it("leaves a run on a backend that can't detach attached", async () => {
    const { workspace, state } = runningWorkspace([
      { id: "codemode", protocol: "module", callable: true, detachable: true },
      { id: "sh", protocol: "command", callable: false, detachable: false },
    ]);
    const exec = defineExec({ workspace, detach: { afterMs: 20 } });
    const output = last(exec.execute({ command: "sleep 1", backend: "sh" }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    state.finish(0);

    const settled = await output;
    expect(settled).toMatchObject({ backend: "sh", exitCode: 0 });
    expect(settled).not.toHaveProperty("status");
    expect(exec.description).toContain('A run on "codemode" that waits for an answer');
  });

  it("tells the model about detaching, unless the host makes the same call again", () => {
    const { workspace } = runningWorkspace();
    const told = defineExec({ workspace, detach: true });
    const sameCall = defineExec({ workspace, detach: { reattach: "same-call" } });
    const plain = defineExec({ workspace });

    expect(told.description).toContain("comes back early with its `executionId`");
    // The model's call never comes back early, so nothing says it does.
    expect(sameCall.description).toBe(plain.description);
    for (const promise of ["executionId", "comes back early", "later message", '"waiting"']) {
      expect(sameCall.description).not.toContain(promise);
    }
  });

  it("detaches as usual when the host makes the same call again, with a note for the host", async () => {
    const { workspace, state } = runningWorkspace();
    const exec = defineExec({ workspace, detach: { reattach: "same-call" } });
    const output = last(exec.execute({ command: "refund()" }));
    state.waiting = [{ id: "run-1", callId: "run-1:2", payload: null, paused: true }];

    const reply = await output;
    expect(reply).toMatchObject({ executionId: "run-1", status: "waiting" });
    expect(reply).toHaveProperty("note", expect.stringContaining("Make this call again"));
    expect(reply).not.toHaveProperty("note", expect.stringContaining("message with its outcome"));
    expect(state.detached).toEqual(["run-1"]);
  });

  it("reads a run that ended detached to its end, for a same-call host", async () => {
    const { workspace, state } = runningWorkspace();
    state.attachable = false;
    const exec = defineExec({ workspace, detach: { reattach: "same-call" } });
    const output = last(exec.execute({ command: "refund()" }));
    await vi.waitFor(() => expect(state.attached).toEqual(["run-1"]));
    state.finish(0);

    const reply = await output;
    expect(reply).toMatchObject({ exitCode: 0, stdout: "asking\n" });
    expect(reply).not.toHaveProperty("status");
  });

  it("asks the runtime to keep a same-call run until the call comes back", async () => {
    const { workspace, state } = runningWorkspace();
    const exec = defineExec({ workspace, detach: { reattach: "same-call" } });
    const output = last(exec.execute({ command: "refund()" }));
    state.waiting = [{ id: "run-1", callId: "run-1:2", payload: null, paused: true }];

    expect(await output).toMatchObject({ status: "waiting" });
    expect(state.detachOptions).toEqual([{ backend: "codemode", keepUntilAttached: true }]);
  });

  it("doesn't ask the runtime to keep a run it detaches for good", async () => {
    const { workspace, state } = runningWorkspace();
    const exec = defineExec({ workspace, detach: true });
    const output = last(exec.execute({ command: "refund()" }));
    state.waiting = [{ id: "run-1", callId: "run-1:2", payload: null, paused: true }];

    expect(await output).toMatchObject({ status: "waiting" });
    expect(state.detachOptions).toEqual([{ backend: "codemode" }]);
  });

  it("refuses a reattach mode it doesn't know", () => {
    const { workspace } = runningWorkspace();
    expect(() =>
      defineExec({ workspace, detach: { reattach: "elsewhere" as "same-call" } }),
    ).toThrow(/reattach/);
  });

  it("refuses to detach when no backend can", () => {
    const { workspace } = runningWorkspace([
      { id: "codemode", protocol: "module", callable: true, detachable: false },
    ]);
    expect(() => defineExec({ workspace, detach: true })).toThrow(/onDetachedExit/);
  });

  it("refuses to detach without a runtime that can", () => {
    const { workspace } = recordingWorkspace();
    expect(() => defineExec({ workspace, detach: true })).toThrow(/detachExec\(\)/);
  });
});

describe("defineExec early termination", () => {
  it("releases the run's stream when the caller stops reading", async () => {
    let cancelled = false;
    const stream = new ReadableStream<ExecStreamEvent>({
      start(controller) {
        controller.enqueue({ name: "stdout", value: "working\n" });
      },
      cancel() {
        cancelled = true;
      },
    });
    const workspace: ExecWorkspaceLike = {
      runtime: {
        async exec() {
          return {
            id: "run-1",
            [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
            result: () => new Promise<never>(() => undefined),
          };
        },
        backends: () => [{ id: "codemode", protocol: "module", callable: true, detachable: false }],
      },
    };
    const exec = defineExec({ workspace });
    const snapshots = exec.execute({ command: "work()" });

    expect((await snapshots.next()).value).toMatchObject({ stdout: "working\n", exitCode: null });
    await snapshots.return(undefined);

    expect(cancelled).toBe(true);
    expect(stream.locked).toBe(false);
  });

  // A Workspace's handle is the run's event stream itself.
  function streamWorkspace(stream: ReadableStream<ExecStreamEvent>): ExecWorkspaceLike {
    return {
      runtime: {
        async exec() {
          return Object.assign(stream, {
            id: "run-1",
            result: () => new Promise<never>(() => undefined),
          });
        },
        backends: () => [{ id: "codemode", protocol: "module", callable: true, detachable: false }],
      },
    };
  }

  it("unlocks a stream handle when the caller stops reading", async () => {
    let cancelled = false;
    const stream = new ReadableStream<ExecStreamEvent>({
      start(controller) {
        controller.enqueue({ name: "stdout", value: "working\n" });
      },
      cancel() {
        cancelled = true;
      },
    });
    const exec = defineExec({ workspace: streamWorkspace(stream) });
    const snapshots = exec.execute({ command: "work()" });

    expect((await snapshots.next()).value).toMatchObject({ stdout: "working\n", exitCode: null });
    await snapshots.return(undefined);

    expect(cancelled).toBe(true);
    expect(stream.locked).toBe(false);
  });

  it("unlocks a stream handle once it has read the run to its end, or failed to", async () => {
    const ended = new ReadableStream<ExecStreamEvent>({
      start(controller) {
        controller.enqueue({ name: "exit", code: 0 });
        controller.close();
      },
    });
    expect(
      await last(defineExec({ workspace: streamWorkspace(ended) }).execute({ command: "x" })),
    ).toMatchObject({ exitCode: 0 });
    expect(ended.locked).toBe(false);

    const failed = new ReadableStream<ExecStreamEvent>({
      start(controller) {
        controller.error(new Error("lost the run"));
      },
    });
    expect(
      await last(defineExec({ workspace: streamWorkspace(failed) }).execute({ command: "x" })),
    ).toMatchObject({ error: expect.stringContaining("lost the run") });
    expect(failed.locked).toBe(false);
  });
});
