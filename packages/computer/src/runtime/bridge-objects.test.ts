/**
 * Codemode objects a module exports, and objects that answer any key with a fallback, through
 * the bridge. Each runs in a run that doesn't replay and in one that does, with a journal that
 * answers a second attempt from the first.
 */
import { describe, expect, it, vi } from "vitest";

import { decodeValue, encodeValue } from "../backends/codemode/journal";

import {
  type BridgeJournal,
  type BridgeResponse,
  codemodeExports,
  exportedObjectStates,
  WorkspaceRuntimeBridge,
} from "./bridge";
import type { WorkspaceRuntimeCapability } from "./capability";
import {
  callable,
  type CodemodeModule,
  codemodeModuleDefinition,
  createCodemodeModule,
  fallback,
  field,
  iterable,
  type WorkspaceModuleScopeEnd,
} from "./codemode-module";
import { unsafeToRepeat } from "./replay-safety";
import type { WorkspaceModuleCallContext } from "./types";

const OBJECT_MARKER = "\u0000codemode";

// As in bridge-codemode.test.ts: entries found by name and arguments, a restart replays them.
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
    restart() {
      consumed = new Set();
    },
  };
}

// A tools module like an MCP host's: one exported Server per server, with a field, a method,
// and a fallback that answers any tool name.
function toolsModule(servers: readonly string[] = ["github"]) {
  const events: string[] = [];
  const tools = createCodemodeModule();
  const Server = tools.define("Server", ({ name }: { name: string }) => ({
    name: field(name),
    ping: async () => {
      events.push(`ping ${name}`);
      return `pong ${name}`;
    },
    [fallback]: (tool: string) => async (args: readonly unknown[]) => {
      events.push(`${name}.${tool}`);
      return { tool, args: [...args] };
    },
  }));
  const Plain = tools.define("Plain", ({ id }: { id: string }) => ({
    go: async () => `go ${id}`,
  }));
  const module = tools.module({
    ...Object.fromEntries(servers.map((name) => [name, Server({ name })])),
    plain: Plain({ id: "p" }),
    help: async () => "help",
  });
  return { events, module };
}

function setup(
  module: CodemodeModule,
  options: { journal?: BridgeJournal; maxCalls?: number; maxCallDurationMs?: number } = {},
) {
  const definition = codemodeModuleDefinition(module);
  if (definition === undefined) throw new Error("not a codemode module");
  const exports = codemodeExports("codemode:tools", definition);
  const bridge = new WorkspaceRuntimeBridge(
    { access: "read-write" } as WorkspaceRuntimeCapability,
    {
      codemodeModules: new Map([
        ["codemode:tools", { definition, connection: new Map<string, unknown>(), exports }],
      ]),
      execution: { id: "exec-1", metadata: {} },
      ...options,
    },
  );
  return { bridge, exports };
}

function result(response: BridgeResponse) {
  if ("error" in response) throw new Error(`call failed: ${response.error.message}`);
  return response.result;
}

function errorOf(response: BridgeResponse) {
  return "error" in response ? response.error.message : undefined;
}

describe("WorkspaceRuntimeBridge exported objects", () => {
  it("describes each exported object with a ref that never comes from a call", () => {
    const { exports } = setup(toolsModule().module);
    expect(exports.get("github")).toEqual([
      {
        ref: "codemode:tools#export-github:0",
        kind: "Server",
        state: { name: "github" },
        fields: { name: "github" },
        fallback: "method",
        methods: ["ping"],
      },
    ]);
    expect(exports.get("plain")).toEqual([
      { ref: "codemode:tools#export-plain:0", kind: "Plain", state: { id: "p" } },
    ]);
    expect(exports.has("help")).toBe(false);
  });

  it("gives an exported object the same ref and descriptor on every backend", () => {
    const first = setup(toolsModule().module).exports;
    const second = setup(toolsModule().module).exports;
    expect(second).toEqual(first);
  });

  it("calls an exported object's methods without code having been given it by a call", async () => {
    const { events, module } = toolsModule();
    const { bridge } = setup(module);
    expect(result(await bridge.call("host/codemode:tools#export-github:0.ping", []))).toBe(
      "pong github",
    );
    expect(result(await bridge.call("host/codemode:tools#export-plain:0.go", []))).toBe("go p");
    expect(events).toEqual(["ping github"]);
  });

  it("starts every run with an exported object's state as the backend described it", async () => {
    const tools = createCodemodeModule();
    const Counter = tools.define("Counter", (state: { count: number }) => ({
      bump: async () => ++state.count,
    }));
    const definition = codemodeModuleDefinition(tools.module({ counter: Counter({ count: 0 }) }));
    if (definition === undefined) throw new Error("not a codemode module");
    // One backend's modules, shared by each run's bridge.
    const codemodeModules = new Map([
      [
        "codemode:tools",
        {
          definition,
          connection: new Map<string, unknown>(),
          exports: codemodeExports("codemode:tools", definition),
        },
      ],
    ]);
    const run = (id: string) =>
      new WorkspaceRuntimeBridge({ access: "read-write" } as WorkspaceRuntimeCapability, {
        codemodeModules,
        execution: { id, metadata: {} },
      });
    const bump = "host/codemode:tools#export-counter:0.bump";

    const first = run("exec-1");
    expect(result(await first.call(bump, []))).toBe(1);
    expect(result(await first.call(bump, []))).toBe(2);
    expect(result(await run("exec-2").call(bump, []))).toBe(1);
  });

  it("keeps an exported object when code disposes it", async () => {
    const { bridge } = setup(toolsModule().module);
    await bridge.release("codemode:tools#export-github:0");
    expect(result(await bridge.call("host/codemode:tools#export-github:0.ping", []))).toBe(
      "pong github",
    );
  });

  it("answers a replayed call on an exported object from the journal", async () => {
    const { events, module } = toolsModule();
    const memory = memoryJournal();
    const first = setup(module, { journal: memory.journal }).bridge;
    expect(result(await first.call("host/codemode:tools#export-github:0.ping", []))).toBe(
      "pong github",
    );
    memory.restart();
    const second = setup(module, { journal: memory.journal }).bridge;
    expect(result(await second.call("host/codemode:tools#export-github:0.ping", []))).toBe(
      "pong github",
    );
    expect(events).toEqual(["ping github"]);
  });

  it("refuses a live call on an export a later deploy dropped", async () => {
    const memory = memoryJournal();
    const before = setup(toolsModule(["github", "slack"]).module, { journal: memory.journal });
    result(await before.bridge.call("host/codemode:tools#export-slack:0.ping", []));
    memory.restart();
    const after = setup(toolsModule(["github"]).module, { journal: memory.journal });
    // Replayed from the journal, as any answered call is.
    expect(result(await after.bridge.call("host/codemode:tools#export-slack:0.ping", []))).toBe(
      "pong slack",
    );
    // A new call has nothing to rebuild the object from.
    expect(errorOf(await after.bridge.call("host/codemode:tools#export-slack:0.ping", []))).toBe(
      'Unknown codemode object "codemode:tools#export-slack:0".',
    );
  });
});

