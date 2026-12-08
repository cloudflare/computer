// Budgets on the `agent-small` backend: 12 capability calls, 16 KiB a call, 64 KiB of requests
// and of responses, 4 calls at once, and 1 second a call.

import { describe, expect, it } from "vitest";

import { answer, log, runId, start, status, toolCalls, value, waitingCall } from "./helpers";

const NAME = "limits";
const small = { backend: "agent-small" };

// Runs `body` and reports what it read before it failed, and how.
const collect = (body: string) => `
  import { edge, github, jira } from "agent:tools";
  export default async () => {
    const got = [];
    try {
      ${body}
    } catch (error) {
      return { got, error: error.message };
    }
    return { got };
  };
`;

describe("maxCapabilityCalls", () => {
  it("counts each step of pages(), where all() is one call", async () => {
    const pagesId = runId("pages-budget");
    expect(
      await value(
        NAME,
        collect(`for await (const page of edge.blob.pages({ pages: 20 })) got.push(page.page);`),
        {
          ...small,
          id: pagesId,
        },
      ),
    ).toEqual({
      // Starting it is one call, and each page another.
      got: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      error: "Workspace execution exceeds 12 capability calls.",
    });
    expect(await toolCalls(NAME, pagesId)).toEqual({ "edge.blob": 11 });

    const allId = runId("all-budget");
    expect(
      await value(
        NAME,
        `import { edge } from "agent:tools"; export default async () => (await edge.blob.all({ pages: 20 })).pages;`,
        {
          ...small,
          id: allId,
        },
      ),
    ).toBe(20);
    expect(await toolCalls(NAME, allId)).toEqual({ "edge.blob": 20 });
  });

  it("counts fallback calls, their sub-members and the client's alike", async () => {
    expect(
      await value(
        NAME,
        collect(`
          for (let i = 0; i < 4; i++) got.push((await github.get_issue({ owner: "o", repo: "r", issue_number: 1 })).number);
          for (let i = 0; i < 4; i++) got.push((await github.get_issue.raw({ owner: "o", repo: "r", issue_number: 2 })).structuredContent.number);
          for (let i = 0; i < 4; i++) got.push((await github.$.describe()).tools.length);
          got.push(await jira.search_issues({}));
        `),
        small,
      ),
    ).toEqual({
      got: [1, 1, 1, 1, 2, 2, 2, 2, 5, 5, 5, 5],
      error: "Workspace execution exceeds 12 capability calls.",
    });
  });

  // An answer that says "not yet", when a page takes longer than the call's deadline, isn't
  // counted, so six slow pages fit in the budget.
  it("doesn't count the calls a slow next() makes to ask again", async () => {
    const id = runId("slow-budget");
    const result = await value<{ got: number[]; error?: string }>(
      NAME,
      collect(
        `for await (const page of edge.slow_pages.pages({ delayMs: 1500, pages: 6 })) got.push(page.page);`,
      ),
      { ...small, id },
    );
    expect(result).toEqual({ got: [0, 1, 2, 3, 4, 5] });
  });

  // A pause and a replay don't reset the budget: the replayed calls count again.
  it("counts replayed calls again after a pause", async () => {
    const id = runId("replayed-budget");
    const state = await start(NAME, {
      ...small,
      id,
      source: collect(`
        for (let i = 0; i < 10; i++) got.push((await github.get_issue({ owner: "o", repo: "r", issue_number: 1 })).number);
        got.push((await github.merge_pull_request({ owner: "o", repo: "r", number: 1 })).merged);
        got.push((await github.get_issue({ owner: "o", repo: "r", issue_number: 2 })).number);
        got.push((await github.get_issue({ owner: "o", repo: "r", issue_number: 3 })).number);
      `),
    });
    const done = await answer(
      NAME,
      id,
      waitingCall(state).callId,
      { approved: true },
      "agent-small",
    );
    expect(done).toMatchObject({
      result: {
        value: {
          got: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, true, 2],
          error: "Workspace execution exceeds 12 capability calls.",
        },
      },
    });
  });
});

