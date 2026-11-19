import { DurableObject } from "cloudflare:workers";

import {
  type WorkspaceRuntimeResult,
  type WorkspaceRuntimeValue,
  Workspace,
} from "@cloudflare/computer";
import type { CodemodeBackend } from "@cloudflare/computer/backends/codemode";

import { agentBackend, PROFILES } from "./backend";
import { type LogEntry, requestsFor } from "./servers";
import { closesFor } from "./tools";

export interface RunRequest {
  source: string;
  input?: WorkspaceRuntimeValue;
  /** The run's id. Defaults to a new one. */
  id?: string;
  /** `agent` (the default) or `agent-small`. */
  backend?: string;
  /** How long the run may take, waits included. */
  timeoutMs?: number;
}

/** A call waiting for an answer, such as an approval. */
export interface Waiting {
  callId: string;
  payload: WorkspaceRuntimeValue;
  since: number;
}

/** Where a run is: waiting for an answer, finished, or still running when the request gave up. */
export type RunState =
  | { id: string; backend: string; status: "waiting"; waiting: Waiting[] }
  | { id: string; backend: string; status: "running" }
  | {
      id: string;
      backend: string;
      status: WorkspaceRuntimeResult<"utf8">["status"];
      result: WorkspaceRuntimeResult<"utf8">;
    };

// How long a request waits for a run to finish or ask for something.
const SETTLE_MS = 30_000;

/**
 * One agent's workspace. Code runs on a codemode backend whose modules are `agent` and
 * `agent:tools`, against the fake servers in servers.ts.
 */
export class AgentHost extends DurableObject<Env> {
  readonly #workspace: Workspace;
  readonly #backends: ReadonlyMap<string, CodemodeBackend>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#backends = new Map(
      Object.entries(PROFILES).map(([id, limits]) => [id, agentBackend(env.LOADER, id, limits)]),
    );
    this.#workspace = new Workspace({
      storage: ctx.storage,
      backends: [...this.#backends.values()],
    });
  }

  /** What a model is told about the backend's modules. */
  description(backend = "agent"): string {
    return this.#backend(backend).description;
  }

  /** Start a run, and wait until it finishes or asks for an answer. */
  async run(request: RunRequest): Promise<RunState> {
    const backend = request.backend ?? "agent";
    this.#backend(backend);
    const handle = await this.#workspace.runtime.exec(request.source, {
      backend,
      id: request.id,
      input: request.input,
      timeoutMs: request.timeoutMs,
      encoding: "utf8",
    });
    const result = handle.result();
    result.catch(() => undefined);
    return this.#settle(handle.id, backend, result);
  }

  /** A run's state, waiting until it finishes or asks for an answer. */
  async status(id: string, backend = "agent"): Promise<RunState> {
    const handle = await this.#workspace.runtime.getExec(id, { backend, encoding: "utf8" });
    try {
      const result = handle.result();
      result.catch(() => undefined);
      return await this.#settle(id, backend, result);
    } finally {
      handle[Symbol.dispose]();
    }
  }

  /** Answer a waiting call, and wait until the run finishes or asks again. */
  async answer(
    id: string,
    callId: string,
    value: WorkspaceRuntimeValue,
    backend = "agent",
  ): Promise<RunState> {
    await this.#workspace.runtime.respond(id, callId, value, { backend });
    const handle = await this.#workspace.runtime.getExec(id, { backend, encoding: "utf8" });
    try {
      const result = handle.result();
      result.catch(() => undefined);
      return await this.#settle(id, backend, result, callId);
    } finally {
      handle[Symbol.dispose]();
    }
  }

  /** Every call waiting for an answer, on any backend. */
  pending() {
    return this.#workspace.runtime.pending();
  }

  /** Every request a run sent the fake servers, and the iterators it closed early. */
  log(id: string): { requests: LogEntry[]; closes: ReturnType<typeof closesFor> } {
    return { requests: requestsFor(id), closes: closesFor(id) };
  }

  /** Restart the object, as a deploy or a crash would. Runs resume, replayed, on the next call. */
  restart(): void {
    this.ctx.abort("restart");
  }

  #backend(id: string): CodemodeBackend {
    const backend = this.#backends.get(id);
    if (backend === undefined) throw new Error(`No backend ${JSON.stringify(id)}.`);
    return backend;
  }

  async #settle(
    id: string,
    backend: string,
    result: Promise<WorkspaceRuntimeResult<"utf8">>,
    answered?: string,
  ): Promise<RunState> {
    const deadline = Date.now() + SETTLE_MS;
    while (Date.now() < deadline) {
      const settled = await Promise.race([
        result.then((value) => ({ value })),
        new Promise<undefined>((resolve) => setTimeout(resolve, 25)),
      ]);
      if (settled !== undefined) {
        return { id, backend, status: settled.value.status, result: settled.value };
      }
      const waiting = (await this.#workspace.runtime.pending()).filter(
        (call) => call.id === id && call.backend === backend && call.callId !== answered,
      );
      if (waiting.length > 0) {
        return {
          id,
          backend,
          status: "waiting",
          waiting: waiting.map(({ callId, payload, since }) => ({ callId, payload, since })),
        };
      }
    }
    return { id, backend, status: "running" };
  }
}