describe("WorkspaceRuntimeBridge fallback members", () => {
  it("answers any key with the fallback, the key first in the arguments", async () => {
    const { events, module } = toolsModule();
    const { bridge } = setup(module);
    for (const tool of ["list_issues", "list-issues", "files.read"]) {
      expect(
        result(await bridge.call("host/codemode:tools#export-github:0.@any:", [tool, { a: 1 }])),
      ).toEqual({ tool, args: [{ a: 1 }] });
    }
    expect(events).toEqual(["github.list_issues", "github.list-issues", "github.files.read"]);
  });

  it("answers a replayed fallback call from the journal", async () => {
    const { events, module } = toolsModule();
    const memory = memoryJournal();
    const first = setup(module, { journal: memory.journal }).bridge;
    result(await first.call("host/codemode:tools#export-github:0.@any:", ["list_issues", 1]));
    memory.restart();
    const second = setup(module, { journal: memory.journal }).bridge;
    expect(
      result(await second.call("host/codemode:tools#export-github:0.@any:", ["list_issues", 1])),
    ).toEqual({ tool: "list_issues", args: [1] });
    expect(events).toEqual(["github.list_issues"]);
  });

  it("asks the fallback for its shape once per object, not on every call", async () => {
    const asked: string[] = [];
    const tools = createCodemodeModule();
    const Server = tools.define("Server", () => ({
      [fallback]: (tool: string) => {
        asked.push(tool);
        return async () => tool;
      },
    }));
    const { bridge } = setup(tools.module({ server: Server({}) }));
    const describing = asked.length;
    for (const tool of ["a", "b", "c"]) {
      expect(result(await bridge.call("host/codemode:tools#export-server:0.@any:", [tool]))).toBe(
        tool,
      );
    }
    // The object the bridge rebuilt is asked once for its shape, then once a call for its key.
    expect(asked.slice(describing)).toEqual(["fallback", "a", "b", "c"]);
  });

  it("hands the fallback any key code writes, as a plain string", async () => {
    const { events, module } = toolsModule();
    const { bridge } = setup(module);
    const keys = ["__proto__", "hasOwnProperty", "toString", "@iter:pages", "constructor", ""];
    for (const tool of keys) {
      expect(
        result(await bridge.call("host/codemode:tools#export-github:0.@any:", [tool])),
      ).toEqual({ tool, args: [] });
    }
    expect(events).toEqual(keys.map((tool) => `github.${tool}`));
  });

  it("refuses a fallback call without a key", async () => {
    const { bridge } = setup(toolsModule().module);
    expect(errorOf(await bridge.call("host/codemode:tools#export-github:0.@any:", []))).toMatch(
      /takes a key/,
    );
  });

  it("refuses a fallback call on an object without one", async () => {
    const { bridge } = setup(toolsModule().module);
    expect(errorOf(await bridge.call("host/codemode:tools#export-plain:0.@any:", ["go"]))).toMatch(
      /has no fallback/,
    );
  });

  it("refuses a key whose member isn't the shape the fallback promised", async () => {
    const tools = createCodemodeModule();
    const Odd = tools.define("Odd", () => ({
      [fallback]: (key: string) =>
        key === "odd" ? (field(1) as never) : async () => `called ${key}`,
    }));
    const { bridge } = setup(tools.module({ odd: Odd({}) }));
    expect(result(await bridge.call("host/codemode:tools#export-odd:0.@any:", ["even"]))).toBe(
      "called even",
    );
    expect(errorOf(await bridge.call("host/codemode:tools#export-odd:0.@any:", ["odd"]))).toMatch(
      /fallback answered "odd" with a different shape/,
    );
  });

  it("describes an object a call returns with its fallback", async () => {
    const tools = createCodemodeModule();
    const Server = tools.define("Server", ({ name }: { name: string }) => ({
      [fallback]: () => async () => name,
    }));
    const { bridge } = setup(
      tools.module({ connect: async ([name]) => Server({ name: String(name) }) }),
    );
    const response = await bridge.call("host/codemode:tools.connect", ["linear"]);
    expect(result(response)).toEqual({ [OBJECT_MARKER]: 0 });
    expect(response).toMatchObject({
      objects: [{ ref: "codemode:tools#c1:0", kind: "Server", fallback: "method", methods: [] }],
    });
    expect(result(await bridge.call("host/codemode:tools#c1:0.@any:", ["anything"]))).toBe(
      "linear",
    );
  });

  it("describes an object without a fallback exactly as before", async () => {
    const tools = createCodemodeModule();
    const Job = tools.define("Job", ({ id }: { id: string }) => ({
      id: field(id),
      start: async () => null,
    }));
    const { bridge } = setup(tools.module({ make: async () => Job({ id: "j" }) }));
    const response = await bridge.call("host/codemode:tools.make", []);
    expect(response).toEqual({
      result: { [OBJECT_MARKER]: 0 },
      objects: [{ ref: "codemode:tools#c1:0", kind: "Job", fields: { id: "j" } }],
    });
  });

  it("refuses a fallback that doesn't answer with a method", () => {
    const tools = createCodemodeModule();
    const Bad = tools.define("Bad", () => ({ [fallback]: () => "nope" as never }));
    expect(() => setup(tools.module({ bad: Bad({}) }))).toThrow(
      /fallback must answer with a method/,
    );
  });
});

// A Server whose `$` field is a Client, an object of its own, as an MCP host's might be.
function nestedModule() {
  const events: string[] = [];
  const tools = createCodemodeModule();
  const Client = tools.define("Client", ({ name }: { name: string }) => ({
    server: field(name),
    describe: async ([tool]: readonly unknown[]) => {
      events.push(`describe ${name} ${String(tool)}`);
      return `${name}.${String(tool)}`;
    },
  }));
  const Server = tools.define("Server", ({ name }: { name: string }) => ({
    $: field(Client({ name })),
    nested: field({ clients: [Client({ name: `${name}-a` })] }),
  }));
  const module = tools.module({
    github: Server({ name: "github" }),
    connect: async ([name]) => Server({ name: String(name) }),
  });
  return { events, module };
}

