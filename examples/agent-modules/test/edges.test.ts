// Keys a JavaScript object treats specially, and what code can do with an exported object or a
// callable without calling a server.

import { describe, expect, it } from "vitest";

import { run, runId, toolArgs, toolCalls, value } from "./helpers";

const NAME = "edges";

describe("tool names", () => {
  it("reach the server through the fallback, whatever they look like", async () => {
    const id = runId("names");
    const keys = [
      "__proto__",
      "hasOwnProperty",
      "fallback",
      "123",
      "0",
      "1e3",
      "résumé",
      "日本語",
      "a.b-c",
      "with space",
      "",
    ];
    const result = await value<Record<string, unknown>>(
      NAME,
      `
        import { edge } from "agent:tools";
        export default async (keys) => {
          const reached = [];
          for (const key of keys) reached.push([key, (await edge[key]({ key })).tool]);
          return {
            reached,
            // Property keys are strings: 123 is "123", 1e3 is "1000".
            numbers: [(await edge[123]()).tool, (await edge[0].all()).tool],
            raw: (await edge["日本語"].raw({})).structuredContent.tool,
            pages: await Array.fromAsync(edge["a.b-c"].pages({ n: 1 }), (page) => page.tool),
          };
        };
      `,
      { id, input: keys },
    );
    expect(result).toEqual({
      reached: keys.map((key) => [key, key]),
      numbers: ["123", "0"],
      raw: "日本語",
      pages: ["a.b-c"],
    });
    expect(await toolArgs(NAME, id)).toEqual([
      ...keys.map((key) => [`edge.${key}`, { key }]),
      ["edge.123", {}],
      ["edge.0", {}],
      ["edge.日本語", {}],
      ["edge.a.b-c", { n: 1 }],
    ]);
  });

  // toString, valueOf and Symbol.toPrimitive describe the object instead; see below.
  it("leave then, toJSON, constructor and symbols undefined, and $ the client", async () => {
    const id = runId("reserved");
    expect(
      await value(
        NAME,
        `
          import { edge } from "agent:tools";
          export default async () => ({
            reserved: [typeof edge.then, typeof edge.toJSON, typeof edge.constructor],
            symbols: [Symbol.iterator, Symbol.asyncIterator, Symbol.toPrimitive, Symbol.toStringTag, Symbol("mine")].map((symbol) => typeof edge[symbol]),
            dollar: [typeof edge.$, edge.$.server],
            // The client reaches the tools the server object can't.
            viaClient: await Promise.all(["then", "toJSON", "constructor", "$"].map(async (name) => (await edge.$.callTool({ name })).tool)),
            // A callable's own then, and a reserved key on the client.
            callableThen: typeof edge.anything.then,
            clientThen: typeof edge.$.then,
          });
        `,
        { id },
      ),
    ).toEqual({
      reserved: ["undefined", "undefined", "undefined"],
      symbols: ["undefined", "undefined", "function", "undefined", "undefined"],
      dollar: ["object", "edge"],
      viaClient: ["then", "toJSON", "constructor", "$"],
      callableThen: "undefined",
      clientThen: "undefined",
    });
    expect(await toolCalls(NAME, id)).toEqual({
      "edge.then": 1,
      "edge.toJSON": 1,
      "edge.constructor": 1,
      "edge.$": 1,
    });
  });

  it("carry arguments with own __proto__ and constructor keys unchanged", async () => {
    const id = runId("proto-args");
    expect(
      await value(
        NAME,
        `
          import { edge } from "agent:tools";
          export default async () => {
            const args = JSON.parse('{"__proto__": {"polluted": true}, "constructor": 1}');
            const echoed = await edge["0"](args);
            return { own: Object.hasOwn(echoed.args, "__proto__"), keys: Object.keys(echoed.args), polluted: ({}).polluted ?? null };
          };
        `,
        { id },
      ),
    ).toEqual({ own: true, keys: ["__proto__", "constructor"], polluted: null });
  });
});

