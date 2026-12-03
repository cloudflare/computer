// Errors: ToolError across both modules, live and replayed, from calls and from inside an
// iterator; and errors that aren't ToolErrors, which arrive as they were thrown.

import { describe, expect, it } from "vitest";

import { answer, log, runId, start, toolArgs, value, waitingCall } from "./helpers";

const NAME = "errors";

// Describes an error in code, for the tests to compare.
const SHAPE = `
  const shape = (error) => ({
    agent: error instanceof AgentError, tools: error instanceof ToolsError, error: error instanceof Error,
    range: error instanceof RangeError, name: error.name, message: error.message,
    code: error.code ?? null, actionId: error.actionId ?? null, note: error.note ?? null,
    server: error.server ?? null, tool: error.tool ?? null, keys: Object.keys(error).sort(),
    constructor: error.constructor === AgentError, stack: typeof error.stack,
  });
  const caught = async (call) => { try { await call(); return null; } catch (error) { return shape(error); } };
`;

const toolError = (fields: Record<string, unknown>) => ({
  agent: true,
  tools: true,
  error: true,
  range: false,
  name: "ToolError",
  code: null,
  actionId: null,
  note: null,
  server: null,
  tool: null,
  constructor: true,
  stack: "string",
  ...fields,
});

describe("ToolError", () => {
  it("is one class, whichever module throws or exports it", async () => {
    expect(
      await value(
        NAME,
        `
          import { skills, help, ToolError as AgentError } from "agent";
          import { github, ToolError as ToolsError } from "agent:tools";
          ${SHAPE}
          export default async () => ({
            fromAgent: await caught(() => skills.read("triage", "missing.md")),
            fromHelp: await caught(() => help("nope")),
            fromTools: await caught(() => github.create_issue({ title: "x" })),
            fromClient: await caught(() => github.$.describe("nope")),
            made: shape(new ToolsError("made here", { code: "local", note: "by code", other: 1, cause: "why" })),
            madeCause: new AgentError("x", { cause: "why" }).cause,
            string: String(new AgentError("made here")),
          });
        `,
      ),
    ).toEqual({
      fromAgent: toolError({
        message: 'Skill triage has no file "missing.md".',
        code: "not_found",
        keys: ["code"],
      }),
      fromHelp: toolError({
        code: "not_found",
        message: expect.stringContaining("Topics:"),
        keys: ["code"],
      }),
      fromTools: toolError({
        message: "github.create_issue: owner is required",
        code: "failed",
        server: "github",
        tool: "create_issue",
        keys: ["code", "server", "tool"],
      }),
      fromClient: toolError({
        message: 'github has no tool "nope".',
        code: "not_found",
        server: "github",
        tool: "nope",
        keys: ["code", "server", "tool"],
      }),
      // Code's own: only declared props are set.
      made: toolError({
        message: "made here",
        code: "local",
        note: "by code",
        keys: ["code", "note"],
      }),
      madeCause: "why",
      string: "ToolError: made here",
    });
  });

  it("keeps its class and props when a replay answers it from the journal", async () => {
    const id = runId("replayed");
    const state = await start(NAME, {
      id,
      source: `
        import { ToolError as AgentError } from "agent";
        import { github, edge, ToolError as ToolsError } from "agent:tools";
        ${SHAPE}
        export default async () => {
          const before = await caught(() => github.create_issue({}));
          const range = await caught(() => edge.explode());
          const denied = await caught(() => github.merge_pull_request({ owner: "o", repo: "r", number: 1 }));
          return { before, range, denied };
        };
      `,
    });
    const done = await answer(NAME, id, waitingCall(state).callId, {
      approved: false,
      note: "wait for review",
    });
    expect(done).toMatchObject({
      status: "completed",
      result: {
        value: {
          before: toolError({
            message: "github.create_issue: owner is required",
            code: "failed",
            server: "github",
            tool: "create_issue",
            keys: ["code", "server", "tool"],
          }),
          range: {
            agent: false,
            tools: false,
            error: true,
            range: true,
            name: "RangeError",
            message: "the server broke",
            code: "EBROKE",
            keys: ["code", "retry"],
          },
          denied: toolError({
            message: "github.merge_pull_request was denied.",
            code: "action_denied",
            actionId: `${id}:3`,
            note: "wait for review",
            server: "github",
            tool: "merge_pull_request",
            keys: ["actionId", "code", "note", "server", "tool"],
          }),
        },
      },
    });
    // Neither failure before the wait reached its server again.
    expect(await toolArgs(NAME, id)).toEqual([
      ["github.create_issue", {}],
      ["edge.explode", {}],
    ]);
  });
});

describe("an error inside an iterator", () => {
  it("from next() ends the loop and closes the iterator, and the next next() is done", async () => {
    const id = runId("flaky");
    expect(
      await value(
        NAME,
        `
          import { ToolError as AgentError } from "agent";
          import { edge, ToolError as ToolsError } from "agent:tools";
          ${SHAPE}
          export default async () => {
            const pages = edge.flaky_pages.pages({ failAt: 2 });
            const read = [];
            let failure;
            try {
              for await (const page of pages) read.push(page.page);
            } catch (error) {
              failure = shape(error);
            }
            const again = await caught(() => pages.next());
            const closed = await pages.return();
            return { read, failure, again: again?.message ?? null, closed };
          };
        `,
        { id },
      ),
    ).toEqual({
      read: [0, 1],
      failure: toolError({
        message: "edge.flaky_pages: page 2 is unavailable",
        code: "failed",
        server: "edge",
        tool: "flaky_pages",
        keys: ["code", "server", "tool"],
      }),
      again: null,
      closed: { done: true },
    });
    // The failed step closed it, at the page that failed.
    expect((await log(NAME, id)).closes).toEqual([
      { run: id, server: "edge", tool: "flaky_pages", read: 2 },
    ]);
    expect(
      (await toolArgs(NAME, id)).map(([, args]) => (args as { page?: number }).page ?? 0),
    ).toEqual([0, 1, 2]);
  });

  it("from start() arrives on the first next(), and from all() mid-way", async () => {
    expect(
      await value(
        NAME,
        `
          import { ToolError as AgentError } from "agent";
          import { edge, github, ToolError as ToolsError } from "agent:tools";
          ${SHAPE}
          export default async () => {
            const pages = github.list_issues.pages("not an object");
            return {
              start: await caught(() => pages.next()),
              all: await caught(() => edge.flaky_pages.all({ failAt: 3 })),
              undeclared: await caught(async () => { for await (const page of edge.explode.pages()) {} }),
              impostor: await caught(() => edge.impostor()),
            };
          };
        `,
      ),
    ).toMatchObject({
      start: toolError({
        message: "github.list_issues takes one object of arguments.",
        code: "invalid_arguments",
        server: "github",
        tool: "list_issues",
        keys: ["code", "server", "tool"],
      }),
      all: { agent: true, code: "failed", message: "edge.flaky_pages: page 3 is unavailable" },
      // Not a ToolError: a RangeError with its own props, as the server threw it.
      undeclared: {
        agent: false,
        range: true,
        name: "RangeError",
        code: "EBROKE",
        keys: ["code", "retry"],
      },
      // Not a ToolError either: an Error that keeps the name it gave itself, as a property.
      impostor: {
        agent: false,
        error: true,
        name: "ToolError",
        code: "fake",
        keys: ["code", "name"],
        constructor: false,
      },
    });
  });
});