describe("WorkspaceRuntimeBridge objects in fields", () => {
  it("names an exported object's field objects by where they sit in its fields", () => {
    const { exports } = setup(nestedModule().module);
    expect(exports.get("github")).toEqual([
      {
        ref: "codemode:tools#export-github:0",
        kind: "Server",
        state: { name: "github" },
        fields: { $: { [OBJECT_MARKER]: 1 }, nested: { clients: [{ [OBJECT_MARKER]: 2 }] } },
      },
      {
        ref: "codemode:tools#export-github:0/$",
        kind: "Client",
        state: { name: "github" },
        fields: { server: "github" },
      },
      {
        ref: "codemode:tools#export-github:0/nested/clients/0",
        kind: "Client",
        state: { name: "github-a" },
        fields: { server: "github-a" },
      },
    ]);
  });

  it("calls an object in an exported object's field", async () => {
    const { events, module } = nestedModule();
    const { bridge } = setup(module);
    expect(
      result(await bridge.call("host/codemode:tools#export-github:0/$.describe", ["list"])),
    ).toBe("github.list");
    expect(events).toEqual(["describe github list"]);
  });

  it("keeps a field object's ref when a later deploy adds a field before it", async () => {
    const tools = (version: 1 | 2) => {
      const module = createCodemodeModule();
      const Client = module.define("Client", ({ name }: { name: string }) => ({
        describe: async () => `client of ${name}`,
      }));
      const Resources = module.define("Resources", ({ name }: { name: string }) => ({
        describe: async () => `resources of ${name}`,
      }));
      const Server = module.define("Server", ({ name }: { name: string }) =>
        version === 1
          ? { $: field(Client({ name })) }
          : { resources: field(Resources({ name })), $: field(Client({ name })) },
      );
      return module.module({ github: Server({ name: "github" }) });
    };
    const before = setup(tools(1)).exports.get("github")?.[1]?.ref;
    const { bridge } = setup(tools(2));
    expect(result(await bridge.call(`host/${String(before)}.describe`, []))).toBe(
      "client of github",
    );
  });

  it("escapes field keys a ref can't hold", () => {
    const tools = createCodemodeModule();
    const Client = tools.define("Client", () => ({ go: async () => null }));
    const Server = tools.define("Server", () => ({
      odd: field({ "a.b/c d": Client({}), "ü~": [Client({})] }),
    }));
    const { exports } = setup(tools.module({ server: Server({}) }));
    expect(exports.get("server")?.map((object) => object.ref)).toEqual([
      "codemode:tools#export-server:0",
      "codemode:tools#export-server:0/odd/a%2Eb%2Fc%20d",
      "codemode:tools#export-server:0/odd/%C3%BC%7E/0",
    ]);
  });

  it("rebuilds exported objects from the state a run started with, when it's given", async () => {
    const tools = (name: string) => {
      const module = createCodemodeModule();
      const Server = module.define("Server", (state: { name: string }) => ({
        whoami: async () => state.name,
      }));
      return module.module({ github: Server({ name }) });
    };
    const started = setup(tools("started")).exports;
    const definition = codemodeModuleDefinition(tools("now"));
    if (definition === undefined) throw new Error("not a codemode module");
    const bridge = new WorkspaceRuntimeBridge(
      { access: "read-write" } as WorkspaceRuntimeCapability,
      {
        codemodeModules: new Map([
          [
            "codemode:tools",
            {
              definition,
              connection: new Map<string, unknown>(),
              exports: codemodeExports("codemode:tools", definition),
            },
          ],
        ]),
        exportedObjects: exportedObjectStates(new Map([["codemode:tools", started]])),
      },
    );
    expect(result(await bridge.call("host/codemode:tools#export-github:0.whoami", []))).toBe(
      "started",
    );
    // An exported object stays one code can't release.
    await bridge.release("codemode:tools#export-github:0");
    expect(result(await bridge.call("host/codemode:tools#export-github:0.whoami", []))).toBe(
      "started",
    );
  });

  it("refuses an exported object whose field object has a disposer", () => {
    const tools = createCodemodeModule();
    const Session = tools.define("Session", () => ({
      go: async () => null,
      [Symbol.dispose]: () => undefined,
    }));
    const Server = tools.define("Server", () => ({ session: field(Session({})) }));
    expect(() => setup(tools.module({ server: Server({}) }))).toThrow(
      /"session" can't have a disposer/,
    );
  });

  it("lists a returned object's field objects beside it", async () => {
    const { bridge } = setup(nestedModule().module);
    const response = await bridge.call("host/codemode:tools.connect", ["linear"]);
    expect(result(response)).toEqual({ [OBJECT_MARKER]: 0 });
    expect(response).toMatchObject({
      objects: [
        { ref: "codemode:tools#c1:0", kind: "Server", fields: { $: { [OBJECT_MARKER]: 1 } } },
        { ref: "codemode:tools#c1:1", kind: "Client", fields: { server: "linear" } },
        { ref: "codemode:tools#c1:2", kind: "Client", fields: { server: "linear-a" } },
      ],
    });
    expect(result(await bridge.call("host/codemode:tools#c1:1.describe", ["x"]))).toBe("linear.x");
  });

  it("rebuilds a field's object from its state after a restart", async () => {
    const { events, module } = nestedModule();
    const memory = memoryJournal();
    const first = setup(module, { journal: memory.journal }).bridge;
    const ref = (
      (await first.call("host/codemode:tools.connect", ["linear"])) as {
        objects: Array<{ ref: string }>;
      }
    ).objects[1]?.ref;
    memory.restart();
    const second = setup(module, { journal: memory.journal }).bridge;
    await second.call("host/codemode:tools.connect", ["linear"]);
    expect(result(await second.call(`host/${String(ref)}.describe`, ["y"]))).toBe("linear.y");
    expect(events).toEqual(["describe linear y"]);
  });

  it("refuses an object whose fields lead back to it", async () => {
    const tools = createCodemodeModule();
    const Node = tools.define("Node", () => ({ next: field(null) }));
    const loop = Node({});
    (loop as Record<string, unknown>).next = field(loop);
    const { bridge } = setup(tools.module({ loop: async () => loop }));
    expect(errorOf(await bridge.call("host/codemode:tools.loop", []))).toMatch(/acyclic/);
  });

  it("refuses a field holding an object from another module", async () => {
    const other = createCodemodeModule();
    const Foreign = other.define("Foreign", () => ({ go: async () => null }));
    const tools = createCodemodeModule();
    const Holder = tools.define("Holder", () => ({ foreign: field(Foreign({})) }));
    const { bridge } = setup(tools.module({ hold: async () => Holder({}) }));
    expect(errorOf(await bridge.call("host/codemode:tools.hold", []))).toMatch(
      /object from another module/,
    );
  });
});

