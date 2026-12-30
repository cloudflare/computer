import { describe, expect, it } from "vitest";

import { decodeValue, encodeValue } from "../backends/codemode/journal";

import { type BridgeJournal, type BridgeResponse, WorkspaceRuntimeBridge } from "./bridge";
import type { WorkspaceRuntimeCapability } from "./capability";
import { codemodeError } from "./codemode-error";
import {
  codemodeModuleDefinition,
  createCodemodeModule,
  type WorkspaceModuleScopeEnd,
} from "./codemode-module";
import { unsafeToRepeat } from "./replay-safety";

const OBJECT_MARKER = "\u0000codemode";

const ToolError = codemodeError("ToolError", { props: ["code", "actionId"] });

// A journal that behaves like ExecutionJournal: entries are found by
// name and arguments, responses are stored with the journal's own
// encoding, and a new attempt replays what the last one committed.
function memoryJournal() {
  const entries: Array<{ key: string; seq: number; response?: string }> = [];
  let next = 1;
  let consumed = new Set<number>();
  const journal: BridgeJournal = {
    begin(name, args) {
      const key = `${name}(${encodeValue(args)})`;
      const entry = entries.find((item) => !consumed.has(item.seq) && item.key === key);
      if (entry !== undefined) {
        consumed.add(entry.seq);
        if (entry.response !== undefined) {
          return {
            kind: "replay",
            response: decodeValue(entry.response) as BridgeResponse,
            at: 0,
            ordinal: entry.seq,
          };
        }
        return { kind: "live", seq: entry.seq, rerun: true };
      }
      const seq = next++;
      entries.push({ key, seq });
      consumed.add(seq);
      return { kind: "live", seq, rerun: false };
    },
    commit(seq, response) {
      const entry = entries.find((item) => item.seq === seq);
      if (entry !== undefined) entry.response = encodeValue(response);
      return { at: 0, ordinal: seq };
    },
    interrupt: () => 0,
    record: () => undefined,
    diverged: () => undefined,
    stalled: () => undefined,
  };
  return {
    journal,
    entries,
    // A new attempt: every entry can be replayed again.
    restart() {
      consumed = new Set();
    },
  };
}

function nest(levels: number, at?: Date): unknown {
  let node: unknown = at === undefined ? { nodeName: "#text" } : { nodeName: "#text", at };
  for (let i = 0; i < levels; i++) node = { nodeName: "DIV", children: [node] };
  return node;
}

// Values holding a Map, Set or RegExp, which capnweb 0.12 can't encode and 0.13 can.
const COLLECTIONS: Readonly<Record<string, () => unknown>> = {
  map: () => new Map([["a", 1]]),
  set: () => new Set([1]),
  regexp: () => /a+b/gi,
  "in an array": () => [1, [new Set([1])]],
  "in an object": () => ({ at: new Date(0), deep: { map: new Map() } }),
  "a map holding a URL": () => new Map([["a", new URL("https://example.test/x")]]),
  "a map holding a function": () => new Map([["a", () => null]]),
};

