import { DurableObject } from "cloudflare:workers";

import {
  getWorkspace,
  R2Bucket,
  WorkerBundle,
  type WorkspaceRuntimeValue,
  type WorkspaceStub,
  withWorkspace,
} from "@cloudflare/computer";
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";

export class ContainerExample extends withWorkspace(class extends DurableObject<Env> {}, (self) => {
  const { ctx, env } = self as unknown as { ctx: DurableObjectState; env: Env };
  return {
    storage: ctx.storage,
    backends: [
      new CodemodeBackend({
        loader: env.LOADER,
        // Runs replay from their journal after an interruption, which is
        // what lets one wait for an answer in `ctx.interrupt()`.
        onInterrupt: "replay",
        modules: {
          // `ask(question)` waits until someone answers through
          // /c/<name>/respond, then returns the answer.
          "codemode:approval": {
            ask: (args, ctx) => ctx.interrupt({ question: String(args[0]) }),
          },
        },
        // A waiting run has let go of its isolate, and its Durable
        // Object can leave memory until someone answers.
        onPaused: (exec) => console.log(`run ${exec.id} paused, waiting for an answer`),
        // An answered run starts again. A host that let go of what
        // serves the run's host calls while it waited brings it back here.
        onResumed: (exec) => console.log(`run ${exec.id} resumed after its answers`),
      }),
    ],
    mounts: {
      "/workspace/r2": R2Bucket(env.Bucket),
      // Read-only copy of src/skills, shipped with the Worker through the
      // rule in wrangler.jsonc. Refreshed when a deploy changes the files.
      "/workspace/.agents/skills": WorkerBundle("skills"),
    },
  };
}) {}

interface RespondRequest {
  id?: string;
  callId?: string;
  answer?: WorkspaceRuntimeValue;
}

interface ExecRequest {
  source?: string;
  input?: WorkspaceRuntimeValue;
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
}

const MOUNT_ROOT = "/workspace";

function resolveMountPath(rest: string): string | null {
  const candidate = `/${rest}`;
  if (candidate !== MOUNT_ROOT && !candidate.startsWith(`${MOUNT_ROOT}/`)) {
    return null;
  }
  if (candidate.split("/").includes("..")) return null;
  return candidate;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    const fileMatch = url.pathname.match(/^\/c\/([^/]+)\/file\/(.+)$/);
    if (fileMatch) {
      const resolved = resolveMountPath(fileMatch[2]);
      if (resolved === null) {
        return errorJSON(new Error(`path must sit under ${MOUNT_ROOT}; got /${fileMatch[2]}`), 400);
      }
      return handleFile(request, env, fileMatch[1], resolved);
    }

    const execMatch = url.pathname.match(/^\/c\/([^/]+)\/exec\/?$/);
    if (execMatch) return handleExec(request, env, execMatch[1]);

    const pendingMatch = url.pathname.match(/^\/c\/([^/]+)\/pending\/?$/);
    if (pendingMatch) return handlePending(env, pendingMatch[1]);

    const respondMatch = url.pathname.match(/^\/c\/([^/]+)\/respond\/?$/);
    if (respondMatch) return handleRespond(request, env, respondMatch[1]);

    if (url.pathname === "/" || url.pathname === "") {
      return new Response(
        [
          "codemode example",
          "",
          `  PUT  /c/<name>/file/workspace/<path>     write file at ${MOUNT_ROOT}/<path>`,
          `  GET  /c/<name>/file/workspace/<path>     read file at ${MOUNT_ROOT}/<path>`,
          "  POST /c/<name>/exec                      run an ECMAScript module (JSON result)",
          "  GET  /c/<name>/pending                   list calls waiting for an answer",
          "  POST /c/<name>/respond                   answer one: { id, callId, answer }",
          "",
        ].join("\n"),
        { headers: { "content-type": "text/plain" } },
      );
    }

    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

async function handleFile(
  request: Request,
  env: Env,
  name: string,
  path: string,
): Promise<Response> {
  const stub = env.ContainerExample.get(env.ContainerExample.idFromName(name));
  const ws = await getWorkspace(stub as unknown as Parameters<typeof getWorkspace>[0]);

  if (request.method === "PUT") {
    const body = new Uint8Array(await request.arrayBuffer());
    try {
      await ws.fs.writeFile(path, body);
      return new Response(null, { status: 204 });
    } catch (error) {
      return errorJSON(error, 500);
    }
  }

  if (request.method === "GET") {
    try {
      const stream = await ws.fs.readFile(path, {});
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "ENOENT") return errorJSON(error, 404);
      return errorJSON(error, 500);
    }
  }

  return new Response("method not allowed", { status: 405, headers: { allow: "GET, PUT" } });
}

async function handleExec(request: Request, env: Env, name: string): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
  }
  let body: ExecRequest;
  try {
    body = (await request.json()) as ExecRequest;
  } catch {
    return errorJSON(new Error("invalid JSON body"), 400);
  }

  if (typeof body.source !== "string" || body.source.length === 0) {
    return errorJSON(new Error("must provide source"), 400);
  }

  const stub = env.ContainerExample.get(env.ContainerExample.idFromName(name));
  const ws = await getWorkspace(stub as unknown as Parameters<typeof getWorkspace>[0]);
  try {
    const handle = await ws.runtime.exec(body.source, {
      backend: "codemode",
      cwd: body.cwd,
      input: body.input,
      env: body.env,
      stdin: body.stdin,
      encoding: "utf8",
    });
    const result = await handle.result();
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  } catch (error) {
    return errorJSON(error, 500);
  }
}

async function handlePending(env: Env, name: string): Promise<Response> {
  const stub = env.ContainerExample.get(env.ContainerExample.idFromName(name));
  const ws = await getWorkspace(stub as unknown as Parameters<typeof getWorkspace>[0]);
  return Response.json(await ws.runtime.pending());
}

async function handleRespond(request: Request, env: Env, name: string): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
  }
  let body: RespondRequest;
  try {
    body = (await request.json()) as RespondRequest;
  } catch {
    return errorJSON(new Error("invalid JSON body"), 400);
  }
  if (typeof body.id !== "string" || typeof body.callId !== "string") {
    return errorJSON(new Error("must provide id and callId"), 400);
  }
  // A `getWorkspace()` client can't answer a call, but the object's workspace stub can.
  // `wrangler types` doesn't surface the accessor `withWorkspace` installs for it.
  const stub = env.ContainerExample.get(env.ContainerExample.idFromName(name)) as unknown as {
    __getWorkspaceStub(): Promise<WorkspaceStub>;
  };
  try {
    const ws = await stub.__getWorkspaceStub();
    await ws.runtime.respond(body.id, body.callId, body.answer ?? null);
    return new Response(null, { status: 204 });
  } catch (error) {
    const code = (error as { code?: string }).code;
    return errorJSON(error, code === "ENOTWAITING" ? 409 : 500);
  }
}

function errorJSON(error: unknown, status: number): Response {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string }).code;
  return new Response(JSON.stringify({ error: message, code }), {
    status,
    headers: { "content-type": "application/json" },
  });
}
