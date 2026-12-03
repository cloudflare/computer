// `agent:tools`: one exported object per MCP server. Any key on a server is a tool, through its
// fallback, and each tool is a callable with `.raw`, `.all` and `.pages`. `server.$` is the
// server's MCP client.

import {
  callable,
  createCodemodeModule,
  fallback,
  field,
  iterable,
  type WorkspaceModuleCallContext,
  type WorkspaceRuntimeValue,
} from "@cloudflare/computer";

import { ToolError, toolError } from "./errors";
import {
  isObject,
  type Json,
  type JsonObject,
  type RequestContext,
  RpcError,
  SERVERS,
  server,
  type ToolResult,
} from "./servers";

/** The most pages `.all()` reads before it gives up. */
export const MAX_PAGES = 50;

function requestContext(ctx: WorkspaceModuleCallContext): RequestContext {
  return { run: ctx.execution.id, signal: ctx.signal };
}

// The arguments a tool takes: one object, or nothing.
function argumentsOf(name: string, tool: string, args: unknown): JsonObject {
  if (args === undefined || args === null) return {};
  if (!isObject(args)) {
    throw toolError(`${name}.${tool} takes one object of arguments.`, {
      code: "invalid_arguments",
      server: name,
      tool,
    });
  }
  return args as JsonObject;
}

/** Send one JSON-RPC request to a server, as a ToolError when it refuses. */
export async function request(
  name: string,
  method: string,
  params: unknown,
  ctx: WorkspaceModuleCallContext,
): Promise<Json> {
  try {
    return await server(name).request(method, (params ?? {}) as Json, requestContext(ctx));
  } catch (error) {
    if (!(error instanceof RpcError)) throw error;
    throw toolError(`${name}: ${error.message}`, {
      code: /not found|Unknown/.test(error.message) ? "not_found" : "rpc_error",
      server: name,
    });
  }
}

/** Whether a call was already approved, by a page before it. */
interface CallOptions {
  readonly approved?: boolean;
}

/** Call a tool and give MCP's result as it is, asking a person first when the tool says to. */
export async function callToolRaw(
  name: string,
  tool: string,
  args: unknown,
  ctx: WorkspaceModuleCallContext,
  options: CallOptions = {},
): Promise<ToolResult> {
  const definition = server(name).tool(tool);
  if (definition === undefined) {
    throw toolError(
      `${name} has no tool ${JSON.stringify(tool)}. Call search() or ${name}.$.describe() to find one.`,
      { code: "not_found", server: name, tool },
    );
  }
  const given = argumentsOf(name, tool, args);
  if (definition.approval === true && options.approved !== true) {
    // Everything before this runs again when the answer comes, so it only reads.
    await definition.prepare?.(given, requestContext(ctx));
    const answer = await ctx.interrupt<{ approved?: unknown; note?: unknown }>({
      kind: "approval",
      server: name,
      tool,
      arguments: given,
    });
    if (answer?.approved !== true) {
      throw toolError(`${name}.${tool} was denied.`, {
        code: "action_denied",
        actionId: ctx.callId,
        ...(typeof answer?.note === "string" ? { note: answer.note } : {}),
        server: name,
        tool,
      });
    }
  }
  return (await request(
    name,
    "tools/call",
    { name: tool, arguments: given },
    ctx,
  )) as unknown as ToolResult;
}

/** Call a tool and give its structured result, or throw a ToolError if it reports an error. */
export async function callTool(
  name: string,
  tool: string,
  args: unknown,
  ctx: WorkspaceModuleCallContext,
  options: CallOptions = {},
): Promise<Json> {
  const result = await callToolRaw(name, tool, args, ctx, options);
  const text = result.content.map((part) => part.text).join("\n");
  if (result.isError === true) {
    throw toolError(`${name}.${tool}: ${text}`, { code: "failed", server: name, tool });
  }
  return result.structuredContent ?? text;
}

// The arguments for the page after `page`, by the tool's paging rule, or null after the last.
function nextArguments(
  name: string,
  tool: string,
  args: JsonObject,
  page: Json,
): JsonObject | null {
  const paging = server(name).tool(tool)?.paging;
  if (paging === undefined || !isObject(page)) return null;
  return paging.next(args, page as JsonObject) ?? null;
}

/** Read every page of a tool on the host, in one call, and merge their items. */
export async function allPages(
  name: string,
  tool: string,
  args: unknown,
  ctx: WorkspaceModuleCallContext,
): Promise<Json> {
  const paging = server(name).tool(tool)?.paging;
  let current: JsonObject | null = argumentsOf(name, tool, args);
  if (paging === undefined) return callTool(name, tool, current, ctx);
  const items: Json[] = [];
  let pages = 0;
  while (current !== null) {
    if (pages === MAX_PAGES) {
      throw toolError(`${name}.${tool} has more than ${MAX_PAGES} pages. Use .pages() instead.`, {
        code: "too_many_pages",
        server: name,
        tool,
      });
    }
    // One approval covers every page.
    const page = await callTool(name, tool, current, ctx, { approved: pages > 0 });
    pages += 1;
    const found = isObject(page) ? page[paging.items] : undefined;
    if (Array.isArray(found)) items.push(...(found as Json[]));
    current = nextArguments(name, tool, current, page);
  }
  return { [paging.items]: items, pages };
}

/**
 * Where a `.pages()` iterator is: the arguments for its next page, or null when it's done, how
 * many pages it read, and whether a person approved it, for a tool that asks.
 */
export interface PageState {
  readonly args: JsonObject | null;
  readonly read: number;
  readonly approved: boolean;
}

// What `.pages()` closes, by run, for code that stops early.
const closes: Array<{ run: string; server: string; tool: string; read: number }> = [];

