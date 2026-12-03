// Every part of the interface, from code in the sandbox: the `agent` root module and
// `agent:tools`, as an agent would call them.

import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { answer, host, runId, start, status, toolCalls, value, waitingCall } from "./helpers";

const NAME = "interface";

describe("agent", () => {
  it("answers help and search", async () => {
    const id = runId("help");
    expect(
      await value(
        NAME,
        `
          import { help, search } from "agent";
          export default async () => ({
            overview: await help(),
            paging: await help("paging"),
            found: await search("list issues"),
            top: (await search("comments", 1)).map((tool) => tool.server + "." + tool.tool),
          });
        `,
        { id },
      ),
    ).toMatchObject({
      overview: expect.stringContaining('import { github } from "agent:tools"'),
      paging: expect.stringContaining(".all(args)"),
      found: expect.arrayContaining([
        expect.objectContaining({ server: "github", tool: "list_issues" }),
      ]),
      top: ["jira.issue.get-comments"],
    });
    // Neither asks a server.
    expect(await toolCalls(NAME, id)).toEqual({});
  });

  it("lists resources a page at a time, all at once, and reads them", async () => {
    const id = runId("resources");
    const result = await value<Record<string, unknown>>(
      NAME,
      `
        import { resources } from "agent";
        export default async () => {
          const first = await resources.list();
          const second = await resources.list({ cursor: first.nextCursor });
          const every = await resources.list.all();
          return {
            first: first.resources.map((r) => r.uri),
            second: second.resources.map((r) => r.uri),
            every: every.resources.map((r) => r.server + " " + r.uri),
            templates: await resources.templates(),
            readme: (await resources.read({ uri: "repo://cloudflare/computer/README.md" })).contents[0].text,
            types: [typeof resources, typeof resources.list, typeof resources.list.all, typeof resources.read],
          };
        };
      `,
      { id },
    );
    expect(result).toEqual({
      first: ["repo://cloudflare/computer/README.md"],
      second: ["repo://cloudflare/computer/AGENTS.md"],
      every: [
        "github repo://cloudflare/computer/README.md",
        "github repo://cloudflare/computer/AGENTS.md",
        "github repo://cloudflare/computer/CONTRIBUTING.md",
        "jira jira://project/COMP",
      ],
      templates: {
        resourceTemplates: [
          {
            server: "github",
            uriTemplate: "repo://{owner}/{repo}/{path}",
            name: "A file in a repository",
          },
        ],
      },
      readme: "# computer\n\nA durable workspace for agents.\n",
      types: ["object", "function", "function", "function"],
    });
    // list() read one page, list() another, list.all() every page: three of github's and one
    // of jira's.
    expect(await toolCalls(NAME, id)).toEqual({
      "github resources/list": 5,
      "jira resources/list": 1,
      "github resources/templates/list": 1,
      "github resources/read": 1,
    });
  });

  it("lists, gets and reads skills", async () => {
    expect(
      await value(
        NAME,
        `
          import { skills, ToolError } from "agent";
          export default async () => {
            let missing;
            try { await skills.get("nope"); } catch (error) { missing = [error instanceof ToolError, error.code]; }
            return {
              list: await skills.list(),
              triage: await skills.get("triage"),
              checklist: await skills.read("triage", "checklist.md"),
              main: await skills.read("release"),
              missing,
            };
          };
        `,
      ),
    ).toEqual({
      list: [
        { name: "triage", description: "Triage open GitHub issues against the Jira backlog." },
        { name: "release", description: "Cut a release once CI passes." },
      ],
      triage: {
        name: "triage",
        description: "Triage open GitHub issues against the Jira backlog.",
        files: ["SKILL.md", "checklist.md"],
      },
      checklist: "- [ ] labelled\n- [ ] owner\n",
      main: expect.stringContaining("# Release"),
      missing: [true, "not_found"],
    });
  });
});

