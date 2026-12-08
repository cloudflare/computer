// A run interrupted under REPLAY_VERSION 3's first code resumes on this
// code.
//
// The fixture is the Workspace database of a run started by that code
// (commit 1bde75c on main), stopped while it waits for an answer: its
// saved start, with that code's generated modules, and its journal of a
// codemode object call, a promised() member, a readable() stream and a
// rich error. To write it again, copy this file into a checkout of that
// commit and run it there with WRITE_REPLAY_FIXTURE=1.

import { readFileSync, writeFileSync } from "node:fs";

import { Database } from "@cloudflare/dofs";
import { SQLiteTestStorage } from "@cloudflare/dofs/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createCodemodeModule, field, promised, readable } from "../../runtime/codemode-module";
import { Workspace } from "../../workspace";
import { CodemodeBackend } from "./codemode";
import { loadResume } from "./journal";
import { internalModuleSources } from "./module-graph";

const FIXTURE = new URL("./fixtures/replay-v3.json", import.meta.url);

interface Fixture {
  readonly writtenAt: number;
  readonly schema: readonly string[];
  readonly tables: Readonly<Record<string, readonly Record<string, unknown>[]>>;
}

type Response = {
  result?: unknown;
  objects?: Array<{ ref: string; fields?: Record<string, unknown> }>;
  error?: unknown;
};

interface Host {
  call(name: string, args: unknown[]): Promise<Response>;
  assertResult(value: unknown): Promise<void>;
  attachOutput(readable: ReadableStream<Uint8Array>): Promise<void>;
}

// Everything the run's host modules did, by what they did.
const counts = new Map<string, number>();
const count = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);

function modules() {
  const jobs = createCodemodeModule();
  const Proc = jobs.define("Proc", ({ id }: { id: string }) => ({
    pid: field(7),
    exitCode: promised(async () => {
      count("settle");
      return 0;
    }),
    stdout: readable(() => {
      count("open");
      const encoder = new TextEncoder();
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("line 1\n"));
          controller.enqueue(encoder.encode("line 2\n"));
          controller.close();
        },
      });
    }),
    wait: async () => {
      count(`wait ${id}`);
      return { id, status: "done" };
    },
  }));
  return {
    "codemode:jobs": jobs.module({
      start: async ([name]) => {
        count("start");
        return Proc({ id: String(name) });
      },
      fail: async () => {
        count("fail");
        throw Object.assign(new RangeError("too far"), { code: "EFAR", limit: 3 });
      },
    }),
    "codemode:test": {
      approve: async (
        _args: unknown,
        context: { interrupt(payload: unknown): Promise<unknown> },
      ) => {
        count("approve");
        return context.interrupt({ kind: "approval" });
      },
    },
  };
}

// The calls that code's isolate makes for this program, in order:
//
//   const proc = await start("build");
//   const waited = await proc.wait();
//   const exitCode = await proc.exitCode;
//   const stdout = await new Response(proc.stdout).text();
//   try { await fail(); } catch (error) { failure = error; }
//   const answer = await approve("deploy");
//   const after = await proc.wait();
async function program(host: Host) {
  const value = (response: Response) => {
    if (response.error !== undefined) throw new Error(JSON.stringify(response.error));
    return response.result as Record<string, unknown>;
  };
  const started = await host.call("host/codemode:jobs.start", ["build"]);
  const object = started.objects?.[0];
  if (object === undefined) throw new Error("start returned no object");
  const ref = object.ref;
  const waited = value(await host.call(`host/${ref}.wait`, []));
  // As the isolate does, a promise or a stream read says how many bytes code has read from
  // each of the object's streams.
  const received: Record<string, number> = {};
  const delivered = () => ({ delivered: { ...received }, cancelled: [] });
  let exit = value(await host.call(`host/${ref}.@await:exitCode`, [delivered()]));
  while (exit.done === false) {
    exit = value(await host.call(`host/${ref}.@await:exitCode`, [delivered()]));
  }
  const decoder = new TextDecoder();
  let stdout = "";
  for (;;) {
    const read = value(await host.call(`host/${ref}.@read:stdout`, [delivered()]));
    if (read.again === true) continue;
    if (read.done === true) break;
    const chunk = read.chunk as Uint8Array;
    received.stdout = (received.stdout ?? 0) + chunk.byteLength;
    stdout += decoder.decode(chunk);
  }
  const failure = (await host.call("host/codemode:jobs.fail", [])).error;
  const answer = value(await host.call("host/codemode:test.approve", ["deploy"]));
  const after = value(await host.call(`host/${ref}.wait`, []));
  const result = {
    ref,
    pid: object.fields?.pid,
    waited,
    exitCode: exit.value,
    stdout,
    failure,
    answer,
    after,
  };
  await host.assertResult(result);
  const frame = `${JSON.stringify({ name: "exit", code: 0, result })}\n`;
  await host.attachOutput(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame));
        controller.close();
      },
    }),
  );
}