describe("byte budgets", () => {
  // The iterator's state stays with the host, so it doesn't count against the response budget:
  // state of 9 KB, from a 9 KB argument, runs out of calls before bytes.
  it("don't count an iterator's state", async () => {
    const filter = "y".repeat(9000);
    expect(
      await value(
        NAME,
        collect(
          `for await (const page of edge.blob.pages({ pages: 12, filter: "${filter}" })) got.push(page.page);`,
        ),
        small,
      ),
    ).toEqual({
      got: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      error: "Workspace execution exceeds 12 capability calls.",
    });
    expect(
      await value(
        NAME,
        `import { edge } from "agent:tools"; export default async () => (await edge.blob.all({ pages: 12, filter: "${filter}" })).pages;`,
        small,
      ),
    ).toBe(12);
  });

  it("refuses a page larger than a call can carry, from pages() and all() alike", async () => {
    expect(
      await value(
        NAME,
        collect(
          `for await (const page of edge.blob.pages({ size: 20000 })) got.push(page.items[0].length);`,
        ),
        small,
      ),
    ).toEqual({ got: [], error: expect.stringContaining("16384 bytes") });
    expect(
      await value(NAME, collect(`got.push((await edge.blob.all({ size: 20000 })).pages);`), small),
    ).toEqual({
      got: [],
      error: expect.stringContaining("16384 bytes"),
    });
  });

  it("refuses arguments larger than a call can carry before they reach the host", async () => {
    const id = runId("big-args");
    expect(
      await value(NAME, collect(`got.push(await edge["0"]({ text: "z".repeat(20000) }));`), {
        ...small,
        id,
      }),
    ).toEqual({ got: [], error: "Workspace capability request exceeds 16384 bytes." });
    expect(await toolCalls(NAME, id)).toEqual({});
  });
});

describe("many at once", () => {
  it("keeps sixty iterators open, each started, and closes them all when the run ends", async () => {
    const id = runId("many-open");
    expect(
      await value(
        NAME,
        `
          import { jira } from "agent:tools";
          export default async () => {
            const iterators = Array.from({ length: 60 }, () => jira.search_issues.pages({}));
            const pages = [];
            for (const iterator of iterators) pages.push((await iterator.next()).value.page);
            return pages.every((page) => page === 1) && pages.length;
          };
        `,
        { id },
      ),
    ).toBe(60);
    expect(await toolCalls(NAME, id)).toEqual({ "jira.search_issues": 60 });
    expect((await log(NAME, id)).closes).toHaveLength(60);
  });

  it("refuses calls past maxConcurrentCapabilityCalls rather than queueing them", async () => {
    const id = runId("concurrent");
    const result = await value<Record<string, number>>(
      NAME,
      `
        import { edge } from "agent:tools";
        export default async () => {
          const settled = await Promise.allSettled(Array.from({ length: 6 }, () => edge.slow_pages({ delayMs: 200 })));
          const counts = {};
          for (const item of settled) {
            const key = item.status === "fulfilled" ? "ok" : item.reason.message;
            counts[key] = (counts[key] ?? 0) + 1;
          }
          return counts;
        };
      `,
      { ...small, id },
    );
    expect(result).toEqual({
      ok: 4,
      "Workspace execution exceeds 4 concurrent capability calls.": 2,
    });
  });

  it("runs Promise.all over thirty fallback calls on the default backend", async () => {
    const id = runId("thirty");
    expect(
      await value(
        NAME,
        `
          import { github } from "agent:tools";
          export default async () => (await Promise.all(Array.from({ length: 30 }, (_, i) =>
            github.get_issue({ owner: "o", repo: "r", issue_number: (i % 7) + 1 })))).map((issue) => issue.number).join("");
        `,
        { id },
      ),
    ).toBe("123456712345671234567123456712");
    expect(await toolCalls(NAME, id)).toEqual({ "github.get_issue": 30 });
  });
});

describe("a slow next() that asks a person", () => {
  // A next() that's still preparing when its call's deadline comes answers "not yet", and the
  // isolate asks again in a new call. When the read then calls ctx.interrupt(), it waits in
  // the call asking at that moment, so the answer reaches it.
  it("waits for its answer, and reads the pages once it has it", async () => {
    const id = runId("slow-gated");
    const state = await start(NAME, {
      ...small,
      id,
      timeoutMs: 10_000,
      source: `
        import { edge } from "agent:tools";
        export default async () => {
          const got = [];
          for await (const page of edge.slow_gated_pages.pages({ delayMs: 1500 })) got.push(page.page);
          return got;
        };
      `,
    });
    const done = await answer(
      NAME,
      id,
      waitingCall(state).callId,
      { approved: true },
      "agent-small",
    );
    const settled = done.status === "running" ? await status(NAME, id, "agent-small") : done;
    expect(settled).toMatchObject({ status: "completed", result: { value: [0, 1, 2] } });
  });

  it("works when it asks before the call's deadline", async () => {
    const id = runId("fast-gated");
    const state = await start(NAME, {
      ...small,
      id,
      source: `
        import { edge } from "agent:tools";
        export default async () => {
          const got = [];
          for await (const page of edge.slow_gated_pages.pages({ delayMs: 200 })) got.push(page.page);
          return got;
        };
      `,
    });
    const done = await answer(
      NAME,
      id,
      waitingCall(state).callId,
      { approved: true },
      "agent-small",
    );
    expect(done).toMatchObject({ status: "completed", result: { value: [0, 1, 2] } });
  });
});
