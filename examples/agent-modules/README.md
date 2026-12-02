# agent-modules example

A Cloudflare Worker + Durable Object that serves the interface Managed Agents gives the code
its agents write, from codemode host modules alone: a root module, `agent`, and `agent:tools`,
with one object per MCP server. The servers are fakes that live in the Worker
([`src/servers.ts`](src/servers.ts)), so nothing here reaches the network.

```js
import { help, search, resources, skills, ToolError } from "agent";
import { github, jira } from "agent:tools";

const issue = await github.get_issue({ owner: "cloudflare", repo: "computer", issue_number: 1 });
const open = await github.list_issues.all({ owner: "cloudflare", repo: "computer", state: "open" });
for await (const page of jira.search_issues.pages({ jql: "project = COMP" })) {
  if (page.issues.some((task) => task.status === "Done")) break;
}
const comments = await jira["issue.get-comments"]({ key: "COMP-1" });
const docs = await github.$.describe("list_issues");
```

## What it uses

Everything below is a feature of `createCodemodeModule()`; see
[docs/17_isolate_javascript.md](../../docs/17_isolate_javascript.md#codemode-modules).

| In code | How it's built | File |
| --- | --- | --- |
| `import … from "agent"` | the root module, named the backend's `scheme` | [`backend.ts`](src/backend.ts) |
| `resources`, `skills` | exported objects | [`agent.ts`](src/agent.ts) |
| `resources.list(…)`, `resources.list.all()` | a `callable()` member with a method | [`agent.ts`](src/agent.ts) |
| `resources.list.pages()`, `skills.files(name)` | `iterable()`s: a callable's, and a member | [`agent.ts`](src/agent.ts) |
| `github`, `jira`, `edge`, `ci` | exported objects of one kind, `Server` | [`tools.ts`](src/tools.ts) |
| `github.<any tool>(args)` | the `fallback` member, a callable | [`tools.ts`](src/tools.ts) |
| `.raw`, `.all`, `.pages` | the callable's methods and iterator | [`tools.ts`](src/tools.ts) |
| `github.$` | a `field()` holding another object, a `Client` | [`tools.ts`](src/tools.ts) |
| `ToolError` | `codemodeError()`, exported by both modules | [`errors.ts`](src/errors.ts) |
| `github.merge_pull_request(…)` waits for a person | `ctx.interrupt()` | [`tools.ts`](src/tools.ts) |

Every run is replayable (`onInterrupt: "replay"`): a tool that asks a person pauses the run,
and an answer resumes it, replayed from the journal up to the call that waited. A `.pages()`
iterator keeps its place in its state, which every answer journals, so a run that resumes after
a pause or a restart reads the next page, not the first. `.all()` reads every page on the host
in one call, so a replay doesn't read any page again.

## The programs agents write

Find a tool, then call it:

```js
import { search } from "agent";
import { jira } from "agent:tools";

export default async function () {
  const [best] = await search("comments");               // { server: "jira", tool: "issue.get-comments", … }
  return jira[best.tool]({ key: "COMP-1" });
}
```

Read every page in one step, or stop early:

```js
import { github } from "agent:tools";

export default async function () {
  const repo = { owner: "cloudflare", repo: "computer" };
  const { issues, pages } = await github.list_issues.all({ ...repo, state: "open" });
  for await (const page of github.list_issues.pages(repo)) {
    const found = page.issues.find((issue) => issue.title.includes("deploy"));
    if (found) return found;                             // break and return close the iterator
  }
  return { open: issues.length, pages };
}
```

Use a server's MCP client for what tools don't cover:

```js
import { github, edge } from "agent:tools";

export default async function () {
  const readme = await github.$.readResource({ uri: "repo://cloudflare/computer/README.md" });
  const prompt = await github.$.getPrompt({ name: "triage", arguments: { issue: "4" } });
  // A tool named then, toJSON, constructor or $ can't be reached as a property.
  const then = await edge.$.callTool({ name: "then", arguments: {} });
  return { readme: readme.contents[0].text, prompt, then };
}
```

Handle a failure, or a person saying no:

```js
import { ToolError } from "agent";
import { github } from "agent:tools";

export default async function () {
  try {
    return await github.merge_pull_request({ owner: "cloudflare", repo: "computer", number: 9 });
  } catch (error) {
    if (error instanceof ToolError && error.code === "action_denied") return `denied: ${error.note}`;
    throw error;
  }
}
```

Read resources and skills:

```js
import { resources, skills } from "agent";

export default async function () {
  const every = await resources.list.all();
  const steps = await skills.read("triage");
  const files = [];
  for await (const { path } of skills.files("triage")) files.push(path);
  return { resources: every.resources.length, steps, files };
}
```

## HTTP surface

```
GET  /description?backend=agent           what a model is told about the modules
POST /a/<name>/runs                       { source, input?, id?, backend?, timeoutMs? } → run state
GET  /a/<name>/runs/<id>?backend=agent    run state
POST /a/<name>/runs/<id>/answer           { callId, value, backend? } → run state
GET  /a/<name>/pending                    calls waiting for an answer
```

A run state is `{ status: "waiting", waiting: [{ callId, payload }] }` while a call waits for
an answer, or `{ status, result }` once the run has finished. Answer an approval with
`{ "approved": true }`, or `{ "approved": false, "note": "…" }`.

`backend` is `agent`, with the backend's default limits, or `agent-small`, with 12 calls, 16 KiB
a call, 64 KiB of requests and of responses, 4 calls at once and a 1 second call deadline, for
the budget tests.

## Run it locally

```sh
npm run dev --workspace @example/computer-agent-modules

curl -s localhost:8787/a/demo/runs -H 'content-type: application/json' -d '{
  "source": "import { github } from \"agent:tools\"; export default () => github.list_issues.all({ owner: \"cloudflare\", repo: \"computer\" });"
}'
```

## Tests

```sh
npm test --workspace @example/computer-agent-modules
```

The suite runs in workerd through `@cloudflare/vitest-pool-workers`, against the Worker in
`wrangler.jsonc`. The fake servers log every request they get, by run, and `.pages()` logs
each iterator it closes early, so a test can tell what a replay didn't send again.

- [`interface.test.ts`](test/interface.test.ts): every part of `agent` and `agent:tools`, the
  approval flow, the HTTP routes and the description a model sees.
- [`replay.test.ts`](test/replay.test.ts): pauses in the middle of `.pages()` and `.all()`,
  approvals asked for inside `next()`, iterators kept across a pause, restarts while waiting
  and while a call is in flight, `break` and `return()`, nested and concurrent iterators.
- [`edges.test.ts`](test/edges.test.ts): tool names such as `__proto__`, `hasOwnProperty`, `123`,
  `résumé`, `a.b-c` and `""`; reserved keys and symbols; what `typeof`, `JSON.stringify`,
  `await`, `using` and `console.log` do with objects and callables.
- [`errors.test.ts`](test/errors.test.ts): `ToolError` across modules, live and replayed,
  errors that aren't ToolErrors, and errors inside an iterator.
- [`limits.test.ts`](test/limits.test.ts): call, byte and concurrency budgets with iterators
  and fallbacks, large iterator state, many iterators open at once.