function jobsModule() {
  const events: string[] = [];
  const jobs = createCodemodeModule();
  const Run = jobs.define("Run", ({ id }: { id: string }) => ({
    wait: async () => {
      events.push(`wait ${id}`);
      return { id, status: "done" };
    },
    charge: unsafeToRepeat(async () => {
      events.push(`charge ${id}`);
      return "charged";
    }),
    // Unsafe to repeat only for large amounts, say ones it can't deduplicate.
    refund: unsafeToRepeat(
      async ([cents]) => {
        events.push(`refund ${id} ${String(cents)}`);
        return "refunded";
      },
      ([cents]) => Number(cents) > 100,
    ),
    [Symbol.asyncDispose]: async (end: WorkspaceModuleScopeEnd) => {
      events.push(`dispose ${id} ${end.reason}`);
    },
  }));
  const Job = jobs.define("Job", ({ id }: { id: string }) => ({
    start: async ([ref]: readonly unknown[]) => {
      events.push(`start ${id}`);
      return Run({ id: `${id}/${String(ref)}` });
    },
  }));
  jobs.context("api", () => "unused: the test passes connection values");
  jobs.context("session", () => "unused", { scoped: true });
  const Timer = jobs.define("Timer", ({ at }: { at: Date }) => ({
    when: async () => {
      events.push("when");
      return { isDate: at instanceof Date, ms: at.getTime() };
    },
  }));
  const other = createCodemodeModule();
  const Other = other.define("Other", () => ({ go: async () => null }));
  const module = jobs.module({
    createJob: async ([name]) => {
      events.push(`create ${String(name)}`);
      return Job({ id: String(name) });
    },
    both: async () => ({ jobs: [Job({ id: "a" }), Job({ id: "b" })] }),
    whoami: async (_args, ctx) => ({ api: (ctx as unknown as { api: string }).api }),
    session: async (_args, ctx) => ({
      session: await (ctx as unknown as { session: Promise<string> }).session,
    }),
    idle: async () => "idle",
    write: async (_args, ctx) => {
      await (ctx as unknown as { session: Promise<string> }).session;
      events.push("write");
      return null;
    },
    foreign: async () => Other({}),
    callback: async ([fn]) => typeof fn,
    stream: async () => new ReadableStream() as never,
    rich: async ([when]) => {
      events.push("rich");
      const at = when as unknown as Date;
      return {
        isDate: at instanceof Date,
        next: new Date(at.getTime() + 1),
        big: 2n ** 70n,
        bytes: new Uint8Array([1, 2]),
        buffer: new ArrayBuffer(4),
      } as never;
    },
    // A DOM tree 130 levels deep: 260 levels of nesting, past Cap'n Web's 256.
    deep: async () => nest(130) as never,
    // The same tree with a Date at the bottom, which the journal can only
    // keep with Cap'n Web's encoding, and that refuses this depth.
    deepRich: async () => nest(130, new Date(1)) as never,
    echo: async ([value]) => value ?? null,
    // 40,000 bytes of text, but 80,002 once escaped as JSON.
    quotes: async () => '"'.repeat(40_000),
    // 20,000 bytes of text beside a Date, which the journal keeps with
    // Cap'n Web's encoding, so the whole result is encoded that way.
    mixed: async () => ({ at: new Date(0), text: '"'.repeat(20_000) }) as never,
    timer: async () => Timer({ at: new Date(42) }),
    url: async () => new URL("https://example.test/x") as never,
    urlState: async () => Timer({ at: new URL("https://example.test/x") as never }),
    collection: async ([name]) => COLLECTIONS[String(name)]?.() as never,
    collectionState: async ([name]) => Timer({ at: COLLECTIONS[String(name)]?.() as never }),
    failCollection: async () => {
      throw Object.assign(new RangeError("too far"), { limit: 3, seen: new Set([1]), match: /a/ });
    },
    failTool: async () => {
      throw new ToolError("github.create_issue: owner is required", {
        code: "failed",
        actionId: new Date(3),
      });
    },
    // The convention before error classes: an own name, which stays a property.
    failNamed: async () => {
      throw Object.assign(new Error("named"), { name: "ToolError", code: "failed" });
    },
    failRich: async () => {
      throw Object.assign(new RangeError("too far"), {
        code: "EFAR",
        details: { limit: 3 },
        at: new Date(7),
      });
    },
  });
  return { events, module };
}

function setup(
  options: {
    journal?: BridgeJournal;
    maxPayloadBytes?: number;
    maxTotalResponseBytes?: number;
    maxCallDurationMs?: number;
    scopedContextMs?: number;
  } = {},
) {
  const { events, module } = jobsModule();
  const scopedStarts: string[] = [];
  const tracked = new Map<string, (end: WorkspaceModuleScopeEnd) => Promise<void>>();
  const definition = codemodeModuleDefinition(module);
  if (definition === undefined) throw new Error("not a codemode module");
  const bridge = new WorkspaceRuntimeBridge(
    { access: "read-write" } as WorkspaceRuntimeCapability,
    {
      codemodeModules: new Map([
        [
          "codemode:jobs",
          { definition, connection: new Map<string, unknown>([["api", "client"]]) },
        ],
      ]),
      scopedContext: async (specifier, name) => {
        scopedStarts.push(`${specifier} ${name}`);
        if (options.scopedContextMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, options.scopedContextMs));
        }
        return "session-1";
      },
      trackDisposable: (key, close) => void tracked.set(key, close),
      untrackDisposable: (key) => void tracked.delete(key),
      execution: { id: "exec-1", metadata: {} },
      maxPayloadBytes: options.maxPayloadBytes ?? 4096,
      ...(options.maxTotalResponseBytes === undefined
        ? {}
        : { maxTotalResponseBytes: options.maxTotalResponseBytes }),
      ...(options.maxCallDurationMs === undefined
        ? {}
        : { maxCallDurationMs: options.maxCallDurationMs }),
      ...(options.journal === undefined ? {} : { journal: options.journal }),
    },
  );
  return { bridge, events, scopedStarts, tracked };
}