describe("agent:tools", () => {
  it("calls tools by identifier and by any other name, with raw, all and pages", async () => {
    const id = runId("tools");
    const result = await value<Record<string, unknown>>(
      NAME,
      `
        import { github, jira } from "agent:tools";
        const repo = { owner: "cloudflare", repo: "computer" };
        export default async () => {
          const pages = [];
          for await (const page of github.list_issues.pages(repo)) pages.push(page.issues.map((i) => i.number));
          const jiraPages = [];
          for await (const page of jira.search_issues.pages({ jql: "project = COMP" })) jiraPages.push(page.page);
          return {
            issue: await github.get_issue({ ...repo, issue_number: 3 }),
            firstPage: await github.list_issues(repo),
            raw: await github.get_issue.raw({ ...repo, issue_number: 1 }),
            all: await github.list_issues.all({ ...repo, state: "open" }),
            pages,
            jira: await jira.search_issues.all({ jql: 'status = "To Do"' }),
            jiraPages,
            comments: await jira["issue.get-comments"]({ key: "COMP-1" }),
            commentsAll: await jira["issue.get-comments"].all({ key: "COMP-2" }),
            types: [typeof github, typeof github.list_issues, typeof github.list_issues.pages, typeof jira["issue.get-comments"].raw],
          };
        };
      `,
      { id },
    );
    expect(result).toMatchObject({
      issue: { number: 3, state: "closed" },
      firstPage: { issues: [{ number: 1 }, { number: 2 }], nextCursor: expect.any(String) },
      raw: {
        content: [{ type: "text", text: expect.stringContaining('"number":1') }],
        structuredContent: { number: 1 },
      },
      all: {
        issues: [{ number: 1 }, { number: 2 }, { number: 4 }, { number: 5 }, { number: 7 }],
        pages: 3,
      },
      pages: [[1, 2], [3, 4], [5, 6], [7]],
      jira: {
        issues: [
          { key: "COMP-4" },
          { key: "COMP-5" },
          { key: "COMP-6" },
          { key: "COMP-7" },
          { key: "COMP-8" },
        ],
        pages: 2,
      },
      jiraPages: [1, 2, 3],
      comments: { key: "COMP-1", comments: [{ author: "aron" }] },
      commentsAll: { key: "COMP-2" },
      types: ["object", "function", "function", "function"],
    });
    expect(await toolCalls(NAME, id)).toEqual({
      "github.list_issues": 1 + 3 + 4,
      "jira.search_issues": 3 + 2,
      "github.get_issue": 2,
      "jira.issue.get-comments": 2,
    });
  });

  it("serves each server's MCP client as $", async () => {
    const id = runId("client");
    expect(
      await value(
        NAME,
        `
          import { github, jira, edge } from "agent:tools";
          export default async () => ({
            server: github.$.server,
            description: jira.$.description,
            describe: await github.$.describe(),
            tool: await github.$.describe("merge_pull_request"),
            tools: (await jira.$.listTools()).tools.map((tool) => tool.name),
            page: await github.$.listResources(),
            every: (await github.$.listResources.all()).resources.length,
            read: await jira.$.readResource({ uri: "jira://project/COMP" }),
            prompts: await github.$.listPrompts(),
            prompt: await github.$.getPrompt({ name: "triage", arguments: { issue: "4" } }),
            ping: await github.$.request({ method: "ping" }),
            listed: (await github.$.request({ method: "tools/list" })).tools.length,
            thenTool: await edge.$.callTool({ name: "then", arguments: { a: 1 } }),
            thenRaw: (await edge.$.callTool.raw({ name: "toJSON" })).structuredContent,
            types: [typeof github.$, typeof github.$.describe, typeof github.$.listResources.all, typeof github.$.callTool.raw],
          });
        `,
        { id },
      ),
    ).toEqual({
      server: "github",
      description: "Jira: the COMP project's issues.",
      describe: {
        server: "github",
        description: "GitHub: issues, pull requests and code in cloudflare/computer.",
        tools: [
          "list_issues",
          "get_issue",
          "create_issue",
          "list_deploy_keys",
          "merge_pull_request",
        ],
      },
      tool: {
        server: "github",
        tool: "merge_pull_request",
        description: "Merge a pull request. A person approves each merge.",
        inputSchema: expect.objectContaining({ required: ["owner", "repo", "number"] }),
        paged: false,
        approval: true,
      },
      tools: ["search_issues", "issue.get-comments"],
      page: {
        resources: [
          {
            uri: "repo://cloudflare/computer/README.md",
            name: "README.md",
            mimeType: "text/markdown",
          },
        ],
        nextCursor: "1",
      },
      every: 3,
      read: {
        contents: [
          {
            uri: "jira://project/COMP",
            mimeType: "application/json",
            text: '{"key":"COMP","lead":"aron"}',
          },
        ],
      },
      prompts: {
        prompts: [
          {
            name: "triage",
            description: "Triage one issue.",
            arguments: [{ name: "issue", required: true }],
          },
        ],
      },
      prompt: {
        description: "Triage one issue.",
        messages: [
          {
            role: "user",
            content: { type: "text", text: "Triage issue #4: label it and say who should own it." },
          },
        ],
      },
      ping: {},
      listed: 5,
      thenTool: { tool: "then", args: { a: 1 } },
      thenRaw: { tool: "toJSON", args: {} },
      types: ["object", "function", "function", "function"],
    });
  });

  it("throws ToolError from agent:tools, caught with the class from agent", async () => {
    expect(
      await value(
        NAME,
        `
          import { ToolError } from "agent";
          import { github, ToolError as ToolsError } from "agent:tools";
          const caught = async (call) => { try { await call(); return "no error"; } catch (error) { return error; } };
          export default async () => {
            const failed = await caught(() => github.create_issue({ repo: "computer", title: "x" }));
            const missing = await caught(() => github.no_such_tool({}));
            const badArgs = await caught(() => github.list_issues("not an object"));
            const rpc = await caught(() => github.$.request({ method: "nope/nope" }));
            const shape = (error) => ({
              instance: error instanceof ToolError, tools: error instanceof ToolsError, isError: error instanceof Error,
              name: error.name, message: error.message, code: error.code, server: error.server, tool: error.tool,
            });
            return { same: ToolError === ToolsError, failed: shape(failed), missing: shape(missing), badArgs: shape(badArgs), rpc: shape(rpc) };
          };
        `,
      ),
    ).toEqual({
      same: true,
      failed: {
        instance: true,
        tools: true,
        isError: true,
        name: "ToolError",
        message: "github.create_issue: owner is required",
        code: "failed",
        server: "github",
        tool: "create_issue",
      },
      missing: {
        instance: true,
        tools: true,
        isError: true,
        name: "ToolError",
        message:
          'github has no tool "no_such_tool". Call search() or github.$.describe() to find one.',
        code: "not_found",
        server: "github",
        tool: "no_such_tool",
      },
      badArgs: expect.objectContaining({ instance: true, code: "invalid_arguments" }),
      rpc: expect.objectContaining({
        instance: true,
        code: "not_found",
        message: "github: Method not found: nope/nope",
      }),
    });
  });

  it("asks a person before a gated tool called through the client's request()", async () => {
    const id = runId("approve-request");
    const source = `
      import { github } from "agent:tools";
      export default async () =>
        github.$.request({
          method: "tools/call",
          params: { name: "merge_pull_request", arguments: { owner: "cloudflare", repo: "computer", number: 9 } },
        });
    `;
    const call = waitingCall(await start(NAME, { id, source }));
    expect(call.payload).toMatchObject({ kind: "approval", tool: "merge_pull_request" });
    expect(await toolCalls(NAME, id)).toEqual({});
  });

  it("asks a person before a gated tool, and resumes with the answer", async () => {
    const id = runId("approve");
    const source = `
      import { github, ToolError } from "agent:tools";
      export default async () => {
        const before = await github.get_issue({ owner: "cloudflare", repo: "computer", issue_number: 1 });
        try {
          const merged = await github.merge_pull_request({ owner: "cloudflare", repo: "computer", number: 9 });
          return { before: before.number, merged };
        } catch (error) {
          if (!(error instanceof ToolError)) throw error;
          return { before: before.number, denied: { code: error.code, actionId: error.actionId, note: error.note } };
        }
      };
    `;
    const waiting = await start(NAME, { id, source });
    const call = waitingCall(waiting);
    expect(call.payload).toEqual({
      kind: "approval",
      server: "github",
      tool: "merge_pull_request",
      arguments: { owner: "cloudflare", repo: "computer", number: 9 },
    });
    // Still waiting when asked again.
    expect(waitingCall(await status(NAME, id)).callId).toBe(call.callId);
    const done = await answer(NAME, id, call.callId, { approved: true });
    expect(done).toMatchObject({
      status: "completed",
      result: { value: { before: 1, merged: { merged: true, number: 9 } } },
    });
    // The first scope's get_issue was answered from the journal in the second.
    expect(await toolCalls(NAME, id)).toEqual({
      "github.get_issue": 1,
      "github.merge_pull_request": 1,
    });

    const deniedId = runId("deny");
    const denied = await answer(
      NAME,
      deniedId,
      waitingCall(await start(NAME, { id: deniedId, source })).callId,
      { approved: false, note: "not on a Friday" },
    );
    expect(denied).toMatchObject({
      status: "completed",
      result: {
        value: {
          before: 1,
          denied: {
            code: "action_denied",
            actionId: expect.stringMatching(new RegExp(`^${deniedId}:\\d+$`)),
            note: "not on a Friday",
          },
        },
      },
    });
    expect(await toolCalls(NAME, deniedId)).toEqual({ "github.get_issue": 1 });
  });
});

