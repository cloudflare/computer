// Runs that pause, resume and restart part way through an iteration. Each test checks the
// servers' log: a replay answers what came before the wait from the journal, so every request
// reaches a server once, and no page is read twice.

import { describe, expect, it } from "vitest";

import {
  answer,
  log,
  restart,
  run,
  runId,
  start,
  status,
  toolArgs,
  toolCalls,
  until,
  value,
  waitingCall,
} from "./helpers";

const NAME = "replay";

describe("a pause", () => {
  it("in the middle of pages() replays the pages before it and reads the rest live", async () => {
    const id = runId("pages-pause");
    const state = await start(NAME, {
      id,
      source: `
        import { github } from "agent:tools";
        export default async () => {
          const seen = [];
          for await (const page of github.list_issues.pages({ owner: "cloudflare", repo: "computer" })) {
            seen.push(page.issues.map((issue) => issue.number));
            if (seen.length === 2) await github.merge_pull_request({ owner: "cloudflare", repo: "computer", number: 1 });
          }
          return seen;
        };
      `,
    });
    const done = await answer(NAME, id, waitingCall(state).callId, { approved: true });
    expect(done).toMatchObject({
      status: "completed",
      result: { value: [[1, 2], [3, 4], [5, 6], [7]] },
    });
    expect(await toolArgs(NAME, id)).toEqual([
      ["github.list_issues", { owner: "cloudflare", repo: "computer" }],
      ["github.list_issues", { owner: "cloudflare", repo: "computer", cursor: "Mg==" }],
      ["github.merge_pull_request", { owner: "cloudflare", repo: "computer", number: 1 }],
      ["github.list_issues", { owner: "cloudflare", repo: "computer", cursor: "NA==" }],
      ["github.list_issues", { owner: "cloudflare", repo: "computer", cursor: "Ng==" }],
    ]);
    // It ran to the end, so nothing was closed early.
    expect((await log(NAME, id)).closes).toEqual([]);
  });

  it("while all() is in flight lets it finish, and replays it whole", async () => {
    const id = runId("all-pause");
    const state = await start(NAME, {
      id,
      source: `
        import { github, jira } from "agent:tools";
        export default async () => {
          const [all, merged] = await Promise.all([
            jira.search_issues.all({ jql: "project = COMP", perPage: 2 }),
            github.merge_pull_request({ owner: "cloudflare", repo: "computer", number: 2 }),
          ]);
          return { keys: all.issues.map((issue) => issue.key), pages: all.pages, merged: merged.merged };
        };
      `,
    });
    const done = await answer(NAME, id, waitingCall(state).callId, { approved: true });
    expect(done).toMatchObject({
      status: "completed",
      result: {
        value: {
          keys: Array.from({ length: 8 }, (_, i) => `COMP-${i + 1}`),
          pages: 4,
          merged: true,
        },
      },
    });
    expect(await toolCalls(NAME, id)).toEqual({
      "jira.search_issues": 4,
      "github.merge_pull_request": 1,
    });
  });

  it("asked for by a page itself, inside next(), reads that page once it's answered", async () => {
    const id = runId("gated-pages");
    const state = await start(NAME, {
      id,
      source: `
        import { github } from "agent:tools";
        export default async () => {
          const keys = [];
          for await (const page of github.list_deploy_keys.pages({ owner: "cloudflare", repo: "computer" })) keys.push(...page.keys);
          return keys;
        };
      `,
    });
    expect(waitingCall(state).payload).toMatchObject({ tool: "list_deploy_keys" });
    const done = await answer(NAME, id, waitingCall(state).callId, { approved: true });
    // One approval, kept in the iterator's state, covers every page.
    expect(done).toMatchObject({
      status: "completed",
      result: { value: ["deploy", "ci", "mirror", "backup", "docs"] },
    });
    expect(await toolCalls(NAME, id)).toEqual({ "github.list_deploy_keys": 3 });
  });

  it("asked for inside all() reads every page once it's answered", async () => {
    const id = runId("gated-all");
    const state = await start(NAME, {
      id,
      source: `
        import { github } from "agent:tools";
        export default async () => (await github.list_deploy_keys.all({ owner: "cloudflare", repo: "computer" })).keys;
      `,
    });
    const done = await answer(NAME, id, waitingCall(state).callId, { approved: true });
    expect(done).toMatchObject({ result: { value: ["deploy", "ci", "mirror", "backup", "docs"] } });
    expect(await toolCalls(NAME, id)).toEqual({ "github.list_deploy_keys": 3 });
  });

  it("keeps an iterator made before it, which carries on after it", async () => {
    const id = runId("iterator-across");
    const state = await start(NAME, {
      id,
      source: `
        import { github, jira } from "agent:tools";
        export default async () => {
          const issues = github.list_issues.pages({ owner: "cloudflare", repo: "computer", per_page: 3 });
          const tasks = jira.search_issues.pages({ jql: "project = COMP" });
          const first = [(await issues.next()).value.issues.length, (await tasks.next()).value.page];
          await github.merge_pull_request({ owner: "cloudflare", repo: "computer", number: 3 });
          const second = [(await issues.next()).value.issues.length, (await tasks.next()).value.page];
          await issues.return();
          await tasks.return();
          return { first, second, after: [await issues.next(), await tasks.next()] };
        };
      `,
    });
    const done = await answer(NAME, id, waitingCall(state).callId, { approved: true });
    expect(done).toMatchObject({
      status: "completed",
      result: { value: { first: [3, 1], second: [3, 2], after: [{ done: true }, { done: true }] } },
    });
    expect(await toolCalls(NAME, id)).toEqual({
      "github.list_issues": 2,
      "jira.search_issues": 2,
      "github.merge_pull_request": 1,
    });
    // Each was closed once, after two pages, though the second scope replayed their starts.
    expect((await log(NAME, id)).closes).toEqual([
      { run: id, server: "github", tool: "list_issues", read: 2 },
      { run: id, server: "jira", tool: "search_issues", read: 2 },
    ]);
  });

  it("two in one run each resume where they were", async () => {
    const id = runId("two-pauses");
    const first = await start(NAME, {
      id,
      source: `
        import { github } from "agent:tools";
        const repo = { owner: "cloudflare", repo: "computer" };
        export default async () => {
          const pages = github.list_issues.pages(repo);
          const read = [];
          read.push((await pages.next()).value.issues[0].number);
          await github.merge_pull_request({ ...repo, number: 1 });
          read.push((await pages.next()).value.issues[0].number);
          await github.merge_pull_request({ ...repo, number: 2 });
          for await (const page of pages) read.push(page.issues[0].number);
          return read;
        };
      `,
    });
    const second = await answer(NAME, id, waitingCall(first).callId, { approved: true });
    expect(waitingCall(second).payload).toMatchObject({ arguments: { number: 2 } });
    const done = await answer(NAME, id, waitingCall(second).callId, { approved: true });
    expect(done).toMatchObject({ result: { value: [1, 3, 5, 7] } });
    expect(await toolCalls(NAME, id)).toEqual({
      "github.list_issues": 4,
      "github.merge_pull_request": 2,
    });
  });
});