// Resources whose `list` pages by default and has `all`, and a Server whose fallback answers
// every tool with a callable that has `raw` and `all`.
function callableModule() {
  const events: string[] = [];
  const tools = createCodemodeModule();
  const Resources = tools.define("Resources", () => ({
    list: callable(
      async ([params]) => {
        events.push("list");
        return { page: params ?? null };
      },
      {
        all: async () => {
          events.push("list.all");
          return ["every"];
        },
      },
    ),
    plain: field(1),
  }));
  const Server = tools.define("Server", ({ name }: { name: string }) => ({
    [fallback]: (tool: string) =>
      callable(
        async (args) => {
          events.push(`${name}.${tool}`);
          return { call: tool, args: [...args] };
        },
        {
          raw: async (args) => ({ raw: tool, args: [...args] }),
          all: async (args) => {
            events.push(`${name}.${tool}.all`);
            return { all: tool, args: [...args] };
          },
        },
      ),
  }));
  const module = tools.module({ resources: Resources({}), github: Server({ name: "github" }) });
  return { events, module };
}

describe("WorkspaceRuntimeBridge callable members", () => {
  it("describes a callable member and a callable fallback with their methods", () => {
    const { exports } = setup(callableModule().module);
    expect(exports.get("resources")?.[0]).toMatchObject({
      members: { list: { kind: "callable", members: { all: "method" } } },
      fields: { plain: 1 },
    });
    expect(exports.get("github")?.[0]).toMatchObject({
      fallback: { kind: "callable", members: { raw: "method", all: "method" } },
      methods: [],
    });
  });

  it("calls a callable member, and its methods by path", async () => {
    const { events, module } = callableModule();
    const { bridge } = setup(module);
    const ref = "host/codemode:tools#export-resources:0";
    expect(result(await bridge.call(`${ref}.@call:list`, [{ cursor: "a" }]))).toEqual({
      page: { cursor: "a" },
    });
    expect(result(await bridge.call(`${ref}.@call:list/all`, []))).toEqual(["every"]);
    expect(events).toEqual(["list", "list.all"]);
  });

  it("calls a fallback's callable, and its methods, with the key first", async () => {
    const { module } = callableModule();
    const { bridge } = setup(module);
    const ref = "host/codemode:tools#export-github:0";
    expect(result(await bridge.call(`${ref}.@any:`, ["list_issues", 1]))).toEqual({
      call: "list_issues",
      args: [1],
    });
    expect(result(await bridge.call(`${ref}.@any:raw`, ["files.read", 2]))).toEqual({
      raw: "files.read",
      args: [2],
    });
    expect(result(await bridge.call(`${ref}.@any:all`, ["list_issues", 3]))).toEqual({
      all: "list_issues",
      args: [3],
    });
  });

  it("refuses a method a callable doesn't have", async () => {
    const { bridge } = setup(callableModule().module);
    expect(
      errorOf(await bridge.call("host/codemode:tools#export-resources:0.@call:list/nope", [])),
    ).toMatch(/Unknown Workspace host module call/);
    expect(
      errorOf(await bridge.call("host/codemode:tools#export-github:0.@any:nope", ["x"])),
    ).toMatch(/Unknown Workspace host module call/);
  });

  it("refuses @call on a member that isn't callable", async () => {
    const { bridge } = setup(callableModule().module);
    expect(
      errorOf(await bridge.call("host/codemode:tools#export-resources:0.@call:plain", [])),
    ).toMatch(/has no callable member "plain"/);
  });

  it("answers a replayed callable call from the journal", async () => {
    const { events, module } = callableModule();
    const memory = memoryJournal();
    const first = setup(module, { journal: memory.journal }).bridge;
    await first.call("host/codemode:tools#export-github:0.@any:all", ["list_issues", 1]);
    memory.restart();
    const second = setup(module, { journal: memory.journal }).bridge;
    expect(
      result(await second.call("host/codemode:tools#export-github:0.@any:all", ["list_issues", 1])),
    ).toEqual({ all: "list_issues", args: [1] });
    expect(events).toEqual(["github.list_issues.all"]);
  });

  it("refuses a key whose callable has other methods than the fallback promised", async () => {
    const tools = createCodemodeModule();
    const Odd = tools.define("Odd", () => ({
      [fallback]: (key: string) =>
        key === "odd"
          ? callable(async () => "odd")
          : callable(async () => "even", { all: async () => [] }),
    }));
    const { bridge } = setup(tools.module({ odd: Odd({}) }));
    expect(result(await bridge.call("host/codemode:tools#export-odd:0.@any:", ["even"]))).toBe(
      "even",
    );
    expect(errorOf(await bridge.call("host/codemode:tools#export-odd:0.@any:", ["odd"]))).toMatch(
      /different shape/,
    );
  });
});

// A Server whose fallback answers each tool with a callable whose `pages` reads three pages, one
// a call, and a Feed whose `items` iterates on its own. Every page read and close is recorded.
function pagesModule(options: { slowMs?: number } = {}) {
  const events: string[] = [];
  const tools = createCodemodeModule();
  const pages = (tool: string) =>
    iterable<{ cursor: number; size: number }, { cursor: number; items: string[] }>({
      start: ([args]) => ({
        cursor: 0,
        size: Number((args as { size?: number } | null)?.size ?? 2),
      }),
      next: async (state) => {
        if (options.slowMs !== undefined) await new Promise((r) => setTimeout(r, options.slowMs));
        if (state.cursor >= 3) return { done: true };
        events.push(`read ${tool} ${state.cursor}`);
        const items = Array.from({ length: state.size }, (_, i) => `${tool}-${state.cursor}-${i}`);
        return {
          value: { cursor: state.cursor, items },
          state: { ...state, cursor: state.cursor + 1 },
        };
      },
      close: async (state) => {
        events.push(`close ${tool} ${state.cursor}`);
      },
    });
  const Server = tools.define("Server", () => ({
    [fallback]: (tool: string) => callable(async () => `called ${tool}`, { pages: pages(tool) }),
  }));
  const Feed = tools.define("Feed", () => ({ items: pages("feed") }));
  const module = tools.module({ github: Server({}), feed: Feed({}) });
  return { events, module };
}

const GITHUB = "host/codemode:tools#export-github:0";

async function startPages(bridge: WorkspaceRuntimeBridge, tool = "list_issues") {
  const started = result(await bridge.call(`${GITHUB}.@iter:*/pages`, [tool, { size: 1 }])) as {
    iterator: string;
  };
  return started.iterator;
}

