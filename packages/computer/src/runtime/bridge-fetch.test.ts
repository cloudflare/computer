// fetch in a replayable run, end to end: the isolate's fetch from the durable runtime module,
// loaded into its own realm, making its calls on a real bridge.

import vm from "node:vm";

import { describe, expect, it, vi } from "vitest";

import { durableRuntimeModule } from "../backends/codemode/durable-runtime";
import { decodeValue, encodeValue } from "../backends/codemode/journal";
import { type BridgeJournal, type BridgeResponse, WorkspaceRuntimeBridge } from "./bridge";
import type { WorkspaceRuntimeCapability } from "./capability";

const KiB = 1024;
const MiB = 1024 * KiB;

// A journal that behaves like ExecutionJournal: entries are found by name and arguments,
// responses are stored with the journal's own encoding, and a new attempt replays what the
// last one committed.
function memoryJournal() {
  const entries: Array<{ key: string; seq: number; response?: string }> = [];
  const diverged: string[] = [];
  let next = 1;
  let consumed = new Set<number>();
  const journal: BridgeJournal = {
    begin(name, args) {
      const key = `${name}(${encodeValue(args)})`;
      const entry = entries.find((item) => !consumed.has(item.seq) && item.key === key);
      if (entry !== undefined) {
        consumed.add(entry.seq);
        if (entry.response !== undefined) {
          return {
            kind: "replay",
            response: decodeValue(entry.response) as BridgeResponse,
            at: 0,
            ordinal: entry.seq,
          };
        }
        return { kind: "live", seq: entry.seq, rerun: true };
      }
      const seq = next++;
      entries.push({ key, seq });
      consumed.add(seq);
      return { kind: "live", seq, rerun: false };
    },
    commit(seq, response) {
      const entry = entries.find((item) => item.seq === seq);
      if (entry !== undefined) entry.response = encodeValue(response);
      return { at: 0, ordinal: seq };
    },
    interrupt: () => 0,
    record: () => undefined,
    diverged: (message) => void diverged.push(message),
    stalled: () => undefined,
  };
  return {
    journal,
    entries,
    diverged,
    // A new attempt: every entry can be replayed again.
    restart() {
      consumed = new Set();
    },
  };
}

// The byte at `index` of every test body, so a body read in the wrong order shows.
const byteAt = (index: number) => (index * 7 + (index >> 12)) % 251;

// A body of `size` bytes, made `chunk` bytes at a time as it's read. `pulls` counts reads and
// `cancelled` holds the reason it was cancelled with, if it was.
function source(size: number, { chunk = 16 * KiB, endless = false } = {}) {
  const state = { pulls: 0, sent: 0, cancelled: undefined as unknown, wasCancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulls += 1;
      if (endless) {
        controller.enqueue(new Uint8Array(chunk));
        return;
      }
      if (state.sent >= size) {
        controller.close();
        return;
      }
      const length = Math.min(chunk, size - state.sent);
      const bytes = new Uint8Array(length);
      for (let index = 0; index < length; index += 1) bytes[index] = byteAt(state.sent + index);
      state.sent += length;
      controller.enqueue(bytes);
    },
    cancel(reason) {
      state.wasCancelled = true;
      state.cancelled = reason;
    },
  });
  return { stream, state };
}

function expectBody(bytes: Uint8Array, size: number) {
  expect(bytes.byteLength).toBe(size);
  for (let index = 0; index < size; index += 1) {
    if (bytes[index] !== byteAt(index)) throw new Error(`byte ${index} is ${bytes[index]}`);
  }
}

interface Isolate {
  // Runs an expression in the isolate's realm, with `fetch` its fetch.
  run<T>(code: string): Promise<T>;
  // Every call the isolate made, by name.
  calls: string[];
}