it("replays every kind of call made before a pause from the journal", async () => {
  const id = runId("everything");
  const state = await start(NAME, {
    id,
    source: `
      import { help, search, resources, skills } from "agent";
      import { github, jira, edge } from "agent:tools";
      export default async () => {
        const resourcePages = resources.list.pages();
        const files = skills.files("triage");
        const before = {
          help: (await help("paging")).length > 0,
          found: (await search("comments")).length,
          resources: (await resources.list.all()).resources.length,
          firstPage: (await resourcePages.next()).value.resources[0].uri,
          firstFile: (await files.next()).value.path,
          clientAll: (await github.$.listResources.all()).resources.length,
          prompt: (await github.$.getPrompt({ name: "triage", arguments: { issue: "1" } })).messages.length,
          raw: (await jira["issue.get-comments"].raw({ key: "COMP-1" })).isError ?? false,
          edge: (await edge.$.callTool({ name: "then" })).tool,
        };
        await github.merge_pull_request({ owner: "o", repo: "r", number: 1 });
        return {
          before,
          after: {
            secondPage: (await resourcePages.next()).value.resources[0].uri,
            secondFile: (await files.next()).value.path,
          },
        };
      };
    `,
  });
  const done = await answer(NAME, id, waitingCall(state).callId, { approved: true });
  expect(done).toMatchObject({
    status: "completed",
    result: {
      value: {
        before: {
          help: true,
          found: 1,
          resources: 4,
          firstPage: "repo://cloudflare/computer/README.md",
          firstFile: "SKILL.md",
          clientAll: 3,
          prompt: 1,
          raw: false,
          edge: "then",
        },
        after: { secondPage: "repo://cloudflare/computer/AGENTS.md", secondFile: "checklist.md" },
      },
    },
  });
  expect(await toolCalls(NAME, id)).toEqual({
    // all(): three pages and jira's one; pages(): the first page, then the second after the wait;
    // the client's all(): three more.
    "github resources/list": 3 + 1 + 3 + 1,
    "jira resources/list": 1,
    "github prompts/get": 1,
    "jira.issue.get-comments": 1,
    "edge.then": 1,
    "github.merge_pull_request": 1,
  });
});