describe("WorkspaceRuntimeBridge value iterators", () => {
  it("describes iterators beside methods, in members, callables and fallbacks", () => {
    const { exports } = setup(pagesModule().module);
    expect(exports.get("github")?.[0]).toMatchObject({
      fallback: { kind: "callable", members: { pages: "iterator" } },
    });
    expect(exports.get("feed")?.[0]).toMatchObject({ members: { items: "iterator" } });
  });

  it("starts an iterator, then answers each next with a value, keeping its state", async () => {
    const { events, module } = pagesModule();
    const memory = memoryJournal();
    const { bridge } = setup(module, { journal: memory.journal });
    const started = await bridge.call(`${GITHUB}.@iter:*/pages`, ["list_issues", { size: 1 }]);
    // The isolate gets the id, and only the journal the state, as it does an object's.
    expect(started).toEqual({
      result: { iterator: "codemode:tools#export-github:0~1" },
      at: 0,
      ordinal: 1,
    });
    const id = (result(started) as { iterator: string }).iterator;
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push(await bridge.call(`${GITHUB}.@next:*/pages`, [id]));
    expect(answers.map(result)).toEqual([
      { value: { cursor: 0, items: ["list_issues-0-0"] } },
      { value: { cursor: 1, items: ["list_issues-1-0"] } },
      { value: { cursor: 2, items: ["list_issues-2-0"] } },
      { done: true },
    ]);
    expect(answers.some((answer) => "state" in answer)).toBe(false);
    expect(
      memory.entries.map(
        (entry) => (decodeValue(String(entry.response)) as { state?: unknown }).state,
      ),
    ).toEqual([
      { cursor: 0, size: 1 },
      { cursor: 1, size: 1 },
      { cursor: 2, size: 1 },
      { cursor: 3, size: 1 },
      undefined,
    ]);
    expect(events).toEqual(["read list_issues 0", "read list_issues 1", "read list_issues 2"]);
  });

  it("iterates a member that is an iterator itself", async () => {
    const { bridge } = setup(pagesModule().module);
    const feed = "host/codemode:tools#export-feed:0";
    const { iterator: id } = result(await bridge.call(`${feed}.@iter:items`, [])) as {
      iterator: string;
    };
    expect(result(await bridge.call(`${feed}.@next:items`, [id]))).toMatchObject({
      value: { cursor: 0, items: ["feed-0-0", "feed-0-1"] },
    });
  });

  it("starts no scoped context for an iterator step that doesn't read one", async () => {
    const tools = createCodemodeModule();
    tools.context("session", () => ({}), { scoped: true });
    const Feed = tools.define("Feed", () => ({
      items: iterable<number, number>({
        start: () => 0,
        next: async (at) => (at >= 1 ? { done: true } : { value: at, state: at + 1 }),
      }),
    }));
    const definition = codemodeModuleDefinition(tools.module({ feed: Feed({}) }));
    if (definition === undefined) throw new Error("not a codemode module");
    const scopedContext = vi.fn<
      (specifier: string, name: string, signal: AbortSignal) => Promise<unknown>
    >(async () => ({}));
    const bridge = new WorkspaceRuntimeBridge(
      { access: "read-write" } as WorkspaceRuntimeCapability,
      {
        codemodeModules: new Map([
          [
            "codemode:tools",
            {
              definition,
              connection: new Map<string, unknown>(),
              exports: codemodeExports("codemode:tools", definition),
            },
          ],
        ]),
        execution: { id: "exec-1", metadata: {} },
        scopedContext,
      },
    );
    const feed = "host/codemode:tools#export-feed:0";
    const { iterator: id } = result(await bridge.call(`${feed}.@iter:items`, [])) as {
      iterator: string;
    };
    expect(result(await bridge.call(`${feed}.@next:items`, [id]))).toMatchObject({ value: 0 });
    expect(scopedContext).not.toHaveBeenCalled();
  });

  it("closes an iterator code stops early, with its latest state", async () => {
    const { events, module } = pagesModule();
    const { bridge } = setup(module);
    const id = await startPages(bridge);
    await bridge.call(`${GITHUB}.@next:*/pages`, [id]);
    expect(result(await bridge.call(`${GITHUB}.@return:*/pages`, [id]))).toBeNull();
    expect(result(await bridge.call(`${GITHUB}.@next:*/pages`, [id]))).toEqual({ done: true });
    expect(events).toEqual(["read list_issues 0", "close list_issues 1"]);
  });

  it("answers every next from the journal when the run replays", async () => {
    const { events, module } = pagesModule();
    const memory = memoryJournal();
    const first = setup(module, { journal: memory.journal }).bridge;
    const id = await startPages(first);
    const live = [];
    for (let i = 0; i < 4; i++) live.push(await first.call(`${GITHUB}.@next:*/pages`, [id]));
    memory.restart();
    const second = setup(module, { journal: memory.journal }).bridge;
    expect(await startPages(second)).toBe(id);
    const replayed = [];
    for (let i = 0; i < 4; i++) replayed.push(await second.call(`${GITHUB}.@next:*/pages`, [id]));
    expect(replayed.map(result)).toEqual(live.map(result));
    expect(events).toEqual(["read list_issues 0", "read list_issues 1", "read list_issues 2"]);
  });

  it("continues from the last journaled state after a restart mid-iteration", async () => {
    const { events, module } = pagesModule();
    const memory = memoryJournal();
    const first = setup(module, { journal: memory.journal }).bridge;
    const id = await startPages(first);
    await first.call(`${GITHUB}.@next:*/pages`, [id]);
    await first.call(`${GITHUB}.@next:*/pages`, [id]);
    // A new bridge, as after a restart: nothing of the first one's iterators is left but the
    // journal.
    memory.restart();
    const second = setup(module, { journal: memory.journal }).bridge;
    await startPages(second);
    await second.call(`${GITHUB}.@next:*/pages`, [id]);
    await second.call(`${GITHUB}.@next:*/pages`, [id]);
    expect(result(await second.call(`${GITHUB}.@next:*/pages`, [id]))).toEqual({
      value: { cursor: 2, items: ["list_issues-2-0"] },
    });
    expect(result(await second.call(`${GITHUB}.@next:*/pages`, [id]))).toEqual({ done: true });
    expect(events).toEqual(["read list_issues 0", "read list_issues 1", "read list_issues 2"]);
  });

  it("answers again when a page would arrive past the call's deadline", async () => {
    const { events, module } = pagesModule({ slowMs: 300 });
    const { bridge } = setup(module, { maxCallDurationMs: 200 });
    const id = await startPages(bridge);
    expect(result(await bridge.call(`${GITHUB}.@next:*/pages`, [id]))).toEqual({ again: true });
    expect(result(await bridge.call(`${GITHUB}.@next:*/pages`, [id]))).toMatchObject({
      value: { cursor: 0 },
    });
    expect(events).toEqual(["read list_issues 0"]);
  });

  it("counts each next against the run's calls", async () => {
    const { bridge } = setup(pagesModule().module, { maxCalls: 3 });
    const id = await startPages(bridge);
    result(await bridge.call(`${GITHUB}.@next:*/pages`, [id]));
    result(await bridge.call(`${GITHUB}.@next:*/pages`, [id]));
    expect(errorOf(await bridge.call(`${GITHUB}.@next:*/pages`, [id]))).toMatch(
      /exceeds 3 capability calls/,
    );
  });

  it("doesn't count the calls a slow next() answers again against the run's calls", async () => {
    const { bridge } = setup(pagesModule({ slowMs: 300 }).module, {
      maxCalls: 3,
      maxCallDurationMs: 200,
    });
    const id = await startPages(bridge);
    const pages = [];
    for (let calls = 0; pages.length < 2 && calls < 10; calls++) {
      const answer = result(await bridge.call(`${GITHUB}.@next:*/pages`, [id])) as {
        again?: true;
        value?: { cursor: number };
      };
      if (answer.again !== true) pages.push(answer.value?.cursor);
    }
    // Starting it and two pages are the three calls; the answers that said "not yet" aren't.
    expect(pages).toEqual([0, 1]);
    expect(errorOf(await bridge.call(`${GITHUB}.@next:*/pages`, [id]))).toMatch(
      /exceeds 3 capability calls/,
    );
  });

  it("refuses an iterator the run wasn't given", async () => {
    const { bridge } = setup(pagesModule().module);
    expect(
      errorOf(await bridge.call(`${GITHUB}.@next:*/pages`, ["codemode:tools#export-github:0~c9"])),
    ).toMatch(/Unknown iterator/);
  });

  it("refuses a next that doesn't answer with a value and a state", async () => {
    const tools = createCodemodeModule();
    const Bad = tools.define("Bad", () => ({
      items: iterable({ start: () => null, next: async () => "nope" as never }),
    }));
    const { bridge } = setup(tools.module({ bad: Bad({}) }));
    const ref = "host/codemode:tools#export-bad:0";
    const { iterator: id } = result(await bridge.call(`${ref}.@iter:items`, [])) as {
      iterator: string;
    };
    expect(errorOf(await bridge.call(`${ref}.@next:items`, [id]))).toMatch(
      /next\(\) must answer \{ value, state \} or \{ done: true \}/,
    );
  });
});

