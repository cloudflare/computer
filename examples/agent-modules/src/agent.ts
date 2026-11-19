// `agent`, the root module: the agent's own API. `help` and `search` are functions, `resources`
// and `skills` are exported objects, and `ToolError` is the error class every tool failure throws.

import {
  callable,
  createCodemodeModule,
  iterator,
  type WorkspaceModuleCallContext,
  type WorkspaceRuntimeValue,
} from "@cloudflare/computer";

import { ToolError, toolError } from "./errors";
import { isObject, type Json, SERVERS } from "./servers";
import { request } from "./tools";

const HELP: Readonly<Record<string, string>> = {
  overview: [
    'Import tools from `agent:tools`, one object per server: `import { github } from "agent:tools"`.',
    "Find a tool with `search(words)`, or read a server's with `github.$.describe()`.",
    'Call a tool as `await github.list_issues({ owner: "cloudflare", repo: "computer" })`.',
    "Read every page with `.all(args)`, or page by page with `for await (const page of github.list_issues.pages(args))`.",
    "Failures throw `ToolError`: check `error.code`.",
    'More: help("paging"), help("errors"), help("approvals").',
  ].join("\n"),
  paging:
    "`.all(args)` reads every page on the host and returns them merged, as `{ <items>: [...], pages }`, in one step. `.pages(args)` gives one page per step: stop with `break` once you have what you need.",
  errors:
    "Every tool failure is a `ToolError`, from `agent` or `agent:tools`. `code` is `failed`, `not_found`, `invalid_arguments`, `action_denied`, `rpc_error` or `too_many_pages`.",
  approvals:
    'Some tools ask a person first, such as `github.merge_pull_request`. The run waits for the answer. A denial throws `ToolError` with `code: "action_denied"`, `actionId` and the person\'s `note`.',
};

const SKILLS: ReadonlyArray<{
  name: string;
  description: string;
  files: Readonly<Record<string, string>>;
}> = [
  {
    name: "triage",
    description: "Triage open GitHub issues against the Jira backlog.",
    files: {
      "SKILL.md":
        '# Triage\n\n1. `github.list_issues.all({ owner, repo, state: "open" })`.\n2. `jira.search_issues.all({ jql })`.\n3. Link each issue to its task.\n',
      "checklist.md": "- [ ] labelled\n- [ ] owner\n",
    },
  },
  {
    name: "release",
    description: "Cut a release once CI passes.",
    files: {
      "SKILL.md":
        "# Release\n\nWait for the build with `ci.wait_for_build({ build })`, then merge with `github.merge_pull_request`.\n",
    },
  },
];

// The servers in order, for a cursor that walks every server's resources.
const ORDER = [...SERVERS.keys()];

// A `resources.list` cursor: which server, and that server's own cursor.
function encodeCursor(index: number, cursor: string | null): string {
  return btoa(JSON.stringify([index, cursor]));
}

function decodeCursor(cursor: unknown): [number, string | null] {
  if (cursor === undefined || cursor === null) return [0, null];
  try {
    const [index, inner] = JSON.parse(atob(String(cursor))) as [number, string | null];
    if (Number.isInteger(index) && index >= 0 && index <= ORDER.length) return [index, inner];
  } catch {
    // Reported below.
  }
  throw toolError(`resources.list: ${JSON.stringify(cursor)} isn't a cursor it gave.`, {
    code: "invalid_arguments",
  });
}

// The first server from `index` on that has resources to list.
function listable(index: number): number {
  let at = index;
  while (at < ORDER.length && (SERVERS.get(ORDER[at])?.definition.resources ?? []).length === 0) {
    at += 1;
  }
  return at;
}

async function listPage(params: unknown, ctx: WorkspaceModuleCallContext): Promise<Json> {
  const [start, cursor] = decodeCursor(isObject(params) ? params.cursor : undefined);
  const index = listable(start);
  const inner = index === start ? cursor : null;
  if (index >= ORDER.length) return { resources: [] };
  const name = ORDER[index];
  const page = (await request(
    name,
    "resources/list",
    inner === null ? {} : { cursor: inner },
    ctx,
  )) as {
    resources: Array<Record<string, Json>>;
    nextCursor?: string;
  };
  const following = listable(index + 1);
  const next =
    page.nextCursor !== undefined
      ? encodeCursor(index, page.nextCursor)
      : following < ORDER.length
        ? encodeCursor(following, null)
        : undefined;
  return {
    resources: page.resources.map((resource) => ({ server: name, ...resource })),
    ...(next === undefined ? {} : { nextCursor: next }),
  };
}

const agent = createCodemodeModule({
  name: "agent",
  description: [
    "the agent's own API.",
    "`help(topic?)` explains how to work here.",
    "`search(words)` finds tools on every server, best first, as `{ server, tool, description }`.",
    "`resources` lists and reads every server's resources: `resources.list({ cursor })` for a page, `resources.list.all()` for every one, `for await (const page of resources.list.pages())`, `resources.templates()` and `resources.read({ uri })`.",
    "`skills` holds instructions for tasks: `skills.list()`, `skills.get(name)`, `skills.read(name, path?)` and `for await (const { path, text } of skills.files(name))`.",
    "`ToolError` is the class every tool failure throws, with `code`, `actionId` and `note`.",
  ].join(" "),
});

