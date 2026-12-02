/**
 * The remote exec example: codemode (computer's CodemodeBackend) calling `codemode:exec` from
 * `@cloudflare/computer/remote-exec`, which runs commands in a real container through
 * `ctx.container.exec()`, with push and pull against a computer workspace. See ../README.md.
 *
 *   PUT  /s/:session/files/<path>   write a workspace file (body = contents)
 *   GET  /s/:session/files/<path>   read a workspace file
 *   POST /s/:session/run            run a codemode module (body = source); returns the result
 *   POST /s/:session/run-read       the same, as a read-only agent: on a backend that only reads
 *   POST /s/:session/start?id=<id>  start a durable run (body = source), which a restart of this
 *                                   object doesn't end, and return at once
 *   GET  /s/:session/result?id=<id> wait for that run's result
 *   POST /s/:session/reset-sandbox  reset the container's Durable Object, as a deploy of its Worker
 *                                   does to a busy one
 *   POST /s/:session/reset-workspace  reset the workspace's, which runs the code
 *   DELETE /s/:session              destroy the session's container
 */
import { DurableObject } from "cloudflare:workers";
import { Workspace } from "@cloudflare/computer";
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";
import { createExecModule, type ExecArgs, executor } from "@cloudflare/computer/remote-exec";
// The remote-exec builds this Worker carries, from remoteExec() in vite.config.ts.
import binaries from "computer:remote-exec";

interface Env {
  SANDBOX: DurableObjectNamespace<Sandbox>;
  WORKSPACE: DurableObjectNamespace<WorkspaceObject>;
  LOADER: WorkerLoader;
}

/** The container: `sleep infinity`, with commands arriving through exec(). */
export class Sandbox extends DurableObject<Env> {
  #executor = executor(this, { enableInternet: false });

  exec(...args: ExecArgs) {
    return this.#executor.exec(...args);
  }

  destroy() {
    return this.#executor.destroy();
  }

  /** What a code update does to a busy object: its calls and streams break at once. */
  reset() {
    this.ctx.abort("Durable Object reset because its code was updated.");
  }
}

const RUN_TIMEOUT_MS = 120_000;

const BACKENDS = { "read-write": "codemode", read: "codemode-read" } as const;
/**
 * Runs that survive a restart of this object (`onInterrupt: "replay"`), so their commands survive
 * a reset of either Durable Object. Every command survives a reset of the sandbox's.
 */
const DURABLE = "codemode-durable";