describe("WorkspaceRuntimeBridge iterators that aren't safe to repeat", () => {
  // A queue whose next() pops a message: running one step twice would lose a message.
  function queueModule(reads: number[], hang: { now: boolean }) {
    const tools = createCodemodeModule();
    const Queue = tools.define("Queue", () => ({
      messages: iterable<{ n: number }, number>({
        start: () => ({ n: 0 }),
        next: unsafeToRepeat(async ({ n }: { n: number }) => {
          reads.push(n);
          if (hang.now) await new Promise(() => undefined);
          return { value: n, state: { n: n + 1 } };
        }) as never,
      }),
    }));
    return tools.module({ queue: Queue({}) });
  }

  const QUEUE = "host/codemode:tools#export-queue:0";

  it("refuses to run an unsafe next() again that was running when the run was interrupted", async () => {
    const reads: number[] = [];
    const hang = { now: true };
    const module = queueModule(reads, hang);
    const memory = memoryJournal();
    const first = setup(module, { journal: memory.journal }).bridge;
    const { iterator: id } = result(await first.call(`${QUEUE}.@iter:messages`, [])) as {
      iterator: string;
    };
    // In flight when the isolate goes away.
    void first.call(`${QUEUE}.@next:messages`, [id]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    hang.now = false;
    memory.restart();
    const second = setup(module, { journal: memory.journal }).bridge;
    result(await second.call(`${QUEUE}.@iter:messages`, []));
    expect(errorOf(await second.call(`${QUEUE}.@next:messages`, [id]))).toBe(
      "The execution was interrupted while codemode:tools#export-queue:0.@next:messages was running, which isn't safe to repeat.",
    );
    expect(reads).toEqual([0]);
  });

  it("refuses to run an unsafe next() again that was still running after its call answered again", async () => {
    const reads: number[] = [];
    const tools = createCodemodeModule();
    const Queue = tools.define("Queue", () => ({
      messages: iterable<{ n: number }, number>({
        start: () => ({ n: 0 }),
        next: unsafeToRepeat(async ({ n }: { n: number }) => {
          reads.push(n);
          await new Promise((resolve) => setTimeout(resolve, 300));
          return { value: n, state: { n: n + 1 } };
        }) as never,
      }),
    }));
    const module = tools.module({ queue: Queue({}) });
    const memory = memoryJournal();
    const first = setup(module, { journal: memory.journal, maxCallDurationMs: 200 }).bridge;
    const { iterator: id } = result(await first.call(`${QUEUE}.@iter:messages`, [])) as {
      iterator: string;
    };
    // The step outlasts its call, which answers "not yet". The run is released before the
    // isolate asks again, as when another call pauses it, so no later @next is journaled.
    expect(result(await first.call(`${QUEUE}.@next:messages`, [id]))).toEqual({ again: true });
    await first.cancelAndDrain();
    memory.restart();
    const second = setup(module, { journal: memory.journal, maxCallDurationMs: 200 }).bridge;
    result(await second.call(`${QUEUE}.@iter:messages`, []));
    expect(result(await second.call(`${QUEUE}.@next:messages`, [id]))).toEqual({ again: true });
    expect(errorOf(await second.call(`${QUEUE}.@next:messages`, [id]))).toBe(
      "The execution was interrupted while codemode:tools#export-queue:0.@next:messages was running, which isn't safe to repeat.",
    );
    expect(reads).toEqual([0]);
  });

  it("runs an unsafe next() that answered again and then asked a person, once it's answered", async () => {
    const reads: number[] = [];
    const tools = createCodemodeModule();
    const Gated = tools.define("Gated", () => ({
      pages: iterable<{ n: number }, unknown>({
        start: () => ({ n: 0 }),
        next: unsafeToRepeat(async ({ n }: { n: number }, ctx: WorkspaceModuleCallContext) => {
          reads.push(n);
          await new Promise((resolve) => setTimeout(resolve, 300));
          return { value: await ctx.interrupt({ page: n }), state: { n: n + 1 } };
        }) as never,
      }),
    }));
    const module = tools.module({ gated: Gated({}) });
    const gated = "host/codemode:tools#export-gated:0";
    const memory = memoryJournal();
    const answers = new Map<number, unknown>();
    const asked: number[] = [];
    const journal: BridgeJournal = {
      ...memory.journal,
      begin(name, args) {
        const step = memory.journal.begin(name, args);
        return step.kind === "live" && answers.has(step.seq)
          ? { ...step, rerun: false, answer: { value: answers.get(step.seq) } }
          : step;
      },
      interrupt(seq) {
        asked.push(seq);
        return 0;
      },
    };
    const first = setup(module, { journal, maxCallDurationMs: 200 }).bridge;
    const { iterator: id } = result(await first.call(`${gated}.@iter:pages`, [])) as {
      iterator: string;
    };
    expect(result(await first.call(`${gated}.@next:pages`, [id]))).toEqual({ again: true });
    void first.call(`${gated}.@next:pages`, [id]);
    await vi.waitFor(() => expect(asked).toEqual([3]));

    answers.set(3, "approved");
    memory.restart();
    const second = setup(module, { journal, maxCallDurationMs: 200 }).bridge;
    result(await second.call(`${gated}.@iter:pages`, []));
    result(await second.call(`${gated}.@next:pages`, [id]));
    let answer = result(await second.call(`${gated}.@next:pages`, [id]));
    while ((answer as { again?: boolean }).again === true) {
      answer = result(await second.call(`${gated}.@next:pages`, [id]));
    }
    expect(answer).toEqual({ value: "approved" });
  });

  it("runs an unsafe next() again after one that answered again, then failed", async () => {
    const reads: number[] = [];
    const tools = createCodemodeModule();
    const Queue = tools.define("Queue", () => ({
      messages: iterable<{ n: number }, number>({
        start: () => ({ n: 0 }),
        next: unsafeToRepeat(async ({ n }: { n: number }) => {
          reads.push(n);
          await new Promise((resolve) => setTimeout(resolve, 300));
          if (reads.length === 1) throw new Error("busy");
          return { value: n, state: { n: n + 1 } };
        }) as never,
      }),
    }));
    const { bridge } = setup(tools.module({ queue: Queue({}) }), {
      journal: memoryJournal().journal,
      maxCallDurationMs: 200,
    });
    const { iterator: id } = result(await bridge.call(`${QUEUE}.@iter:messages`, [])) as {
      iterator: string;
    };
    expect(result(await bridge.call(`${QUEUE}.@next:messages`, [id]))).toEqual({ again: true });
    expect(errorOf(await bridge.call(`${QUEUE}.@next:messages`, [id]))).toBe("busy");
    let answer = result(await bridge.call(`${QUEUE}.@next:messages`, [id]));
    while ((answer as { again?: boolean }).again === true) {
      answer = result(await bridge.call(`${QUEUE}.@next:messages`, [id]));
    }
    expect(answer).toEqual({ value: 0 });
    expect(reads).toEqual([0, 0]);
  });

  it("runs an unsafe next() as usual when it wasn't interrupted", async () => {
    const reads: number[] = [];
    const memory = memoryJournal();
    const { bridge } = setup(queueModule(reads, { now: false }), { journal: memory.journal });
    const { iterator: id } = result(await bridge.call(`${QUEUE}.@iter:messages`, [])) as {
      iterator: string;
    };
    expect(result(await bridge.call(`${QUEUE}.@next:messages`, [id]))).toEqual({ value: 0 });
    expect(reads).toEqual([0]);
  });
});

describe("WorkspaceRuntimeBridge iterators that ask a person", () => {
  // A journal that also keeps interrupts and their answers, as ExecutionJournal does: a call that
  // interrupted is made again when the run resumes, with its answer.
  function answeringJournal() {
    const memory = memoryJournal();
    const answers = new Map<number, unknown>();
    const asked: number[] = [];
    const journal: BridgeJournal = {
      ...memory.journal,
      begin(name, args) {
        const step = memory.journal.begin(name, args);
        return step.kind === "live" && answers.has(step.seq)
          ? { ...step, answer: { value: answers.get(step.seq) } }
          : step;
      },
      interrupt(seq) {
        asked.push(seq);
        return 0;
      },
    };
    return { journal, asked, answers, restart: memory.restart };
  }

  // Each page takes longer than a call may wait, then asks a person for it.
  function gatedModule() {
    const tools = createCodemodeModule();
    const Gated = tools.define("Gated", () => ({
      pages: iterable<{ n: number }, unknown>({
        start: () => ({ n: 0 }),
        next: async ({ n }, ctx) => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          return { value: await ctx.interrupt({ page: n }), state: { n: n + 1 } };
        },
      }),
    }));
    return tools.module({ gated: Gated({}) });
  }

  const GATED = "host/codemode:tools#export-gated:0";

  it("waits for its answer in the call that's waiting for the page, and reads it after a resume", async () => {
    const module = gatedModule();
    const memory = answeringJournal();
    const first = setup(module, { journal: memory.journal, maxCallDurationMs: 200 }).bridge;
    const { iterator: id } = result(await first.call(`${GATED}.@iter:pages`, [])) as {
      iterator: string;
    };
    // The page isn't ready by the first call's deadline, so it answers "not yet".
    expect(result(await first.call(`${GATED}.@next:pages`, [id]))).toEqual({ again: true });
    // The next call is the one waiting when the page asks.
    void first.call(`${GATED}.@next:pages`, [id]);
    await vi.waitFor(() => expect(memory.asked).toEqual([3]));

    memory.answers.set(3, "approved");
    memory.restart();
    const second = setup(module, { journal: memory.journal, maxCallDurationMs: 200 }).bridge;
    result(await second.call(`${GATED}.@iter:pages`, []));
    result(await second.call(`${GATED}.@next:pages`, [id]));
    let answer = result(await second.call(`${GATED}.@next:pages`, [id]));
    // The page is slow again, so the call that brought the answer may answer "not yet" first.
    while ((answer as { again?: boolean }).again === true) {
      answer = result(await second.call(`${GATED}.@next:pages`, [id]));
    }
    expect(answer).toEqual({ value: "approved" });
    expect(memory.asked).toEqual([3]);
  });
});