function result(response: BridgeResponse) {
  if ("error" in response) throw new Error(`call failed: ${response.error.message}`);
  return response.result;
}

function errorOf(response: BridgeResponse) {
  return "error" in response ? response.error.message : undefined;
}

describe("WorkspaceRuntimeBridge codemode modules", () => {
  it("returns a defined object as a marker and an objects entry, without its state", async () => {
    const { bridge } = setup();
    const response = await bridge.call("host/codemode:jobs.createJob", ["build"]);
    expect(result(response)).toEqual({ [OBJECT_MARKER]: 0 });
    expect(response).toMatchObject({ objects: [{ ref: "codemode:jobs#c1:0", kind: "Job" }] });
    expect(JSON.stringify(response)).not.toContain("build");
  });

  it("gives each object in a result its own ref", async () => {
    const { bridge } = setup();
    const response = await bridge.call("host/codemode:jobs.both", []);
    expect(result(response)).toEqual({ jobs: [{ [OBJECT_MARKER]: 0 }, { [OBJECT_MARKER]: 1 }] });
    expect(response).toMatchObject({
      objects: [
        { ref: "codemode:jobs#c1:0", kind: "Job" },
        { ref: "codemode:jobs#c1:1", kind: "Job" },
      ],
    });
  });

  it("runs a method on an object by its ref", async () => {
    const { bridge, events } = setup();
    await bridge.call("host/codemode:jobs.createJob", ["build"]);
    const response = await bridge.call("host/codemode:jobs#c1:0.start", ["main"]);
    expect(result(response)).toEqual({ [OBJECT_MARKER]: 0 });
    expect(response).toMatchObject({ objects: [{ ref: "codemode:jobs#c2:0", kind: "Run" }] });
    expect(events).toEqual(["create build", "start build"]);
  });

  it("refuses a ref it didn't issue, and a method the object doesn't have", async () => {
    const { bridge } = setup();
    expect(errorOf(await bridge.call("host/codemode:jobs#c9:0.start", ["x"]))).toMatch(
      /Unknown codemode object/,
    );
    const created = await bridge.call("host/codemode:jobs.createJob", ["build"]);
    const ref = "objects" in created ? created.objects?.[0]?.ref : undefined;
    expect(errorOf(await bridge.call(`host/${ref}.toString`, []))).toMatch(
      /Unknown Workspace host module call/,
    );
  });

  it("refuses an object from another module", async () => {
    const { bridge } = setup();
    expect(errorOf(await bridge.call("host/codemode:jobs.foreign", []))).toMatch(/another module/);
  });

  it("gives functions their connection context in ctx", async () => {
    const { bridge } = setup();
    expect(result(await bridge.call("host/codemode:jobs.whoami", []))).toEqual({ api: "client" });
  });

  it("starts a scoped context only when a method reads it", async () => {
    const { bridge, scopedStarts } = setup();
    await bridge.call("host/codemode:jobs.idle", []);
    expect(scopedStarts).toEqual([]);
    expect(result(await bridge.call("host/codemode:jobs.session", []))).toEqual({
      session: "session-1",
    });
    expect(scopedStarts).toEqual(["codemode:jobs session"]);
  });

  it("stops a method waiting on a scoped context once its call has timed out", async () => {
    const { bridge, events } = setup({ maxCallDurationMs: 20, scopedContextMs: 60 });
    expect(errorOf(await bridge.call("host/codemode:jobs.write", []))).toMatch(/timed out/);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(events).toEqual([]);
  });

  it("uses journal sequence numbers for refs in a journaled run", async () => {
    const { journal } = memoryJournal();
    const { bridge } = setup({ journal });
    const response = await bridge.call("host/codemode:jobs.createJob", ["build"]);
    expect(response).toMatchObject({ objects: [{ ref: "codemode:jobs#1:0", kind: "Job" }] });
  });

  it("journals an object's state, and replays it without running anything", async () => {
    const memory = memoryJournal();
    const first = setup({ journal: memory.journal });
    await first.bridge.call("host/codemode:jobs.createJob", ["build"]);
    await first.bridge.call("host/codemode:jobs#1:0.start", ["main"]);
    expect(memory.entries[0]?.response).toContain('"build"');

    memory.restart();
    const second = setup({ journal: memory.journal });
    const created = await second.bridge.call("host/codemode:jobs.createJob", ["build"]);
    const started = await second.bridge.call("host/codemode:jobs#1:0.start", ["main"]);
    expect(created).toMatchObject({ objects: [{ ref: "codemode:jobs#1:0", kind: "Job" }] });
    expect(started).toMatchObject({ objects: [{ ref: "codemode:jobs#2:0", kind: "Run" }] });
    expect(JSON.stringify(created)).not.toContain("state");
    expect(second.events).toEqual([]);
  });

  it("rebuilds a replayed object from its state for a live call", async () => {
    const memory = memoryJournal();
    const first = setup({ journal: memory.journal });
    await first.bridge.call("host/codemode:jobs.createJob", ["build"]);
    await first.bridge.call("host/codemode:jobs#1:0.start", ["main"]);

    memory.restart();
    const second = setup({ journal: memory.journal });
    await second.bridge.call("host/codemode:jobs.createJob", ["build"]);
    await second.bridge.call("host/codemode:jobs#1:0.start", ["main"]);
    expect(result(await second.bridge.call("host/codemode:jobs#2:0.wait", []))).toEqual({
      id: "build/main",
      status: "done",
    });
    expect(second.events).toEqual(["wait build/main"]);
  });

  it("runs a method again after an interruption only for the calls its mark lets through", async () => {
    const memory = memoryJournal();
    const first = setup({ journal: memory.journal });
    await first.bridge.call("host/codemode:jobs.createJob", ["build"]);
    await first.bridge.call("host/codemode:jobs#1:0.start", ["main"]);
    // Both refunds began, and neither response was journaled.
    memory.journal.begin("host/codemode:jobs#2:0.refund", [50]);
    memory.journal.begin("host/codemode:jobs#2:0.refund", [500]);

    memory.restart();
    const second = setup({ journal: memory.journal });
    await second.bridge.call("host/codemode:jobs.createJob", ["build"]);
    await second.bridge.call("host/codemode:jobs#1:0.start", ["main"]);
    expect(result(await second.bridge.call("host/codemode:jobs#2:0.refund", [50]))).toBe(
      "refunded",
    );
    expect(errorOf(await second.bridge.call("host/codemode:jobs#2:0.refund", [500]))).toMatch(
      /isn't safe to repeat/,
    );
    expect(second.events).toEqual(["refund build/main 50"]);
  });

  it("won't run an unsafe object method again after an interruption", async () => {
    const memory = memoryJournal();
    const first = setup({ journal: memory.journal });
    await first.bridge.call("host/codemode:jobs.createJob", ["build"]);
    await first.bridge.call("host/codemode:jobs#1:0.start", ["main"]);
    // The charge began but its response was never journaled.
    memory.journal.begin("host/codemode:jobs#2:0.charge", []);

    memory.restart();
    const second = setup({ journal: memory.journal });
    await second.bridge.call("host/codemode:jobs.createJob", ["build"]);
    await second.bridge.call("host/codemode:jobs#1:0.start", ["main"]);
    expect(errorOf(await second.bridge.call("host/codemode:jobs#2:0.charge", []))).toMatch(
      /isn't safe to repeat/,
    );
    expect(second.events).toEqual([]);
  });

  it("refuses callbacks and opaque results in a replayable run", async () => {
    const { bridge } = setup({ journal: memoryJournal().journal });
    expect(errorOf(await bridge.call("host/codemode:jobs.callback", [() => 1]))).toMatch(
      /replayable run/,
    );
    expect(errorOf(await bridge.call("host/codemode:jobs.stream", []))).toMatch(/serializable/);
  });

  it("passes callbacks and opaque results through in a run that doesn't replay", async () => {
    const { bridge } = setup();
    expect(result(await bridge.call("host/codemode:jobs.callback", [() => 1]))).toBe("function");
    expect(result(await bridge.call("host/codemode:jobs.stream", []))).toBeInstanceOf(
      ReadableStream,
    );
  });

  it("tracks live objects that have a disposer, and disposes one when code releases it", async () => {
    const { bridge, events, tracked } = setup();
    await bridge.call("host/codemode:jobs.createJob", ["build"]);
    expect([...tracked.keys()]).toEqual([]);
    await bridge.call("host/codemode:jobs#c1:0.start", ["main"]);
    expect([...tracked.keys()]).toEqual(["object:codemode:jobs#c2:0"]);

    await bridge.release("codemode:jobs#c2:0");
    expect(events).toContain("dispose build/main disposed");
    expect([...tracked.keys()]).toEqual([]);
    expect(errorOf(await bridge.call("host/codemode:jobs#c2:0.wait", []))).toMatch(
      /Unknown codemode object/,
    );
  });

  it("ignores a release for a ref it doesn't know", async () => {
    const { bridge } = setup();
    await expect(bridge.release("codemode:jobs#c7:0")).resolves.toBeUndefined();
  });

  it("takes and returns richer values in a replayable run, live and on replay", async () => {
    const memory = memoryJournal();
    const first = setup({ journal: memory.journal });
    const live = result(await first.bridge.call("host/codemode:jobs.rich", [new Date(10)])) as {
      isDate: boolean;
      next: Date;
      big: bigint;
      bytes: Uint8Array;
      buffer: ArrayBuffer;
    };
    expect(live.isDate).toBe(true);
    expect(live.next).toEqual(new Date(11));
    expect(live.big).toBe(2n ** 70n);
    expect(live.bytes).toEqual(new Uint8Array([1, 2]));
    expect(live.buffer.byteLength).toBe(4);

    memory.restart();
    const second = setup({ journal: memory.journal });
    const replayed = result(
      await second.bridge.call("host/codemode:jobs.rich", [new Date(10)]),
    ) as typeof live;
    expect(replayed.next).toBeInstanceOf(Date);
    expect(replayed.next.getTime()).toBe(11);
    expect(replayed.big).toBe(2n ** 70n);
    expect(replayed.buffer).toBeInstanceOf(ArrayBuffer);
    expect(second.events).toEqual([]);
  });

  it("keeps an object's richer state across replay and revival", async () => {
    const memory = memoryJournal();
    const first = setup({ journal: memory.journal });
    await first.bridge.call("host/codemode:jobs.timer", []);

    memory.restart();
    const second = setup({ journal: memory.journal });
    const created = await second.bridge.call("host/codemode:jobs.timer", []);
    const ref = "objects" in created ? created.objects?.[0]?.ref : undefined;
    expect(result(await second.bridge.call(`host/${ref}.when`, []))).toEqual({
      isDate: true,
      ms: 42,
    });
  });

  it("carries an error's name and properties, live and on replay", async () => {
    const memory = memoryJournal();
    const first = setup({ journal: memory.journal });
    const live = await first.bridge.call("host/codemode:jobs.failRich", []);
    expect(live).toMatchObject({
      error: {
        message: "too far",
        code: "EFAR",
        name: "RangeError",
        props: { code: "EFAR", details: { limit: 3 }, at: new Date(7) },
      },
    });

    memory.restart();
    const second = setup({ journal: memory.journal });
    const replayed = await second.bridge.call("host/codemode:jobs.failRich", []);
    expect(replayed).toMatchObject({
      error: { name: "RangeError", props: { details: { limit: 3 } } },
    });
    const at = "error" in replayed ? (replayed.error.props as { at: unknown }).at : undefined;
    expect(at).toBeInstanceOf(Date);
  });

  it("carries a declared error class and its props, live and on replay", async () => {
    const memory = memoryJournal();
    const first = setup({ journal: memory.journal });
    const live = await first.bridge.call("host/codemode:jobs.failTool", []);
    expect(live).toEqual({
      error: {
        message: "github.create_issue: owner is required",
        code: "failed",
        class: "ToolError",
        props: { code: "failed", actionId: new Date(3) },
      },
      at: 0,
      ordinal: 1,
    });

    memory.restart();
    const second = setup({ journal: memory.journal });
    const replayed = await second.bridge.call("host/codemode:jobs.failTool", []);
    expect(replayed).toMatchObject({ error: { class: "ToolError", props: { code: "failed" } } });
  });

  it("carries only a declared class's declared props, from any host module", async () => {
    const decorate = (error: Error) =>
      Object.assign(error, { request: { headers: { authorization: "Bearer secret" } } });
    const definition = codemodeModuleDefinition(
      createCodemodeModule().module({
        fail: async () => {
          throw decorate(new ToolError("refused", { code: "denied" }));
        },
      }),
    );
    if (definition === undefined) throw new Error("not a codemode module");
    const bridge = new WorkspaceRuntimeBridge(
      { access: "read-write" } as WorkspaceRuntimeCapability,
      {
        codemodeModules: new Map([["codemode:agent", { definition, connection: new Map() }]]),
        hostModules: new Map([
          [
            "codemode:plain",
            {
              fail: async () => {
                throw decorate(new ToolError("refused", { code: "denied" }));
              },
            },
          ],
        ]),
      },
    );
    const refused = {
      error: { message: "refused", code: "denied", class: "ToolError", props: { code: "denied" } },
    };
    expect(await bridge.call("host/codemode:agent.fail", [])).toEqual(refused);
    expect(await bridge.call("host/codemode:plain.fail", [])).toEqual(refused);
  });

  it("carries an undeclared error as before, own name and all", async () => {
    const { bridge } = setup();
    expect(await bridge.call("host/codemode:jobs.failNamed", [])).toEqual({
      error: { message: "named", code: "failed", props: { name: "ToolError", code: "failed" } },
    });
  });

  it("carries a declared error class from a host module that isn't a codemode module", async () => {
    const bridge = new WorkspaceRuntimeBridge(
      { access: "read-write" } as WorkspaceRuntimeCapability,
      {
        hostModules: new Map([
          [
            "codemode:plain",
            {
              failTool: async () => {
                throw new ToolError("refused", { code: "denied" });
              },
              failRange: async () => {
                throw Object.assign(new RangeError("too far"), { code: "EFAR", extra: 1 });
              },
            },
          ],
        ]),
      },
    );
    expect(await bridge.call("host/codemode:plain.failTool", [])).toEqual({
      error: { message: "refused", code: "denied", class: "ToolError", props: { code: "denied" } },
    });
    // Its other errors keep only their message, code and path, as before.
    expect(await bridge.call("host/codemode:plain.failRange", [])).toEqual({
      error: { message: "too far", code: "EFAR" },
    });
  });

  it("doesn't call an exported error class as a host function", async () => {
    const definition = codemodeModuleDefinition(
      createCodemodeModule().module({ go: async () => null, ToolError }),
    );
    if (definition === undefined) throw new Error("not a codemode module");
    const bridge = new WorkspaceRuntimeBridge(
      { access: "read-write" } as WorkspaceRuntimeCapability,
      {
        codemodeModules: new Map([["codemode:agent", { definition, connection: new Map() }]]),
      },
    );
    expect(errorOf(await bridge.call("host/codemode:agent.ToolError", ["x"]))).toBe(
      'Unknown Workspace host module call "host/codemode:agent.ToolError".',
    );
  });

  it("counts a plain result in a replayable run as a plain host module would", async () => {
    const memory = memoryJournal();
    const maxPayloadBytes = 64 * 1024;
    const { bridge } = setup({ journal: memory.journal, maxPayloadBytes });
    expect(result(await bridge.call("host/codemode:jobs.deep", []))).toEqual(nest(130));
    expect(result(await bridge.call("host/codemode:jobs.quotes", []))).toBe('"'.repeat(40_000));

    memory.restart();
    const replay = setup({ journal: memory.journal, maxPayloadBytes });
    expect(result(await replay.bridge.call("host/codemode:jobs.deep", []))).toEqual(nest(130));
    expect(result(await replay.bridge.call("host/codemode:jobs.quotes", []))).toBe(
      '"'.repeat(40_000),
    );
  });

  it("counts a replayed result as its first attempt did", async () => {
    const memory = memoryJournal();
    const limits = { maxPayloadBytes: 64 * 1024, maxTotalResponseBytes: 64 * 1024 };
    const { bridge } = setup({ journal: memory.journal, ...limits });
    result(await bridge.call("host/codemode:jobs.mixed", []));
    result(await bridge.call("host/codemode:jobs.quotes", []));

    memory.restart();
    const replay = setup({ journal: memory.journal, ...limits });
    result(await replay.bridge.call("host/codemode:jobs.mixed", []));
    result(await replay.bridge.call("host/codemode:jobs.quotes", []));
    // About 60 KiB of the 64 KiB budget is spent, as on the first attempt,
    // so a small new call still fits.
    expect(result(await replay.bridge.call("host/codemode:jobs.idle", []))).toBe("idle");
  });

  it("refuses a rich value too deep for the journal as a call error", async () => {
    const memory = memoryJournal();
    const { bridge } = setup({ journal: memory.journal, maxPayloadBytes: 64 * 1024 });
    expect(errorOf(await bridge.call("host/codemode:jobs.deepRich", []))).toMatch(
      /maximum allowed depth/,
    );
    expect(errorOf(await bridge.call("host/codemode:jobs.echo", [nest(130, new Date(1))]))).toMatch(
      /maximum allowed depth/,
    );
  });

  it("still refuses a value no journal can keep in a replayable run", async () => {
    const { bridge } = setup({ journal: memoryJournal().journal });
    expect(errorOf(await bridge.call("host/codemode:jobs.rich", [new ReadableStream()]))).toMatch(
      /replayable run/,
    );
  });

  it("refuses a URL in a replayable run, since Workers RPC can't carry it", async () => {
    const { bridge } = setup({ journal: memoryJournal().journal });
    expect(errorOf(await bridge.call("host/codemode:jobs.url", []))).toMatch(
      /must be serializable/,
    );
  });

  describe.each(Object.keys(COLLECTIONS))("given %s in a replayable run", (name) => {
    it("refuses it as a result", async () => {
      const memory = memoryJournal();
      const { bridge } = setup({ journal: memory.journal });
      expect(errorOf(await bridge.call("host/codemode:jobs.collection", [name]))).toBe(
        "Host module values in a replayable run must be serializable. Streams, callbacks and live stubs only work in runs that don't replay.",
      );
    });

    it("refuses it as an argument", async () => {
      const { bridge } = setup({ journal: memoryJournal().journal });
      expect(errorOf(await bridge.call("host/codemode:jobs.echo", [COLLECTIONS[name]?.()]))).toBe(
        "Callbacks, streams and stubs can't be passed to a host module in a replayable run.",
      );
    });

    it("refuses it as object state, saying what it is", async () => {
      const { bridge } = setup({ journal: memoryJournal().journal });
      expect(errorOf(await bridge.call("host/codemode:jobs.collectionState", [name]))).toMatch(
        /^Codemode object "Timer"'s state must be serializable: Cannot serialize value: (\[object (Map|Set)\]|\/a\+b\/gi)$/,
      );
    });
  });

  it("leaves a Map, Set or RegExp out of a thrown error's fields", async () => {
    const { bridge } = setup({ journal: memoryJournal().journal });
    expect(await bridge.call("host/codemode:jobs.failCollection", [])).toMatchObject({
      error: { message: "too far", name: "RangeError", props: { limit: 3 } },
    });
    const response = await bridge.call("host/codemode:jobs.failCollection", []);
    expect("error" in response && Object.keys(response.error.props ?? {})).toEqual(["limit"]);
  });

  it("refuses object state the journal can't keep", async () => {
    const { bridge } = setup();
    expect(errorOf(await bridge.call("host/codemode:jobs.urlState", []))).toMatch(
      /"Timer"'s state must be serializable/,
    );
  });
});