/** The `.pages()` iterators a run stopped early, in order. */
export function closesFor(run: string) {
  return closes.filter((entry) => entry.run === run);
}

function pages(name: string, tool: string) {
  return iterable<PageState, Json>({
    start: ([args]) => ({ args: argumentsOf(name, tool, args), read: 0, approved: false }),
    async next(state, ctx) {
      if (state.args === null) return { done: true };
      // The first page asks, if the tool does; the state remembers the answer for the rest.
      const page = await callTool(name, tool, state.args, ctx, { approved: state.approved });
      return {
        value: page,
        state: {
          args: nextArguments(name, tool, state.args, page),
          read: state.read + 1,
          approved: true,
        },
      };
    },
    close(state, ctx) {
      closes.push({ run: ctx.execution.id, server: name, tool, read: state.read });
    },
  });
}

const one = <T>(args: readonly WorkspaceRuntimeValue[]): T | undefined => args[0] as T | undefined;

const tools = createCodemodeModule({ name: "agent:tools", description: describeTools() });

/** A server's MCP client, as `server.$`. */
export const Client = tools.define("Client", ({ server: name }: { server: string }) => ({
  server: field(name),
  description: field(server(name).definition.description),
  describe: async (args) => {
    const tool = one<string>(args);
    const definition = server(name).definition;
    if (tool === undefined) {
      return {
        server: name,
        description: definition.description,
        tools: Object.keys(definition.tools),
      };
    }
    const found = server(name).tool(tool);
    if (found === undefined) {
      throw toolError(`${name} has no tool ${JSON.stringify(tool)}.`, {
        code: "not_found",
        server: name,
        tool,
      });
    }
    return {
      server: name,
      tool,
      description: found.description,
      inputSchema: found.inputSchema,
      paged: found.paging !== undefined,
      approval: found.approval === true,
    };
  },
  listTools: async (args, ctx) => request(name, "tools/list", one(args), ctx),
  listResources: callable(async (args, ctx) => request(name, "resources/list", one(args), ctx), {
    all: async (_args, ctx) => {
      const resources: Json[] = [];
      let cursor: string | undefined;
      do {
        const page = (await request(
          name,
          "resources/list",
          cursor === undefined ? {} : { cursor },
          ctx,
        )) as {
          resources: Json[];
          nextCursor?: string;
        };
        resources.push(...page.resources);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return { resources };
    },
  }),
  readResource: async (args, ctx) => request(name, "resources/read", one(args), ctx),
  listPrompts: async (args, ctx) => request(name, "prompts/list", one(args), ctx),
  getPrompt: async (args, ctx) => request(name, "prompts/get", one(args), ctx),
  // For a tool whose name a server object can't reach, such as `then` or `$`.
  callTool: callable(
    async (args, ctx) => {
      const { name: tool, arguments: given } = one<{ name: string; arguments?: Json }>(args) ?? {
        name: "",
      };
      return callTool(name, String(tool), given, ctx);
    },
    {
      raw: async (args, ctx) => {
        const { name: tool, arguments: given } = one<{ name: string; arguments?: Json }>(args) ?? {
          name: "",
        };
        return callToolRaw(name, String(tool), given, ctx) as unknown as Json;
      },
    },
  ),
  request: async (args, ctx) => {
    const { method, params } = one<{ method: string; params?: Json }>(args) ?? { method: "" };
    // A tool call goes the way every other one does, so a gated tool still asks a person.
    if (method === "tools/call") {
      const { name: tool, arguments: given } = (params ?? {}) as { name?: Json; arguments?: Json };
      return callToolRaw(name, String(tool), given, ctx) as unknown as Json;
    }
    return request(name, String(method), params, ctx);
  },
}));

/** One MCP server. Every key but `$` is one of its tools. */
export const Server = tools.define("Server", ({ server: name }: { server: string }) => ({
  $: field(Client({ server: name })),
  // Asked for any key, and once when the server is described: it fails when called, not here.
  [fallback]: (tool: string) =>
    callable(async (args, ctx) => callTool(name, tool, one(args), ctx), {
      raw: async (args, ctx) => (await callToolRaw(name, tool, one(args), ctx)) as unknown as Json,
      all: async (args, ctx) => allPages(name, tool, one(args), ctx),
      pages: pages(name, tool),
    }),
}));

/** The `agent:tools` module: each server, and ToolError. */
export const toolsModule = tools.module({
  ...Object.fromEntries([...SERVERS.keys()].map((name) => [name, Server({ server: name })])),
  ToolError,
});

function describeTools(): string {
  const servers = [...SERVERS.values()]
    .map((item) => `\`${item.name}\` (${item.definition.description})`)
    .join(", ");
  return [
    `one object per MCP server: ${servers}.`,
    'Call a tool as `await github.list_issues({ owner, repo })`, and one whose name isn\'t an identifier as `jira["issue.get-comments"]({ key })`.',
    "Every tool also has `.raw(args)`, MCP's result as it is; `.all(args)`, every page merged, in one call; and `.pages(args)`, an async iterator of pages: `for await (const page of github.list_issues.pages(args))`.",
    "`server.$` is the server's MCP client: `describe(tool?)`, `listTools()`, `listResources(params)` and `listResources.all()`, `readResource({ uri })`, `listPrompts()`, `getPrompt({ name, arguments })`, `callTool({ name, arguments })` for a tool named `then`, `toJSON`, `constructor` or `$`, and `request({ method, params })`.",
    "A failed call throws `ToolError`, exported here and from `agent`, with `code`, and `actionId` and `note` when a person denied it.",
  ].join(" ");
}