/** Every server's resources, as one listing. */
export const Resources = agent.define("Resources", () => ({
  list: callable(async (args, ctx) => listPage(args[0], ctx), {
    all: async (_args, ctx) => {
      const resources: Json[] = [];
      let cursor: string | undefined;
      do {
        const page = (await listPage(cursor === undefined ? {} : { cursor }, ctx)) as {
          resources: Json[];
          nextCursor?: string;
        };
        resources.push(...page.resources);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return { resources };
    },
    // One page per step, from the cursor the state carries.
    pages: iterator<{ cursor: string | null; done: boolean }, Json>({
      start: ([params]) => ({
        cursor: isObject(params) && typeof params.cursor === "string" ? params.cursor : null,
        done: false,
      }),
      async next({ cursor, done }, ctx) {
        if (done) return { done: true };
        const page = (await listPage(cursor === null ? {} : { cursor }, ctx)) as {
          nextCursor?: string;
        };
        return {
          value: page as Json,
          state: { cursor: page.nextCursor ?? null, done: page.nextCursor === undefined },
        };
      },
    }),
  }),
  templates: async (_args, ctx) => {
    const templates: Json[] = [];
    for (const [name, item] of SERVERS) {
      if ((item.definition.templates ?? []).length === 0) continue;
      const page = (await request(name, "resources/templates/list", {}, ctx)) as {
        resourceTemplates: Array<Record<string, Json>>;
      };
      templates.push(...page.resourceTemplates.map((template) => ({ server: name, ...template })));
    }
    return { resourceTemplates: templates };
  },
  read: async (args, ctx) => {
    const uri = isObject(args[0]) ? args[0].uri : args[0];
    const owner = [...SERVERS.values()].find((item) =>
      (item.definition.resources ?? []).some((resource) => resource.uri === uri),
    );
    if (owner === undefined) {
      throw toolError(`No server has the resource ${JSON.stringify(uri)}.`, { code: "not_found" });
    }
    return request(owner.name, "resources/read", { uri: String(uri) }, ctx);
  },
}));

/** The skills the agent can read. */
export const Skills = agent.define("Skills", () => ({
  list: async () => SKILLS.map(({ name, description }) => ({ name, description })),
  get: async (args) => {
    const skill = findSkill(args[0]);
    return { name: skill.name, description: skill.description, files: Object.keys(skill.files) };
  },
  // Each of a skill's files, one per step, as `{ path, text }`.
  files: iterator<{ name: string; index: number }, Json>({
    start: ([name]) => ({ name: findSkill(name).name, index: 0 }),
    next({ name, index }) {
      const paths = Object.keys(findSkill(name).files);
      if (index >= paths.length) return { done: true };
      const path = paths[index];
      return {
        value: { path, text: findSkill(name).files[path] },
        state: { name, index: index + 1 },
      };
    },
  }),
  read: async (args) => {
    const skill = findSkill(args[0]);
    const path = args[1] === undefined || args[1] === null ? "SKILL.md" : String(args[1]);
    if (!Object.hasOwn(skill.files, path)) {
      throw toolError(`Skill ${skill.name} has no file ${JSON.stringify(path)}.`, {
        code: "not_found",
      });
    }
    return skill.files[path];
  },
}));

function findSkill(name: WorkspaceRuntimeValue | undefined) {
  const skill = SKILLS.find((item) => item.name === name);
  if (skill === undefined) {
    throw toolError(`No skill named ${JSON.stringify(name)}. Call skills.list().`, {
      code: "not_found",
    });
  }
  return skill;
}

/** The words a tool matches: its server, name and description. */
function score(words: string[], haystack: string): number {
  const text = haystack.toLowerCase();
  return words.reduce((total, word) => total + (text.includes(word) ? 1 : 0), 0);
}

/** The `agent` module. */
export const agentModule = agent.module({
  help: async (args) => {
    const topic = args[0] === undefined || args[0] === null ? "overview" : String(args[0]);
    if (!Object.hasOwn(HELP, topic)) {
      throw toolError(
        `No help on ${JSON.stringify(topic)}. Topics: ${Object.keys(HELP).join(", ")}.`,
        {
          code: "not_found",
        },
      );
    }
    return HELP[topic];
  },
  search: async (args) => {
    const words = String(args[0] ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter((word) => word !== "");
    const limit = typeof args[1] === "number" ? args[1] : 10;
    const found: Array<{ server: string; tool: string; description: string; score: number }> = [];
    for (const [name, item] of SERVERS) {
      for (const [tool, definition] of Object.entries(item.definition.tools)) {
        const matched = score(words, `${name} ${tool} ${definition.description}`);
        if (matched > 0)
          found.push({ server: name, tool, description: definition.description, score: matched });
      }
    }
    found.sort(
      (a, b) =>
        b.score - a.score || a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool),
    );
    return found.slice(0, limit).map(({ score: _score, ...rest }) => rest);
  },
  resources: Resources({}),
  skills: Skills({}),
  ToolError,
});