describe("inspecting exported objects and callables", () => {
  it("makes no host call: typeof, JSON.stringify, await, keys, identity, using", async () => {
    const id = runId("inspect");
    const result = await value<Record<string, unknown>>(
      NAME,
      `
        import { resources, skills, ToolError } from "agent";
        import { github } from "agent:tools";
        export default async () => {
          const report = {
            typeofs: [typeof github, typeof github.list_issues, typeof github.list_issues.pages, typeof github.list_issues.raw, typeof github.$, typeof github.$.listResources, typeof resources, typeof resources.list, typeof skills.files, typeof ToolError],
            json: [JSON.stringify(github), JSON.stringify({ github, list: github.list_issues }), JSON.stringify(resources), JSON.stringify([github.$])],
            awaited: [(await github) === github, (await github.list_issues) === github.list_issues, (await github.$) === github.$, (await resources.list) === resources.list, (await Promise.resolve(skills)) === skills],
            same: [github.list_issues === github.list_issues, github.$ === github.$, github.list_issues.all === github.list_issues.all, github.a === github["a"]],
            keys: [Object.keys(github), Object.keys(resources), Reflect.ownKeys(github.list_issues).filter((key) => typeof key === "string").sort()],
            prototype: [Object.getPrototypeOf(github), Array.isArray(github), github instanceof Object],
            collections: [new Set([github, github]).size, new Map([[github.$, 1]]).get(github.$)],
            names: [typeof github.list_issues.name, github.list_issues.length],
          };
          {
            using client = github.$;
            await using server = github;
            report.disposed = [typeof client.describe, typeof server.list_issues];
          }
          report.afterDispose = (await github.$.describe()).server;
          return report;
        };
      `,
      { id },
    );
    expect(result).toEqual({
      typeofs: [
        "object",
        "function",
        "function",
        "function",
        "object",
        "function",
        "object",
        "function",
        "function",
        "function",
      ],
      json: [
        '{"$":{"server":"github","description":"GitHub: issues, pull requests and code in cloudflare/computer."}}',
        '{"github":{"$":{"server":"github","description":"GitHub: issues, pull requests and code in cloudflare/computer."}}}',
        "{}",
        '[{"server":"github","description":"GitHub: issues, pull requests and code in cloudflare/computer."}]',
      ],
      awaited: [true, true, true, true, true],
      same: [true, true, true, true],
      keys: [["$"], [], ["all", "length", "name", "pages", "raw"]],
      prototype: [null, false, false],
      collections: [1, 1],
      names: ["string", 0],
      disposed: ["function", "function"],
      afterDispose: "github",
    });
    // Only the describe() after the block, which needs no server request.
    expect(await toolCalls(NAME, id)).toEqual({});
  });

  // Fields are the object's own properties, so `in`, Object.keys, spread and JSON.stringify
  // see them.
  it("shows an object's fields to in, Object.keys, spread and JSON", async () => {
    expect(
      await value(
        NAME,
        `
          import { github } from "agent:tools";
          export default async () => ({
            read: [github.$.server, github.$.description.slice(0, 7)],
            in: ["server" in github.$, "$" in github],
            keys: Object.keys(github.$),
            spread: { ...github.$ },
            json: JSON.stringify(github.$),
          });
        `,
      ),
    ).toEqual({
      read: ["github", "GitHub:"],
      in: [true, true],
      keys: ["server", "description"],
      spread: {
        server: "github",
        description: "GitHub: issues, pull requests and code in cloudflare/computer.",
      },
      json: '{"server":"github","description":"GitHub: issues, pull requests and code in cloudflare/computer."}',
    });
  });

  // console.log turns each argument into a string, which an object answers itself.
  it("logs an exported object without failing or calling a tool", async () => {
    const id = runId("log-object");
    const result = await run(
      NAME,
      `
        import { resources } from "agent";
        import { edge, github } from "agent:tools";
        export default async () => {
          console.log("edge", edge);
          console.log(\`client \${github.$}\`);
          console.log(String(resources));
          return "logged";
        };
      `,
      { id },
    );
    expect(result).toMatchObject({ status: "completed", value: "logged" });
    expect(await toolCalls(NAME, id)).toEqual({});
  });

  it("logs a callable by the name it has in code", async () => {
    const result = await run(
      NAME,
      `
        import { github } from "agent:tools";
        export default async () => { console.log(github.list_issues); console.log(github.list_issues.pages); };
      `,
    );
    expect(result).toMatchObject({
      status: "completed",
      stdout: "[Function: Server.list_issues]\n[Function: Server.list_issues.pages]\n",
    });
  });

  it("logs an object with node:util's inspect, without a host call", async () => {
    const id = runId("inspect-util");
    expect(
      await value(
        NAME,
        `
          import { inspect } from "node:util";
          import { edge } from "agent:tools";
          export default async () => [inspect(edge), inspect(edge.$)];
        `,
        { id },
      ),
    ).toEqual([
      "Server {\n  '$': Client {\n    server: 'edge',\n    description: \"Echoes tools named like JavaScript's own properties.\"\n  }\n}",
      "Client {\n  server: 'edge',\n  description: \"Echoes tools named like JavaScript's own properties.\"\n}",
    ]);
    expect(await toolCalls(NAME, id)).toEqual({});
  });

  it("refuses properties code sets on an object or a callable", async () => {
    expect(
      await value(
        NAME,
        `
          import { github } from "agent:tools";
          export default async () => {
            const refused = [];
            for (const assign of [() => { github.note = "mine"; }, () => { github.list_issues.note = "mine"; }]) {
              try { assign(); refused.push(false); } catch (error) { refused.push(error.constructor.name); }
            }
            return refused;
          };
        `,
      ),
    ).toEqual(["TypeError", "TypeError"]);
  });
});

describe("iterators", () => {
  it("reached as a member, a callable's member and a fallback's, start lazily", async () => {
    const id = runId("iterator-paths");
    expect(
      await value(
        NAME,
        `
          import { resources, skills } from "agent";
          import { github } from "agent:tools";
          export default async () => {
            // Made but never read: no host call.
            github.list_issues.pages({});
            const files = await Array.fromAsync(skills.files("triage"), (file) => file.path);
            const pages = await Array.fromAsync(resources.list.pages(), (page) => page.resources.map((r) => r.uri));
            const iterator = github.list_issues.pages({ owner: "o", repo: "r", per_page: 7 });
            return {
              files,
              pages,
              self: iterator[Symbol.asyncIterator]() === iterator,
              twice: github.list_issues.pages({}) !== github.list_issues.pages({}),
              // Two next() calls at once go one after the other.
              both: (await Promise.all([iterator.next(), iterator.next(), iterator.return()])).map((step) => step.done),
            };
          };
        `,
        { id },
      ),
    ).toEqual({
      files: ["SKILL.md", "checklist.md"],
      pages: [
        ["repo://cloudflare/computer/README.md"],
        ["repo://cloudflare/computer/AGENTS.md"],
        ["repo://cloudflare/computer/CONTRIBUTING.md"],
        ["jira://project/COMP"],
      ],
      self: true,
      twice: true,
      both: [false, true, true],
    });
    expect(await toolCalls(NAME, id)).toEqual({
      "github resources/list": 3,
      "jira resources/list": 1,
      "github.list_issues": 1,
    });
  });
});