export class WorkspaceObject extends DurableObject<Env> {
  readonly #workspace: Workspace;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#workspace = new Workspace({
      storage: ctx.storage,
      sessionId: ctx.id.toString(),
      backends: [
        ...(["read-write", "read"] as const).map(
          (access) =>
            new CodemodeBackend({
              id: BACKENDS[access],
              loader: env.LOADER as never,
              root: "/",
              access,
              modules: {
                "codemode:exec": createExecModule({
                  // One container for each workspace.
                  target: () => env.SANDBOX.getByName(ctx.id.toString()),
                  fs: () => this.#workspace.fs,
                  // Copied into the container on first use.
                  binaries,
                  readOnly: access === "read",
                }),
              },
              defaultTimeoutMs: RUN_TIMEOUT_MS,
              maxTimeoutMs: RUN_TIMEOUT_MS,
            }),
        ),
        new CodemodeBackend({
          id: DURABLE,
          loader: env.LOADER as never,
          root: "/",
          access: "read-write",
          onInterrupt: "replay",
          modules: {
            "codemode:exec": createExecModule({
              target: () => env.SANDBOX.getByName(ctx.id.toString()),
              fs: () => this.#workspace.fs,
              binaries,
              // Counted, so a test can tell its reset landed while a command ran.
              reattach: {
                onReattach: () =>
                  ctx.storage.kv.put(
                    "reattaches",
                    (ctx.storage.kv.get<number>("reattaches") ?? 0) + 1,
                  ),
              },
            }),
          },
          defaultTimeoutMs: RUN_TIMEOUT_MS,
          maxTimeoutMs: RUN_TIMEOUT_MS,
        }),
      ],
    });
  }

  /** Starts a durable run and returns without waiting for it. */
  async start(source: string, id: string): Promise<void> {
    await this.#workspace.ready();
    // Reattaches are counted from each run's start: see the durable backend.
    this.ctx.storage.kv.put("reattaches", 0);
    await this.#workspace.runtime.exec(source, { backend: DURABLE, id, encoding: "utf8" });
  }

  /** Waits for a durable run, resumed from its journal if this object restarted under it. */
  async result(id: string) {
    await this.#workspace.ready();
    const handle = await this.#workspace.runtime.getExec(id, {
      backend: DURABLE,
      encoding: "utf8",
    });
    const result = await handle.result();
    return {
      status: result.status,
      exitCode: result.exitCode,
      value: result.value ?? null,
      stdout: result.stdout,
      stderr: result.stderr,
      reattaches: this.ctx.storage.kv.get<number>("reattaches") ?? 0,
    };
  }

  resetSandbox(): Promise<void> {
    return this.env.SANDBOX.getByName(this.ctx.id.toString()).reset();
  }

  resetWorkspace(): void {
    this.ctx.abort("Durable Object reset because its code was updated.");
  }

  async writeFile(path: string, data: Uint8Array): Promise<void> {
    await this.#workspace.ready();
    const dir = path.slice(0, path.lastIndexOf("/"));
    if (dir) await this.#workspace.fs.mkdir(dir, { recursive: true });
    await this.#workspace.fs.writeFile(path, data);
  }

  async readFile(path: string): Promise<string | null> {
    await this.#workspace.ready();
    try {
      return await this.#workspace.fs.readFile(path, "utf8");
    } catch {
      return null;
    }
  }

  async run(source: string, access: keyof typeof BACKENDS) {
    await this.#workspace.ready();
    const handle = await this.#workspace.runtime.exec(source, {
      backend: BACKENDS[access],
      encoding: "utf8",
    });
    const result = await handle.result();
    return {
      status: result.status,
      exitCode: result.exitCode,
      value: result.value ?? null,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  async destroy(): Promise<void> {
    await this.env.SANDBOX.getByName(this.ctx.id.toString()).destroy();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const m =
      /^\/s\/([A-Za-z0-9_-]+)(?:\/(files\/(.+)|run|run-read|start|result|reset-sandbox|reset-workspace))?$/.exec(
        url.pathname,
      );
    if (!m) return new Response("not found", { status: 404 });
    // RPC's inferred types can't follow `run`'s any-JSON result; the stub's API, plainly:
    const stub = env.WORKSPACE.getByName(m[1] ?? "") as unknown as {
      writeFile(path: string, data: Uint8Array): Promise<void>;
      readFile(path: string): Promise<string | null>;
      run(source: string, access: "read-write" | "read"): Promise<unknown>;
      start(source: string, id: string): Promise<void>;
      result(id: string): Promise<unknown>;
      resetSandbox(): Promise<void>;
      resetWorkspace(): Promise<void>;
      destroy(): Promise<void>;
    };
    try {
      if (m[2] === undefined) {
        if (request.method !== "DELETE") return new Response("not found", { status: 404 });
        await stub.destroy();
        return new Response(null, { status: 204 });
      }
      if (m[3] !== undefined) {
        const path = `/workspace/${m[3]}`;
        if (request.method === "PUT") {
          await stub.writeFile(path, new Uint8Array(await request.arrayBuffer()));
          return new Response(null, { status: 204 });
        }
        const text = await stub.readFile(path);
        return text === null ? new Response("not found", { status: 404 }) : new Response(text);
      }
      const id = url.searchParams.get("id") ?? "";
      switch (m[2]) {
        case "start":
          await stub.start(await request.text(), id);
          return new Response(null, { status: 204 });
        case "result":
          return Response.json(await stub.result(id));
        case "reset-sandbox":
        case "reset-workspace":
          // The reset fails the call that asked for it.
          await (m[2] === "reset-sandbox" ? stub.resetSandbox() : stub.resetWorkspace()).catch(
            () => undefined,
          );
          return new Response(null, { status: 204 });
      }
      const access = m[2] === "run" ? "read-write" : "read";
      return Response.json(await stub.run(await request.text(), access));
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) },
        { status: 500 },
      );
    }
  },
};