// The durable runtime module in a realm of its own, as the isolate has it, with its calls going
// to `bridge` as the capabilities module sends them.
function isolate(
  bridge: WorkspaceRuntimeBridge,
  maxFetchBufferBytes = 64 * KiB,
  globals: Record<string, unknown> = {},
): Isolate {
  const calls: string[] = [];
  const context = vm.createContext({
    setTimeout,
    clearTimeout,
    crypto: {},
    performance: {},
    AbortSignal: {},
    AbortController,
    scheduler: { wait: () => undefined },
    DOMException,
    Request,
    Response,
    ReadableStream,
    TextDecoder,
    Blob,
    ...globals,
  });
  const source = durableRuntimeModule(maxFetchBufferBytes).replace(/export function/g, "function");
  const durable = vm.runInContext(`${source}\n({ install });`, context) as {
    install(durable: unknown, host: unknown, call: unknown): void;
  };
  const call = async (namespace: string, method: string, args: unknown[]) => {
    const name = `${namespace}.${method}`;
    calls.push(name);
    // Workers RPC copies the arguments into the host's realm.
    const response = await bridge.call(name, structuredClone(args));
    if ("error" in response) throw new Error(response.error.message);
    // And copies the result back, so the isolate's chunks are its own.
    return structuredClone(response.result);
  };
  durable.install(
    { seed: "0".repeat(64), startedAt: 0, schedule: [] },
    { reportStall: () => undefined, recordLog: () => undefined },
    call,
  );
  return {
    calls,
    run: <T>(code: string) => vm.runInContext(`(async () => ${code})()`, context) as Promise<T>,
  };
}

function hostBridge(
  fetch: (request: Request) => Promise<Response>,
  options: {
    journal?: BridgeJournal;
    maxPayloadBytes?: number;
    maxStreamBytes?: number;
    maxTotalResponseBytes?: number;
    maxConcurrentCalls?: number;
  } = {},
) {
  return new WorkspaceRuntimeBridge({} as WorkspaceRuntimeCapability, {
    maxPayloadBytes: 64 * KiB,
    ...options,
    fetch,
  });
}

// Reads a whole body through its reader, as code streaming it would.
const READ_ALL = `
  globalThis.readAll = async (body) => {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    return bytes;
  }
`;

