import { env } from "cloudflare:test";
import { expect } from "vitest";

import type { AgentHost, AgentHostRpc, RunRequest, RunState } from "../src/index";
import type { LogEntry } from "../src/servers";

type Result = Extract<RunState, { result: unknown }>["result"];

const namespace = (env as unknown as { AgentHost: DurableObjectNamespace<AgentHost> }).AgentHost;

/** The Durable Object named `name`, as an RPC stub. */
export function host(name: string): AgentHostRpc {
  // SAFETY: as in src/index.ts, the stub calls each method as declared.
  return namespace.get(namespace.idFromName(name)) as unknown as AgentHostRpc;
}

let counter = 0;

/** A run id no other test uses. */
export function runId(label: string): string {
  counter += 1;
  return `${label}-${counter}-${crypto.randomUUID().slice(0, 8)}`;
}

/** Start a run on `name`'s object and wait until it finishes or asks for an answer. */
export async function start(name: string, request: RunRequest): Promise<RunState> {
  return host(name).run(request);
}

/** Run code to the end and give its result, failing the test if it waits. */
export async function run(
  name: string,
  source: string,
  options: Omit<RunRequest, "source"> = {},
): Promise<Result & { id: string }> {
  const id = options.id ?? runId("run");
  const state = await start(name, { ...options, id, source });
  if (!("result" in state)) throw new Error(`run ${id} is ${state.status}, not finished`);
  return { ...state.result, id };
}

/** Run code that must complete, and give its value. */
export async function value<T = unknown>(
  name: string,
  source: string,
  options: Omit<RunRequest, "source"> = {},
): Promise<T> {
  const result = await run(name, source, options);
  expect(result.status, result.stderr).toBe("completed");
  return result.value as T;
}

/** The one call a run waits on. */
export function waitingCall(state: RunState): { callId: string; payload: unknown } {
  if (state.status !== "waiting") {
    throw new Error(
      `expected the run to wait, but it is ${state.status}: ${"result" in state ? state.result.stderr : ""}`,
    );
  }
  expect(state.waiting).toHaveLength(1);
  return state.waiting[0];
}

export async function answer(
  name: string,
  id: string,
  callId: string,
  value: unknown,
  backend?: string,
): Promise<RunState> {
  return host(name).answer(id, callId, value as never, backend);
}

export async function status(name: string, id: string, backend?: string): Promise<RunState> {
  return host(name).status(id, backend);
}

/** Every request a run sent the servers, and the iterators it closed. */
export async function log(
  name: string,
  id: string,
): Promise<{
  requests: LogEntry[];
  closes: Array<{ run: string; server: string; tool: string; read: number }>;
}> {
  return host(name).log(id);
}

/** Each tool call a run made, as `server.tool`, with how many times, in first-call order. */
export async function toolCalls(name: string, id: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const entry of (await log(name, id)).requests) {
    const key =
      entry.method === "tools/call"
        ? `${entry.server}.${entry.tool}`
        : `${entry.server} ${entry.method}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** Each tool call a run made, in order, with its arguments. */
export async function toolArgs(name: string, id: string): Promise<Array<[string, unknown]>> {
  return (await log(name, id)).requests
    .filter((entry) => entry.method === "tools/call")
    .map((entry) => [
      `${entry.server}.${entry.tool}`,
      (entry.params as { arguments?: unknown }).arguments,
    ]);
}

/** Restart `name`'s object, as a deploy would. */
export async function restart(name: string): Promise<void> {
  await host(name)
    .restart()
    .catch(() => undefined);
}

/** Wait until `check` holds, polling. */
export async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}