describe("a restart", () => {
  it("while a run waits for an answer keeps the iterator's place", async () => {
    const name = "restart-waiting";
    const id = runId("restart-waiting");
    const state = await start(name, {
      id,
      source: `
        import { github } from "agent:tools";
        export default async () => {
          const seen = [];
          for await (const page of github.list_issues.pages({ owner: "cloudflare", repo: "computer" })) {
            seen.push(page.issues.length);
            if (seen.length === 1) await github.merge_pull_request({ owner: "cloudflare", repo: "computer", number: 4 });
          }
          return seen;
        };
      `,
    });
    const call = waitingCall(state);
    await restart(name);
    expect(waitingCall(await status(name, id)).callId).toBe(call.callId);
    const done = await answer(name, id, call.callId, { approved: true });
    expect(done).toMatchObject({ status: "completed", result: { value: [2, 2, 2, 1] } });
    expect(await toolCalls(name, id)).toEqual({
      "github.list_issues": 4,
      "github.merge_pull_request": 1,
    });
  });

  it("in the middle of an iteration resumes it live from its last journaled page", async () => {
    const name = "restart-live";
    const id = runId("restart-live");
    const build = `build-${id}`;
    // Started, not awaited: the run waits on the build, which the second run finishes. The
    // restart breaks this request.
    const started = start(name, {
      id,
      source: `
        import { ci, github, jira } from "agent:tools";
        export default async () => {
          const seen = [];
          const tasks = jira.search_issues.pages({ jql: "project = COMP" });
          for await (const page of github.list_issues.pages({ owner: "cloudflare", repo: "computer" })) {
            seen.push("gh" + page.issues[0].number);
            const task = await tasks.next();
            if (!task.done) seen.push("jira" + task.value.page);
            if (seen.length === 4) await ci.wait_for_build({ build: "${build}" });
          }
          return seen;
        };
      `,
    }).catch(() => undefined);
    await until(
      async () => (await toolCalls(name, id))["ci.wait_for_build"] === 1,
      "the run to wait on its build",
    );
    await restart(name);
    await started;
    // Any call to the backend resumes the run, which replays to the build and waits on it again.
    const finisher = await run(
      name,
      `
      import { ci } from "agent:tools";
      export default async () => ci.finish_build({ build: "${build}" });
    `,
    );
    expect(finisher.status, finisher.stderr).toBe("completed");
    expect(await status(name, id)).toMatchObject({
      status: "completed",
      result: { value: ["gh1", "jira1", "gh3", "jira2", "gh5", "jira3", "gh7"] },
    });
    // The build was in flight at the restart, so it ran again; every page was read once.
    expect(await toolCalls(name, id)).toEqual({
      "github.list_issues": 4,
      "jira.search_issues": 3,
      "ci.wait_for_build": 2,
    });
  });
});