describe("WorkspaceRuntimeBridge iterators when a scope ends", () => {
  function tracking(journal?: BridgeJournal) {
    const { events, module } = pagesModule();
    const definition = codemodeModuleDefinition(module);
    if (definition === undefined) throw new Error("not a codemode module");
    const tracked = new Map<string, (end: WorkspaceModuleScopeEnd) => Promise<void>>();
    const bridge = new WorkspaceRuntimeBridge(
      { access: "read-write" } as WorkspaceRuntimeCapability,
      {
        codemodeModules: new Map([
          [
            "codemode:tools",
            {
              definition,
              connection: new Map<string, unknown>(),
              exports: codemodeExports("codemode:tools", definition),
            },
          ],
        ]),
        trackDisposable: (key, close) => void tracked.set(key, close),
        untrackDisposable: (key) => void tracked.delete(key),
        ...(journal === undefined ? {} : { journal }),
      },
    );
    const end = (reason: "paused" | "completed") =>
      Promise.all(
        [...tracked.values()].map((close) =>
          close({
            reason,
            signal: new AbortController().signal,
            deadline: Date.now() + 1000,
            log: () => undefined,
          } as WorkspaceModuleScopeEnd),
        ),
      );
    return { bridge, events, tracked, end };
  }

  it("closes an iterator still open when the run ends, with its latest state", async () => {
    const { bridge, events, end } = tracking();
    const id = await startPages(bridge);
    await bridge.call(`${GITHUB}.@next:*/pages`, [id]);
    await end("completed");
    expect(events).toEqual(["read list_issues 0", "close list_issues 1"]);
  });

  it("waits for a next() still running when the run ends, then closes with the state it gave", async () => {
    const events: string[] = [];
    const tools = createCodemodeModule();
    const Feed = tools.define("Feed", () => ({
      items: iterable<number, number>({
        start: () => 0,
        next: async (n) => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          events.push(`read ${n}`);
          return { value: n, state: n + 1 };
        },
        close: async (n) => void events.push(`close ${n}`),
      }),
    }));
    const definition = codemodeModuleDefinition(tools.module({ feed: Feed({}) }));
    if (definition === undefined) throw new Error("not a codemode module");
    const tracked = new Map<string, (end: WorkspaceModuleScopeEnd) => Promise<void>>();
    const bridge = new WorkspaceRuntimeBridge(
      { access: "read-write" } as WorkspaceRuntimeCapability,
      {
        codemodeModules: new Map([
          [
            "codemode:tools",
            {
              definition,
              connection: new Map<string, unknown>(),
              exports: codemodeExports("codemode:tools", definition),
            },
          ],
        ]),
        trackDisposable: (key, close) => void tracked.set(key, close),
        untrackDisposable: (key) => void tracked.delete(key),
        maxCallDurationMs: 100,
      },
    );
    const feed = "host/codemode:tools#export-feed:0";
    const { iterator: id } = result(await bridge.call(`${feed}.@iter:items`, [])) as {
      iterator: string;
    };
    // The run times out while the read is running.
    expect(result(await bridge.call(`${feed}.@next:items`, [id]))).toEqual({ again: true });
    await bridge.cancelAndDrain();
    await Promise.all(
      [...tracked.values()].map((close) =>
        close({
          reason: "completed",
          signal: new AbortController().signal,
          deadline: Date.now() + 1000,
          log: () => undefined,
        } as WorkspaceModuleScopeEnd),
      ),
    );
    expect(events).toEqual(["read 0", "close 1"]);
  });

  it("closes an iterator at once when the run ends while its next() waits to ask a person", async () => {
    const events: string[] = [];
    const tools = createCodemodeModule();
    const Feed = tools.define("Feed", () => ({
      items: iterable<number, unknown>({
        start: () => 0,
        next: async (n, ctx) => {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return { value: await ctx.interrupt({ item: n }), state: n + 1 };
        },
        close: async (n) => void events.push(`close ${n}`),
      }),
    }));
    const definition = codemodeModuleDefinition(tools.module({ feed: Feed({}) }));
    if (definition === undefined) throw new Error("not a codemode module");
    const tracked = new Map<string, (end: WorkspaceModuleScopeEnd) => Promise<void>>();
    const bridge = new WorkspaceRuntimeBridge(
      { access: "read-write" } as WorkspaceRuntimeCapability,
      {
        codemodeModules: new Map([
          [
            "codemode:tools",
            {
              definition,
              connection: new Map<string, unknown>(),
              exports: codemodeExports("codemode:tools", definition),
            },
          ],
        ]),
        journal: memoryJournal().journal,
        trackDisposable: (key, close) => void tracked.set(key, close),
        untrackDisposable: (key) => void tracked.delete(key),
        maxCallDurationMs: 100,
      },
    );
    const feed = "host/codemode:tools#export-feed:0";
    const { iterator: id } = result(await bridge.call(`${feed}.@iter:items`, [])) as {
      iterator: string;
    };
    // The call answers "not yet", and the run ends before the isolate asks again, so the read's
    // question has no call to wait in.
    expect(result(await bridge.call(`${feed}.@next:items`, [id]))).toEqual({ again: true });
    await bridge.cancelAndDrain();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const started = Date.now();
    await Promise.all(
      [...tracked.values()].map((close) =>
        close({
          reason: "completed",
          signal: new AbortController().signal,
          deadline: Date.now() + 2000,
          log: () => undefined,
        } as WorkspaceModuleScopeEnd),
      ),
    );
    expect(Date.now() - started).toBeLessThan(500);
    expect(events).toEqual(["close 0"]);
  });

  it("leaves an iterator open when the run pauses, for the next scope to carry on", async () => {
    const { bridge, events, end } = tracking();
    const id = await startPages(bridge);
    await bridge.call(`${GITHUB}.@next:*/pages`, [id]);
    await end("paused");
    expect(events).toEqual(["read list_issues 0"]);
  });

  it("closes an iterator a resumed run only replayed, when the run ends", async () => {
    const memory = memoryJournal();
    const first = tracking(memory.journal);
    const id = await startPages(first.bridge);
    await first.bridge.call(`${GITHUB}.@next:*/pages`, [id]);
    await first.end("paused");
    memory.restart();
    const second = tracking(memory.journal);
    await startPages(second.bridge);
    await second.bridge.call(`${GITHUB}.@next:*/pages`, [id]);
    await second.end("completed");
    expect(second.events).toEqual(["close list_issues 1"]);
  });

  it("doesn't close an iterator again that ended or was closed", async () => {
    const { bridge, events, tracked, end } = tracking();
    const done = await startPages(bridge, "done");
    for (let i = 0; i < 4; i++) await bridge.call(`${GITHUB}.@next:*/pages`, [done]);
    const closed = await startPages(bridge, "closed");
    await bridge.call(`${GITHUB}.@return:*/pages`, [closed]);
    expect(tracked.size).toBe(0);
    await end("completed");
    expect(events.filter((event) => event.startsWith("close"))).toEqual(["close closed 0"]);
  });
});