describe("fetch in a replayable run", () => {
  it("streams a body far larger than one call carries", async () => {
    const body = source(5 * MiB);
    const bridge = hostBridge(async () => new Response(body.stream), {
      journal: memoryJournal().journal,
    });
    const code = isolate(bridge);
    await code.run(READ_ALL);
    const bytes = await code.run<Uint8Array>(
      "fetch('https://example.test/big').then((response) => readAll(response.body))",
    );
    expectBody(bytes, 5 * MiB);
    expect(code.calls.filter((name) => name === "net.read").length).toBeGreaterThan(80);
  });

  it("reads as much of a body as has arrived in each call, not one network chunk", async () => {
    // A network body comes a few kilobytes at a time.
    const body = source(1 * MiB, { chunk: 4 * KiB });
    const bridge = hostBridge(async () => new Response(body.stream), {
      journal: memoryJournal().journal,
    });
    const code = isolate(bridge);
    await code.run(READ_ALL);
    const bytes = await code.run<Uint8Array>(
      "fetch('https://example.test/big').then((response) => readAll(response.body))",
    );
    expectBody(bytes, 1 * MiB);
    // 1 MiB in reads of at most 64 KiB less 64 bytes, one of them only to find the end.
    expect(code.calls.filter((name) => name === "net.read").length).toBeLessThanOrEqual(18);
  });

  it("hands code the response before its body has started", async () => {
    // As an event stream does: the head now, the body once code has asked for it.
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await released;
        controller.enqueue(new TextEncoder().encode("event"));
        controller.close();
      },
    });
    const bridge = hostBridge(async () => new Response(stream), {
      journal: memoryJournal().journal,
    });
    const code = isolate(bridge, 64 * KiB, { release });
    const text = await code.run<string>(
      "fetch('https://example.test/events').then((response) => { release(); return response.text(); })",
    );
    expect(text).toBe("event");
  });

  it("lets code read a body with a BYOB reader", async () => {
    const bridge = hostBridge(async () => new Response(source(300 * KiB).stream), {
      journal: memoryJournal().journal,
    });
    const code = isolate(bridge);
    const total = await code.run<number>(`
      fetch('https://example.test/big').then(async (response) => {
        const reader = response.body.getReader({ mode: 'byob' });
        let total = 0;
        for (;;) {
          const { value, done } = await reader.read(new Uint8Array(16384));
          if (done) return total;
          total += value.byteLength;
        }
      })
    `);
    expect(total).toBe(300 * KiB);
  });

  it("reads more bodies at once than the run may make capability calls", async () => {
    // Each body comes well after its head, so every read waits on the host at the same time.
    const late = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            await new Promise((resolve) => setTimeout(resolve, 150));
            controller.enqueue(new TextEncoder().encode("pong"));
            controller.close();
          },
        }),
      );
    const bridge = hostBridge(async () => late(), {
      journal: memoryJournal().journal,
      maxConcurrentCalls: 2,
    });
    const code = isolate(bridge);
    const texts = await code.run<string[]>(`
      Promise.all([1, 2, 3].map((n) => fetch('https://example.test/' + n).then((response) => response.text())))
    `);
    expect(texts).toEqual(["pong", "pong", "pong"]);
  });

  it("answers a small response in the one call that makes it", async () => {
    const bridge = hostBridge(async () => new Response("pong", { headers: { "x-b": "2" } }), {
      journal: memoryJournal().journal,
    });
    const code = isolate(bridge);
    const seen = await code.run<{ text: string; header: string | null; status: number }>(
      "fetch('https://example.test/a').then(async (response) => ({ text: await response.text(), header: response.headers.get('x-b'), status: response.status }))",
    );
    expect(seen).toEqual({ text: "pong", header: "2", status: 200 });
    expect(code.calls).toEqual(["net.fetch"]);
  });

  it("refuses to buffer a body over maxFetchBufferBytes, and stops reading it", async () => {
    const body = source(256 * KiB);
    const bridge = hostBridge(async () => new Response(body.stream), {
      journal: memoryJournal().journal,
    });
    const code = isolate(bridge, 64 * KiB);
    await expect(
      code.run("fetch('https://example.test/big').then((response) => response.json())"),
    ).rejects.toThrow(
      "fetch response body exceeds 65536 bytes; read response.body as a stream for larger responses.",
    );
    expect(body.state.wasCancelled).toBe(true);
    expect(body.state.sent).toBeLessThan(256 * KiB);
  });

  it("refuses text() from a response's content-length before reading its body", async () => {
    const body = source(256 * KiB);
    const bridge = hostBridge(
      async () => new Response(body.stream, { headers: { "content-length": String(256 * KiB) } }),
      { journal: memoryJournal().journal },
    );
    const code = isolate(bridge, 64 * KiB);
    await expect(
      code.run("fetch('https://example.test/big').then((response) => response.text())"),
    ).rejects.toThrow("fetch response body exceeds 65536 bytes");
    expect(code.calls).toEqual(["net.fetch", "net.cancel"]);
    expect(body.state.wasCancelled).toBe(true);
  });

  it("keeps the limit on a response's clone", async () => {
    const bridge = hostBridge(async () => new Response(source(256 * KiB).stream), {
      journal: memoryJournal().journal,
    });
    const code = isolate(bridge, 64 * KiB);
    await expect(
      code.run(
        "fetch('https://example.test/big').then((response) => { const copy = response.clone(); return copy.arrayBuffer(); })",
      ),
    ).rejects.toThrow("fetch response body exceeds 65536 bytes");
  });

  it("buffers a body under the limit with every reader", async () => {
    const bridge = hostBridge(async () => new Response('{"a":[1,2]}'), {
      journal: memoryJournal().journal,
    });
    const code = isolate(bridge);
    const seen = await code.run<unknown>(`
      (async () => {
        const url = 'https://example.test/a';
        const response = await fetch(url);
        const copy = response.clone();
        return {
          json: await response.json(),
          bytes: (await copy.bytes()).byteLength,
          blob: (await (await fetch(url)).blob()).size,
          buffer: (await (await fetch(url)).arrayBuffer()).byteLength,
          url: copy.url,
        };
      })()
    `);
    expect(seen).toEqual({
      json: { a: [1, 2] },
      bytes: 11,
      blob: 11,
      buffer: 11,
      url: "",
    });
  });

  it("lets go of the host's reader when code cancels the body", async () => {
    const body = source(5 * MiB);
    const bridge = hostBridge(async () => new Response(body.stream), {
      journal: memoryJournal().journal,
    });
    const code = isolate(bridge);
    await code.run(
      "fetch('https://example.test/big').then(async (response) => { const reader = response.body.getReader(); await reader.read(); await reader.cancel('enough'); })",
    );
    await vi.waitFor(() => expect(body.state.cancelled).toBe("enough"));
    expect(code.calls.at(-1)).toBe("net.cancel");
  });

  it("cancels the body when the request's signal aborts after the response", async () => {
    const body = source(5 * MiB);
    const bridge = hostBridge(async () => new Response(body.stream), {
      journal: memoryJournal().journal,
    });
    const code = isolate(bridge);
    const message = await code.run<string>(`
      (async () => {
        const controller = new AbortController();
        const response = await fetch('https://example.test/big', { signal: controller.signal });
        const reader = response.body.getReader();
        await reader.read();
        controller.abort(new Error('stop'));
        return reader.read().then(() => 'read', (error) => error.message);
      })()
    `);
    expect(message).toBe("stop");
    await vi.waitFor(() => expect(body.state.wasCancelled).toBe(true));
  });

  it("gives HEAD and no-content responses a null body", async () => {
    const bridge = hostBridge(
      async (request) =>
        request.method === "HEAD"
          ? new Response(source(1024).stream)
          : new Response(null, { status: 204 }),
      { journal: memoryJournal().journal },
    );
    const code = isolate(bridge);
    const bodies = await code.run<unknown[]>(`
      Promise.all([
        fetch('https://example.test/a', { method: 'HEAD' }).then((response) => response.body),
        fetch('https://example.test/b').then((response) => response.body),
      ])
    `);
    expect(bodies).toEqual([null, null]);
  });

  it("doesn't hold later fetches behind bodies nobody has read", async () => {
    const bridge = hostBridge(async () => new Response(source(0, { endless: true }).stream), {
      journal: memoryJournal().journal,
    });
    const code = isolate(bridge);
    const statuses = await code.run<number[]>(`
      Promise.all(Array.from({ length: 8 }, (_, index) =>
        fetch('https://example.test/' + index).then((response) => response.status)))
    `);
    expect(statuses).toEqual(Array.from({ length: 8 }, () => 200));
  });

  it("replays a streamed body from the journal without fetching again", async () => {
    const memory = memoryJournal();
    const first = isolate(
      hostBridge(async () => new Response(source(300 * KiB).stream), { journal: memory.journal }),
    );
    await first.run(READ_ALL);
    const read = "fetch('https://example.test/big').then((response) => readAll(response.body))";
    expectBody(await first.run<Uint8Array>(read), 300 * KiB);

    memory.restart();
    const fetch = vi.fn<(request: Request) => Promise<Response>>();
    const replay = isolate(hostBridge(fetch, { journal: memory.journal }));
    await replay.run(READ_ALL);
    expectBody(await replay.run<Uint8Array>(read), 300 * KiB);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fails a run resumed while it was reading a body, rather than fetching again", async () => {
    const memory = memoryJournal();
    const first = isolate(
      hostBridge(async () => new Response(source(300 * KiB).stream), { journal: memory.journal }),
    );
    // The run reads part of the body, then stops: the Durable Object restarted.
    await first.run(
      "fetch('https://example.test/big').then(async (response) => { const reader = response.body.getReader(); await reader.read(); await reader.read(); })",
    );

    memory.restart();
    const fetch = vi.fn<(request: Request) => Promise<Response>>();
    const resumed = isolate(hostBridge(fetch, { journal: memory.journal }));
    await resumed.run(READ_ALL);
    const message =
      "The execution was interrupted while reading a fetch response body, which can't resume.";
    await expect(
      resumed.run("fetch('https://example.test/big').then((response) => readAll(response.body))"),
    ).rejects.toThrow(message);
    expect(memory.diverged).toEqual([message]);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("WorkspaceRuntimeBridge fetch bodies", () => {
  const request = (id?: string) => ({
    ...(id === undefined ? {} : { id }),
    url: "https://example.test/a",
    method: "GET",
    redirect: "follow",
    headers: [],
    body: null,
  });

  const result = (response: BridgeResponse) => {
    if ("error" in response) throw new Error(response.error.message);
    return response.result as Record<string, unknown>;
  };

  it("sends the first chunk with the head, sized to fit the answer", async () => {
    const target = hostBridge(
      async () => new Response(source(256 * KiB, { chunk: 64 * KiB }).stream),
    );
    const answer = result(await target.call("net.fetch", [request("f1")]));
    expect(answer).toMatchObject({ status: 200, done: false });
    const first = answer.first as Uint8Array;
    expect(first.byteLength).toBeGreaterThan(60 * KiB);
    expect(first.byteLength).toBeLessThanOrEqual(64 * KiB - 64);
    const read = result(await target.call("net.read", ["f1"]));
    expect((read.chunk as Uint8Array).byteLength).toBeLessThanOrEqual(64 * KiB - 64);
  });

  it("reads a body whole with a payload limit that isn't a whole number of bytes", async () => {
    const target = hostBridge(async () => new Response(new Uint8Array(4096)), {
      maxPayloadBytes: 1024.5,
    });
    let total = (result(await target.call("net.fetch", [request("f1")])).first as Uint8Array)
      .byteLength;
    for (;;) {
      const read = result(await target.call("net.read", ["f1"]));
      if (read.done === true) break;
      total += (read.chunk as Uint8Array).byteLength;
    }
    expect(total).toBe(4096);
  }, 2000);

  it("counts body reads against maxStreamBytes, not the response budget", async () => {
    const memory = memoryJournal();
    const target = hostBridge(async () => new Response(source(256 * KiB).stream), {
      journal: memory.journal,
      maxTotalResponseBytes: 8,
      maxStreamBytes: 100 * KiB,
    });
    result(await target.call("net.fetch", [request("f1")]));
    const messages: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      const response = await target.call("net.read", ["f1"]);
      if ("error" in response) messages.push(response.error.message);
    }
    expect(messages[0]).toBe("Workspace execution streams exceed 102400 bytes.");
  });

  it("counts the body bytes in a fetch's answer against maxStreamBytes", async () => {
    // More than the answer carries, so the host is still reading it when the answer is refused.
    const body = source(200 * KiB, { chunk: 48 * KiB });
    const target = hostBridge(async () => new Response(body.stream), {
      journal: memoryJournal().journal,
      maxStreamBytes: 32 * KiB,
    });
    const response = await target.call("net.fetch", [request("f1")]);
    expect("error" in response && response.error.message).toBe(
      "Workspace execution streams exceed 32768 bytes.",
    );
    await vi.waitFor(() => expect(body.state.wasCancelled).toBe(true));
  });

  it("counts a replayed fetch's body bytes as the first attempt did", async () => {
    const memory = memoryJournal();
    const options = { journal: memory.journal, maxStreamBytes: 80 * KiB };
    const respond = async () => new Response(source(48 * KiB, { chunk: 48 * KiB }).stream);
    const first = hostBridge(respond, options);
    expect(result(await first.call("net.fetch", [request("f1")]))).toMatchObject({ done: true });

    // The run resumes, replays its first fetch, and makes a second one live, which the first
    // attempt would have refused too.
    memory.restart();
    const resumed = hostBridge(respond, options);
    expect(result(await resumed.call("net.fetch", [request("f1")]))).toMatchObject({ done: true });
    const second = await resumed.call("net.fetch", [request("f2")]);
    expect("error" in second && second.error.message).toBe(
      "Workspace execution streams exceed 81920 bytes.",
    );
  });

  it("cancels a body once maxStreamBytes is used up", async () => {
    let cancelled = false;
    // 32 KiB now, then nothing more until it's cancelled, as a quiet event stream would.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(32 * KiB));
      },
      pull: () => new Promise<void>(() => undefined),
      cancel() {
        cancelled = true;
      },
    });
    const target = hostBridge(async () => new Response(stream), {
      journal: memoryJournal().journal,
      maxStreamBytes: 32 * KiB,
    });
    expect(result(await target.call("net.fetch", [request("f1")]))).toMatchObject({ done: false });
    expect(result(await target.call("net.cancel", ["f1", "done"]))).toBeNull();
    await vi.waitFor(() => expect(cancelled).toBe(true));
  });

  it("refuses a second read of a body while one is waiting", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1));
      },
      pull: () => new Promise<void>(() => undefined),
    });
    const target = hostBridge(async () => new Response(stream), {
      journal: memoryJournal().journal,
    });
    result(await target.call("net.fetch", [request("f1")]));
    const waiting = target.call("net.read", ["f1"]);
    const second = await target.call("net.read", ["f1"]);
    expect("error" in second && second.error.message).toBe(
      "A read of this fetch response body is already waiting.",
    );
    await target.cancelAndDrain();
    await waiting;
  });

  it("cancels the bodies a run left open when it ends", async () => {
    const body = source(5 * MiB);
    const target = hostBridge(async () => new Response(body.stream));
    result(await target.call("net.fetch", [request("f1")]));
    await target.cancelAndDrain();
    expect(body.state.wasCancelled).toBe(true);
  });

  it("answers a fetch without an id with its whole body, as runs started on older code expect", async () => {
    const target = hostBridge(async () => new Response("pong"));
    const answer = result(await target.call("net.fetch", [request()]));
    expect(new TextDecoder().decode(answer.body as Uint8Array)).toBe("pong");
    expect(answer).not.toHaveProperty("first");
  });
});