describe("iterators", () => {
  it("close on break, on return(), and when the loop's body throws", async () => {
    const id = runId("close");
    const result = await value<Record<string, unknown>>(
      NAME,
      `
        import { github, jira } from "agent:tools";
        const repo = { owner: "cloudflare", repo: "computer" };
        export default async () => {
          const broke = [];
          for await (const page of github.list_issues.pages(repo)) {
            broke.push(page.issues.length);
            if (broke.length === 2) break;
          }
          const explicit = jira.search_issues.pages({});
          const one = await explicit.next();
          const returned = await explicit.return("bye");
          const afterReturn = await explicit.next();
          let thrown;
          try {
            for await (const page of jira.search_issues.pages({ perPage: 1 })) throw new Error("stop at " + page.page);
          } catch (error) {
            thrown = error.message;
          }
          // Never started: no host call, nothing to close.
          const unused = github.list_issues.pages(repo);
          const unusedReturn = await unused.return();
          // Run to its end, then returned: nothing to close either.
          const finished = jira.search_issues.pages({ perPage: 8 });
          const pages = [];
          for (let step = await finished.next(); !step.done; step = await finished.next()) pages.push(step.value.page);
          await finished.return();
          return { broke, one: one.value.page, returned, afterReturn, thrown, unusedReturn, pages };
        };
      `,
      { id },
    );
    expect(result).toEqual({
      broke: [2, 2],
      one: 1,
      returned: { done: true, value: "bye" },
      afterReturn: { done: true },
      thrown: "stop at 1",
      unusedReturn: { done: true },
      pages: [1],
    });
    expect((await log(NAME, id)).closes).toEqual([
      { run: id, server: "github", tool: "list_issues", read: 2 },
      { run: id, server: "jira", tool: "search_issues", read: 1 },
      { run: id, server: "jira", tool: "search_issues", read: 1 },
    ]);
    expect(await toolCalls(NAME, id)).toEqual({ "github.list_issues": 2, "jira.search_issues": 3 });
  });

  it("over two servers nest, and run side by side", async () => {
    const id = runId("nested");
    const result = await value<Record<string, unknown>>(
      NAME,
      `
        import { github, jira } from "agent:tools";
        const repo = { owner: "cloudflare", repo: "computer" };
        const collect = async (iterator, pick) => { const out = []; for await (const page of iterator) out.push(pick(page)); return out; };
        export default async () => {
          const nested = [];
          for await (const issues of github.list_issues.pages({ ...repo, per_page: 4 })) {
            for await (const tasks of jira.search_issues.pages({ perPage: 4 })) {
              nested.push(issues.issues[0].number + "/" + tasks.issues[0].key);
            }
          }
          const [a, b, c] = await Promise.all([
            collect(github.list_issues.pages(repo), (page) => page.issues.length),
            collect(jira.search_issues.pages({}), (page) => page.page),
            collect(github.list_issues.pages({ ...repo, state: "closed", per_page: 1 }), (page) => page.issues[0].number),
          ]);
          return { nested, a, b, c };
        };
      `,
      { id },
    );
    expect(result).toEqual({
      nested: ["1/COMP-1", "1/COMP-5", "5/COMP-1", "5/COMP-5"],
      a: [2, 2, 2, 1],
      b: [1, 2, 3],
      c: [3, 6],
    });
    expect(await toolCalls(NAME, id)).toEqual({
      "github.list_issues": 2 + 4 + 2,
      "jira.search_issues": 4 + 3,
    });
  });
});

describe("Promise.all", () => {
  it("over as many fallback calls as run at once replays them all from the journal", async () => {
    const id = runId("many");
    const state = await start(NAME, {
      id,
      source: `
        import { github, jira } from "agent:tools";
        export default async () => {
          const issues = await Promise.all(Array.from({ length: 7 }, (_, i) =>
            github.get_issue({ owner: "cloudflare", repo: "computer", issue_number: i + 1 })));
          const comments = await Promise.all(Array.from({ length: 8 }, (_, i) =>
            jira["issue.get-comments"]({ key: "COMP-" + (i + 1) })));
          await github.merge_pull_request({ owner: "cloudflare", repo: "computer", number: 5 });
          return { issues: issues.map((issue) => issue.number), comments: comments.map((c) => c.key) };
        };
      `,
    });
    const done = await answer(NAME, id, waitingCall(state).callId, { approved: true });
    expect(done).toMatchObject({
      result: {
        value: {
          issues: [1, 2, 3, 4, 5, 6, 7],
          comments: Array.from({ length: 8 }, (_, i) => `COMP-${i + 1}`),
        },
      },
    });
    expect(await toolCalls(NAME, id)).toEqual({
      "github.get_issue": 7,
      "jira.issue.get-comments": 8,
      "github.merge_pull_request": 1,
    });
  });
});