describe("the HTTP routes", () => {
  it("runs code, reports a wait and takes its answer", async () => {
    const post = (path: string, body: unknown) =>
      SELF.fetch(`https://example.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect(await (await SELF.fetch("https://example.test/")).text()).toContain(
      "POST /a/<name>/runs",
    );
    const started = await post("/a/http/runs", {
      id: "http-run",
      source: `
        import { github } from "agent:tools";
        export default async (input) => github.merge_pull_request({ owner: "cloudflare", repo: "computer", number: input.number });
      `,
      input: { number: 3 },
    });
    expect(started.status).toBe(200);
    const waiting = (await started.json()) as {
      status: string;
      waiting: Array<{ callId: string }>;
    };
    expect(waiting.status).toBe("waiting");
    const pending = (await (
      await SELF.fetch("https://example.test/a/http/pending")
    ).json()) as unknown[];
    expect(pending).toEqual([expect.objectContaining({ id: "http-run", backend: "agent" })]);
    const answered = await post("/a/http/runs/http-run/answer", {
      callId: waiting.waiting[0].callId,
      value: { approved: true },
    });
    expect(await answered.json()).toMatchObject({
      status: "completed",
      result: { value: { merged: true, number: 3 } },
    });
    expect(
      await (await SELF.fetch("https://example.test/a/http/runs/http-run")).json(),
    ).toMatchObject({
      status: "completed",
    });
    expect((await post("/a/http/runs", {})).status).toBe(400);
  });
});

describe("the description", () => {
  it("tells a model about both modules, in their authors' words", async () => {
    const text = await host("description").description();
    const lines = text.split("\n");
    const agent = lines.find((line) => line.startsWith("- `agent`:"));
    const tools = lines.find((line) => line.startsWith("- `agent:tools`:"));
    expect(agent).toBe(
      "- `agent`: the agent's own API. `help(topic?)` explains how to work here. `search(words)` finds tools on every server, best first, as `{ server, tool, description }`. `resources` lists and reads every server's resources: `resources.list({ cursor })` for a page, `resources.list.all()` for every one, `for await (const page of resources.list.pages())`, `resources.templates()` and `resources.read({ uri })`. `skills` holds instructions for tasks: `skills.list()`, `skills.get(name)`, `skills.read(name, path?)` and `for await (const { path, text } of skills.files(name))`. `ToolError` is the class every tool failure throws, with `code`, `actionId` and `note`.",
    );
    expect(tools).toContain("- `agent:tools`: one object per MCP server: `github` (GitHub:");
    expect(tools).toContain("`.pages(args)`");
    // Only the two modules and the filesystem; nothing hidden.
    expect(lines.filter((line) => line.startsWith("- `"))).toEqual([
      expect.stringMatching(/^- `node:fs\/promises`/),
      agent,
      tools,
    ]);
    expect(text).toContain("Node.js built-ins");
  });
});