function workspace(storage: SQLiteTestStorage, loaded: Array<Record<string, unknown>> = []) {
  return new Workspace({
    storage,
    backends: [
      new CodemodeBackend({
        loader: {
          load(code: { modules: Record<string, unknown> }) {
            loaded.push(code.modules);
            return {
              getEntrypoint: () => ({ evaluate: (_input: unknown, host: Host) => program(host) }),
            };
          },
        } as never,
        modules: modules(),
      }),
    ],
  });
}

async function waiting(target: Workspace) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const [call] = await target.runtime.pending();
    if (call !== undefined) return call;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the run never waited");
}

// Bytes are the only values SQLite gives back that JSON can't hold.
function toJson(value: unknown): unknown {
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("base64") };
  if (value instanceof ArrayBuffer) return toJson(new Uint8Array(value));
  return value;
}

function fromJson(value: unknown): unknown {
  if (typeof value === "object" && value !== null && "$bytes" in value) {
    return new Uint8Array(Buffer.from(String((value as { $bytes: string }).$bytes), "base64"));
  }
  return value;
}

function restore(fixture: Fixture): SQLiteTestStorage {
  const storage = new SQLiteTestStorage();
  for (const statement of fixture.schema) storage.sql.exec(statement);
  for (const [table, rows] of Object.entries(fixture.tables)) {
    for (const row of rows) {
      const columns = Object.keys(row);
      storage.sql.exec(
        `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        ...columns.map((column) => fromJson(row[column])),
      );
    }
  }
  return storage;
}

describe("a run interrupted under REPLAY_VERSION 3's first code", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    counts.clear();
  });

  it.runIf(process.env.WRITE_REPLAY_FIXTURE === "1")("writes the fixture", async () => {
    const storage = new SQLiteTestStorage();
    const first = workspace(storage);
    await first.fs.mkdir("/workspace", { recursive: true });
    await first.runtime.exec("export default 1", {
      backend: "codemode",
      id: "run",
      onInterrupt: "replay",
    });
    expect(await waiting(first)).toMatchObject({ id: "run" });
    const schema = (
      storage.sql
        .exec(
          "SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'index') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type DESC, rowid",
        )
        .toArray() as Array<{ name: string; sql: string }>
    ).map((row) => row.sql);
    const names = storage.sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .toArray() as Array<{ name: string }>;
    const tables: Record<string, unknown[]> = {};
    for (const { name } of names) {
      tables[name] = (
        storage.sql.exec(`SELECT * FROM "${name}"`).toArray() as Array<Record<string, unknown>>
      ).map((row) =>
        Object.fromEntries(Object.entries(row).map(([key, value]) => [key, toJson(value)])),
      );
    }
    writeFileSync(
      FIXTURE,
      `${JSON.stringify({ writtenAt: Date.now(), schema, tables }, null, 1)}\n`,
    );
    await first.close();
  });

  it("resumes on this code, answering what it journaled from the journal", async () => {
    const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
    const storage = restore(fixture);
    // As if it resumed soon after it stopped, so its timeout hasn't passed.
    const now = Date.now.bind(Date);
    const offset = fixture.writtenAt + 1000 - now();
    vi.spyOn(Date, "now").mockImplementation(() => now() + offset);

    // The run keeps the modules that code generated for it, which are older
    // than this code's.
    const saved = loadResume(new Database(storage), "codemode", "run")?.start.modules as
      | Record<string, unknown>
      | undefined;
    const savedCapabilities = saved?.["workspace-capabilities.js"];
    expect(savedCapabilities).toBeTypeOf("string");
    expect(savedCapabilities).not.toBe(internalModuleSources(1024 * 1024)[0]);

    const loaded: Array<Record<string, unknown>> = [];
    const resumed = workspace(storage, loaded);
    const call = await waiting(resumed);
    expect(call).toMatchObject({ id: "run", payload: { kind: "approval" } });
    await resumed.runtime.respond("run", call.callId, { ok: true });
    const handle = await resumed.runtime.getExec("run", { backend: "codemode", encoding: "utf8" });

    await expect(handle.result()).resolves.toMatchObject({
      status: "completed",
      value: {
        pid: 7,
        waited: { id: "build", status: "done" },
        exitCode: 0,
        stdout: "line 1\nline 2\n",
        failure: {
          message: "too far",
          code: "EFAR",
          name: "RangeError",
          props: { code: "EFAR", limit: 3 },
        },
        answer: { ok: true },
        after: { id: "build", status: "done" },
      },
    });
    expect(loaded[0]?.["workspace-capabilities.js"]).toBe(savedCapabilities);
    // Every call before the wait came from that code's journal. Only the wait
    // ran again, to take its answer, and the call after it ran live.
    expect(Object.fromEntries(counts)).toEqual({ approve: 1, "wait build": 1 });
    await resumed.close();
  });
});
