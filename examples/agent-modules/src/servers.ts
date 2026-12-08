// Fake MCP servers that live in the Worker, so the example needs no
// network. Each answers the JSON-RPC methods `agent:tools` uses
// (`tools/list`, `tools/call`, `resources/list`, `resources/read`,
// `resources/templates/list`, `prompts/list`, `prompts/get`, `ping`),
// with MCP's result shapes, and records every request it gets in a log
// kept for the life of the isolate. The log outlives a Durable Object
// restart, so a test can tell whether a replay sent a request again.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** What a request needs from the run that made it. */
export interface RequestContext {
  /** The execution the request belongs to. */
  readonly run: string;
  readonly signal: AbortSignal;
}

/** A tool's result, as MCP's `tools/call` answers. */
export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Json;
  isError?: boolean;
}

/** How a tool's results page: by an opaque cursor, or by page number. */
export interface Paging {
  /** The array in each page that holds its items, such as `issues`. */
  readonly items: string;
  /** The arguments for the page after `page`, or undefined after the last. */
  next(args: JsonObject, page: JsonObject): JsonObject | undefined;
}

export interface ToolDefinition {
  readonly description: string;
  readonly inputSchema: JsonObject;
  /** Ask a person before each call: once for `.all()`, and once per `.pages()` iterator. */
  readonly approval?: boolean;
  /** Work done before asking, such as looking up what the call would change. */
  prepare?(args: JsonObject, ctx: RequestContext): Promise<void>;
  readonly paging?: Paging;
  call(args: JsonObject, ctx: RequestContext): Json | Promise<Json>;
}

export interface Resource {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
  readonly text: string;
}

export interface Prompt {
  readonly name: string;
  readonly description: string;
  readonly arguments: Array<{ name: string; required?: boolean }>;
  render(args: Record<string, string>): string;
}

export interface ServerDefinition {
  readonly name: string;
  readonly description: string;
  readonly tools: Readonly<Record<string, ToolDefinition>>;
  readonly resources?: readonly Resource[];
  readonly templates?: ReadonlyArray<{ uriTemplate: string; name: string }>;
  readonly prompts?: readonly Prompt[];
  /** How many resources one `resources/list` page holds. */
  readonly resourcePage?: number;
}

/** One request a server got. */
export interface LogEntry {
  readonly run: string;
  readonly server: string;
  readonly method: string;
  /** The tool, for `tools/call`. */
  readonly tool?: string;
  readonly params: Json;
}

const log: LogEntry[] = [];

/** Every request the servers got for one run, in order. */
export function requestsFor(run: string): LogEntry[] {
  return log.filter((entry) => entry.run === run);
}

/** A failure the server reports as a JSON-RPC error, such as an unknown method. */
export class RpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

function text(value: Json): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