/** The object's methods as a caller sees them through its stub. */
export type AgentHostRpc = {
  [Method in "description" | "run" | "status" | "answer" | "pending" | "log" | "restart"]: (
    ...args: Parameters<AgentHost[Method]>
  ) => Promise<Awaited<ReturnType<AgentHost[Method]>>>;
};

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function errorJSON(error: unknown, status: number): Response {
  return json({ error: error instanceof Error ? error.message : String(error) }, status);
}

const USAGE = [
  "agent-modules example",
  "",
  "  GET  /description?backend=agent           what a model is told about the modules",
  "  POST /a/<name>/runs                       { source, input?, id?, backend? } → run state",
  "  GET  /a/<name>/runs/<id>?backend=agent    run state",
  "  POST /a/<name>/runs/<id>/answer           { callId, value, backend? } → run state",
  "  GET  /a/<name>/pending                    calls waiting for an answer",
  "",
].join("\n");

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "") {
      return new Response(USAGE, { headers: { "content-type": "text/plain" } });
    }
    // SAFETY: Workers RPC calls each method as it's declared; the stub's own types recurse too
    // deeply through the results to check.
    const host = (name: string) =>
      env.AgentHost.get(env.AgentHost.idFromName(name)) as unknown as AgentHostRpc;
    try {
      if (url.pathname === "/description") {
        return new Response(
          await host("description").description(url.searchParams.get("backend") ?? "agent"),
          { headers: { "content-type": "text/markdown" } },
        );
      }
      const match = url.pathname.match(
        /^\/a\/([^/]+)\/(runs|pending)(?:\/([^/]+))?(\/answer)?\/?$/,
      );
      if (match === null) return new Response("not found", { status: 404 });
      const [, name, kind, id, answer] = match;
      const backend = url.searchParams.get("backend") ?? undefined;
      if (kind === "pending" && id === undefined && request.method === "GET") {
        return json(await host(name).pending());
      }
      if (kind === "runs" && id === undefined && request.method === "POST") {
        const body = (await request.json()) as RunRequest;
        if (typeof body.source !== "string" || body.source === "") {
          return errorJSON(new Error("must provide source"), 400);
        }
        return json(await host(name).run(body));
      }
      if (kind === "runs" && id !== undefined && answer === undefined && request.method === "GET") {
        return json(await host(name).status(id, backend));
      }
      if (
        kind === "runs" &&
        id !== undefined &&
        answer !== undefined &&
        request.method === "POST"
      ) {
        const body = (await request.json()) as {
          callId?: string;
          value?: WorkspaceRuntimeValue;
          backend?: string;
        };
        if (typeof body.callId !== "string")
          return errorJSON(new Error("must provide callId"), 400);
        return json(
          await host(name).answer(id, body.callId, body.value ?? null, body.backend ?? backend),
        );
      }
      return new Response("method not allowed", { status: 405 });
    } catch (error) {
      return errorJSON(error, 500);
    }
  },
} satisfies ExportedHandler<Env>;