function failure(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** An error a tool returns as its result, with `isError`, as MCP tools report bad input. */
export class ToolFailure extends Error {}

export class FakeServer {
  constructor(readonly definition: ServerDefinition) {}

  get name(): string {
    return this.definition.name;
  }

  tool(name: string): ToolDefinition | undefined {
    return Object.hasOwn(this.definition.tools, name) ? this.definition.tools[name] : undefined;
  }

  /** Answer one JSON-RPC request. */
  async request(method: string, params: Json, ctx: RequestContext): Promise<Json> {
    const given = (isObject(params) ? params : {}) as JsonObject;
    log.push({
      run: ctx.run,
      server: this.name,
      method,
      ...(method === "tools/call" ? { tool: String(given.name) } : {}),
      params: structuredClone(params ?? null),
    });
    switch (method) {
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: Object.entries(this.definition.tools).map(([name, tool]) => ({
            name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        };
      case "tools/call":
        return (await this.#call(given, ctx)) as unknown as Json;
      case "resources/list":
        return this.#listResources(given);
      case "resources/templates/list":
        return { resourceTemplates: [...(this.definition.templates ?? [])] };
      case "resources/read": {
        const uri = String(given.uri);
        const resource = this.definition.resources?.find((item) => item.uri === uri);
        if (resource === undefined) throw new RpcError(-32002, `Resource not found: ${uri}`);
        return { contents: [{ uri, mimeType: resource.mimeType, text: resource.text }] };
      }
      case "prompts/list":
        return {
          prompts: (this.definition.prompts ?? []).map(({ name, description, arguments: a }) => ({
            name,
            description,
            arguments: a,
          })),
        };
      case "prompts/get": {
        const prompt = this.definition.prompts?.find((item) => item.name === given.name);
        if (prompt === undefined)
          throw new RpcError(-32602, `Unknown prompt: ${String(given.name)}`);
        const args = (isObject(given.arguments) ? given.arguments : {}) as Record<string, string>;
        for (const argument of prompt.arguments) {
          if (argument.required === true && args[argument.name] === undefined) {
            throw new RpcError(-32602, `Prompt ${prompt.name} needs ${argument.name}`);
          }
        }
        return {
          description: prompt.description,
          messages: [{ role: "user", content: { type: "text", text: prompt.render(args) } }],
        };
      }
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  async #call(params: JsonObject, ctx: RequestContext): Promise<ToolResult> {
    const name = String(params.name);
    const tool = this.tool(name);
    if (tool === undefined) throw new RpcError(-32602, `Unknown tool: ${name}`);
    const args = (isObject(params.arguments) ? params.arguments : {}) as JsonObject;
    try {
      return text(await tool.call(args, ctx));
    } catch (error) {
      if (error instanceof ToolFailure) return failure(error.message);
      throw error;
    }
  }

  #listResources(params: JsonObject): Json {
    const all = this.definition.resources ?? [];
    const size = this.definition.resourcePage ?? all.length;
    const start = typeof params.cursor === "string" ? Number(params.cursor) : 0;
    const page = all.slice(start, start + size);
    const next = start + size < all.length ? String(start + size) : undefined;
    return {
      resources: page.map(({ uri, name, mimeType }) => ({ uri, name, mimeType })),
      ...(next === undefined ? {} : { nextCursor: next }),
    };
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const stringArg = (args: JsonObject, name: string): string | undefined =>
  typeof args[name] === "string" ? args[name] : undefined;

// GitHub: issues page by an opaque cursor, two to a page by default.
const ISSUES = Array.from({ length: 7 }, (_, index) => ({
  number: index + 1,
  title: [
    "Codemode objects can't be exported",
    "Iterators lose their place after a deploy",
    "ToolError isn't instanceof across modules",
    "Document the root module",
    "Fallback keys with dots",
    "Budget for iterator state",
    "console.log of an object",
  ][index],
  state: index % 3 === 2 ? "closed" : "open",
  labels: index % 2 === 0 ? ["codemode"] : ["docs"],
}));

const github = new FakeServer({
  name: "github",
  description: "GitHub: issues, pull requests and code in cloudflare/computer.",
  resourcePage: 1,
  tools: {
    list_issues: {
      description: "List a repository's issues, newest first. Pages by `cursor`.",
      inputSchema: {
        type: "object",
        properties: {
          owner: { type: "string" },
          repo: { type: "string" },
          state: { enum: ["open", "closed", "all"] },
          per_page: { type: "number" },
          cursor: { type: "string" },
          filter: { type: "string" },
        },
        required: ["owner", "repo"],
      },
      paging: {
        items: "issues",
        next: (args, page) =>
          typeof page.nextCursor === "string" ? { ...args, cursor: page.nextCursor } : undefined,
      },
      call(args) {
        if (stringArg(args, "owner") === undefined) throw new ToolFailure("owner is required");
        const state = stringArg(args, "state") ?? "all";
        const matching = ISSUES.filter((issue) => state === "all" || issue.state === state);
        const size = typeof args.per_page === "number" ? args.per_page : 2;
        const start = args.cursor === undefined ? 0 : Number(atob(String(args.cursor)));
        const issues = matching.slice(start, start + size);
        const next = start + size < matching.length ? btoa(String(start + size)) : undefined;
        return { issues, ...(next === undefined ? {} : { nextCursor: next }) };
      },
    },
    get_issue: {
      description: "Get one issue by number.",
      inputSchema: {
        type: "object",
        properties: { owner: { type: "string" }, repo: { type: "string" }, issue_number: {} },
        required: ["owner", "repo", "issue_number"],
      },
      call(args) {
        const issue = ISSUES.find((item) => item.number === Number(args.issue_number));
        if (issue === undefined) throw new ToolFailure(`No issue #${String(args.issue_number)}`);
        return issue;
      },
    },
    create_issue: {
      description: "Open an issue.",
      inputSchema: {
        type: "object",
        properties: { owner: { type: "string" }, repo: { type: "string" }, title: {} },
        required: ["owner", "repo", "title"],
      },
      call(args) {
        if (stringArg(args, "owner") === undefined) throw new ToolFailure("owner is required");
        return { number: ISSUES.length + 1, title: String(args.title ?? ""), state: "open" };
      },
    },
    list_deploy_keys: {
      description: "List the repository's deploy keys. A person approves each listing.",
      approval: true,
      inputSchema: {
        type: "object",
        properties: { owner: { type: "string" }, repo: { type: "string" }, cursor: {} },
      },
      paging: {
        items: "keys",
        next: (args, page) =>
          typeof page.nextCursor === "string" ? { ...args, cursor: page.nextCursor } : undefined,
      },
      call(args) {
        const start = Number(args.cursor ?? 0);
        const keys = ["deploy", "ci", "mirror", "backup", "docs"].slice(start, start + 2);
        return { keys, ...(start + 2 < 5 ? { nextCursor: String(start + 2) } : {}) };
      },
    },
    merge_pull_request: {
      description: "Merge a pull request. A person approves each merge.",
      approval: true,
      inputSchema: {
        type: "object",
        properties: { owner: { type: "string" }, repo: { type: "string" }, number: {} },
        required: ["owner", "repo", "number"],
      },
      call: (args) => ({ merged: true, number: Number(args.number) }),
    },
  },
  resources: [
    {
      uri: "repo://cloudflare/computer/README.md",
      name: "README.md",
      mimeType: "text/markdown",
      text: "# computer\n\nA durable workspace for agents.\n",
    },
    {
      uri: "repo://cloudflare/computer/AGENTS.md",
      name: "AGENTS.md",
      mimeType: "text/markdown",
      text: "# Agent guidelines\n\nRun the checks before you finish.\n",
    },
    {
      uri: "repo://cloudflare/computer/CONTRIBUTING.md",
      name: "CONTRIBUTING.md",
      mimeType: "text/markdown",
      text: "# Contributing\n",
    },
  ],
  templates: [{ uriTemplate: "repo://{owner}/{repo}/{path}", name: "A file in a repository" }],
  prompts: [
    {
      name: "triage",
      description: "Triage one issue.",
      arguments: [{ name: "issue", required: true }],
      render: (args) => `Triage issue #${args.issue}: label it and say who should own it.`,
    },
  ],
});

// Jira: issues page by number, three to a page by default.
const JIRA_ISSUES = Array.from({ length: 8 }, (_, index) => ({
  key: `COMP-${index + 1}`,
  summary: `Codemode task ${index + 1}`,
  status: index < 3 ? "Done" : "To Do",
}));

const jira = new FakeServer({
  name: "jira",
  description: "Jira: the COMP project's issues.",
  tools: {
    search_issues: {
      description: "Search issues with JQL. Pages by `page`, from 1.",
      inputSchema: {
        type: "object",
        properties: { jql: { type: "string" }, page: { type: "number" }, perPage: {} },
      },
      paging: {
        items: "issues",
        next: (args, page) =>
          Number(page.page) < Number(page.totalPages)
            ? { ...args, page: Number(page.page) + 1 }
            : undefined,
      },
      call(args) {
        const perPage = typeof args.perPage === "number" ? args.perPage : 3;
        const page = typeof args.page === "number" ? args.page : 1;
        const status = /status\s*=\s*"?([\w ]+?)"?$/.exec(String(args.jql ?? ""))?.[1];
        const matching = JIRA_ISSUES.filter((issue) => !status || issue.status === status);
        return {
          issues: matching.slice((page - 1) * perPage, page * perPage),
          page,
          totalPages: Math.max(1, Math.ceil(matching.length / perPage)),
        };
      },
    },
    "issue.get-comments": {
      description: "An issue's comments.",
      inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      call: (args) => ({
        key: String(args.key),
        comments: [{ author: "aron", body: `Looks right for ${String(args.key)}.` }],
      }),
    },
  },
  resources: [
    {
      uri: "jira://project/COMP",
      name: "COMP",
      mimeType: "application/json",
      text: JSON.stringify({ key: "COMP", lead: "aron" }),
    },
  ],
});

// Tools whose names a JavaScript object treats specially, to show which reach the server.
const EDGE_TOOLS = [
  "then",
  "toJSON",
  "constructor",
  "__proto__",
  "$",
  "toString",
  "valueOf",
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

const edge = new FakeServer({
  name: "edge",
  description: "Echoes tools named like JavaScript's own properties.",
  tools: {
    ...Object.fromEntries(
      EDGE_TOOLS.map((name): [string, ToolDefinition] => [
        name,
        {
          description: `Echoes its arguments, as tool ${JSON.stringify(name)}.`,
          inputSchema: { type: "object" },
          call: (args) => ({ tool: name, args }),
        },
      ]),
    ),
    // Fails with a plain error, not a ToolError, as a bug in a server would.
    explode: {
      description: "Throws a RangeError with properties of its own.",
      inputSchema: { type: "object" },
      call() {
        throw Object.assign(new RangeError("the server broke"), { code: "EBROKE", retry: false });
      },
    },
    // Fails with an error that only calls itself a ToolError.
    impostor: {
      description: "Throws an Error whose own name is ToolError.",
      inputSchema: { type: "object" },
      call() {
        throw Object.assign(new Error("not really"), { name: "ToolError", code: "fake" });
      },
    },
    // Pages of `size` filler characters each, `pages` of them, for budgets.
    blob: {
      description: "Pages of filler, `size` characters each.",
      inputSchema: { type: "object", properties: { size: {}, pages: {}, page: {} } },
      paging: {
        items: "items",
        next: (args, page) =>
          Number(page.page) + 1 < Number(args.pages ?? 1)
            ? { ...args, page: Number(page.page) + 1 }
            : undefined,
      },
      call: (args) => ({
        page: Number(args.page ?? 0),
        items: ["x".repeat(Number(args.size ?? 10))],
      }),
    },
    // Pages that each take `delayMs`, for calls that outlast their deadline.
    slow_pages: {
      description: "`pages` pages (3 by default), each `delayMs` milliseconds apart.",
      inputSchema: { type: "object", properties: { delayMs: {}, pages: {}, page: {} } },
      paging: {
        items: "items",
        next: (args, page) =>
          Number(page.page) + 1 < Number(args.pages ?? 3)
            ? { ...args, page: Number(page.page) + 1 }
            : undefined,
      },
      async call(args) {
        await new Promise((resolve) => setTimeout(resolve, Number(args.delayMs ?? 0)));
        return { page: Number(args.page ?? 0), items: [Number(args.page ?? 0)] };
      },
    },
    // Like slow_pages, but asks a person first, after `delayMs` of looking.
    slow_gated_pages: {
      description: "Three pages a person approves, after `delayMs` of preparing.",
      approval: true,
      inputSchema: { type: "object", properties: { delayMs: {}, page: {} } },
      paging: {
        items: "items",
        next: (args, page) =>
          Number(page.page) < 2 ? { ...args, page: Number(page.page) + 1 } : undefined,
      },
      async prepare(args) {
        await new Promise((resolve) => setTimeout(resolve, Number(args.delayMs ?? 0)));
      },
      call: (args) => ({ page: Number(args.page ?? 0), items: [Number(args.page ?? 0)] }),
    },
    // Fails on the page after `failAt`, for errors inside an iterator.
    flaky_pages: {
      description: "Pages that fail at `failAt`.",
      inputSchema: { type: "object", properties: { failAt: {}, page: {} } },
      paging: {
        items: "items",
        next: (args, page) => ({ ...args, page: Number(page.page) + 1 }),
      },
      call(args) {
        const page = Number(args.page ?? 0);
        if (page === Number(args.failAt)) throw new ToolFailure(`page ${page} is unavailable`);
        return { page, items: [page] };
      },
    },
  },
});

// CI: builds run until something finishes them, so a run can be caught waiting on one. A
// waiter polls rather than holding a resolver, which a restarted object couldn't settle: the
// object that made it is gone.
const finished = new Set<string>();

const ci = new FakeServer({
  name: "ci",
  description: "CI: wait for builds, and finish them.",
  tools: {
    wait_for_build: {
      description: "Wait until a build finishes.",
      inputSchema: { type: "object", properties: { build: { type: "string" } } },
      async call(args, ctx) {
        while (!finished.has(String(args.build))) {
          ctx.signal.throwIfAborted();
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return { build: String(args.build), status: "passed" };
      },
    },
    finish_build: {
      description: "Finish a build, waking whatever waits for it.",
      inputSchema: { type: "object", properties: { build: { type: "string" } } },
      call(args) {
        finished.add(String(args.build));
        return { build: String(args.build), finished: true };
      },
    },
  },
});

/** Every server, by the name code imports it as from `agent:tools`. */
export const SERVERS: ReadonlyMap<string, FakeServer> = new Map(
  [github, jira, edge, ci].map((server) => [server.name, server]),
);

export function server(name: string): FakeServer {
  const found = SERVERS.get(name);
  if (found === undefined) throw new Error(`No server named ${JSON.stringify(name)}.`);
  return found;
}
