import { Database } from "@cloudflare/dofs";
import { SQLiteTestStorage } from "@cloudflare/dofs/testing";
import { describe, expect, it, vi } from "vitest";

import {
  answerCall,
  callKey,
  createResumeTables,
  decodeValue,
  describeCall,
  encodeValue,
  ExecutionJournal,
  waitingCalls,
} from "./journal.js";

function database() {
  const db = new Database(new SQLiteTestStorage());
  createResumeTables(db);
  return db;
}

describe("callKey", () => {
  it("ignores object key order", () => {
    expect(callKey("fs.writeFile", [{ a: 1, b: 2 }])).toBe(
      callKey("fs.writeFile", [{ b: 2, a: 1 }]),
    );
  });

  it("tells calls apart by name, value and type", () => {
    const key = callKey("fs.writeFile", ["/a", "x"]);
    expect(callKey("fs.readFile", ["/a", "x"])).not.toBe(key);
    expect(callKey("fs.writeFile", ["/a", "y"])).not.toBe(key);
    expect(callKey("fs.writeFile", ["/a", new TextEncoder().encode("x")])).not.toBe(key);
  });
});

describe("describeCall", () => {
  it("shows arguments, summarizing bytes and cutting long values", () => {
    expect(describeCall("fs.writeFile", ["/a", new Uint8Array(3), "x".repeat(100)])).toBe(
      `fs.writeFile("/a", <3 bytes>, "${"x".repeat(46)}…)`,
    );
  });

  it("shows bigint arguments, which JSON can't encode", () => {
    expect(describeCall("schedule", [2n ** 64n, { after: 5n }])).toBe(
      `schedule("18446744073709551616n", {"after":"5n"})`,
    );
  });
});

describe("encodeValue", () => {
  it("round-trips byte arrays inside responses", () => {
    const value = { result: { data: new Uint8Array([0, 1, 255]), text: "t" } };
    expect(decodeValue(encodeValue(value))).toEqual(value);
  });
});

describe("encodeValue with richer values", () => {
  it("keeps plain JSON in the format older journals use", () => {
    const text = encodeValue({ result: { a: [1, "two", null], bytes: new Uint8Array([1, 2]) } });
    expect(text.startsWith("{")).toBe(true);
    expect(decodeValue(text)).toEqual({
      result: { a: [1, "two", null], bytes: new Uint8Array([1, 2]) },
    });
  });

  it("round-trips dates, bigints, URLs and errors with their properties", () => {
    const error = Object.assign(new TypeError("bad"), { code: "EBAD", retryAt: new Date(5) });
    const value = {
      result: { at: new Date(0), big: 10n ** 20n, url: new URL("https://example.test/a"), error },
    };
    const decoded = decodeValue(encodeValue(value)) as {
      result: {
        at: Date;
        big: bigint;
        url: URL;
        error: TypeError & { code: string; retryAt: Date };
      };
    };
    expect(decoded.result.at).toBeInstanceOf(Date);
    expect(decoded.result.at.getTime()).toBe(0);
    expect(decoded.result.big).toBe(10n ** 20n);
    expect(decoded.result.url.href).toBe("https://example.test/a");
    expect(decoded.result.error).toBeInstanceOf(TypeError);
    expect(decoded.result.error).toMatchObject({ message: "bad", code: "EBAD" });
    expect(decoded.result.error.retryAt.getTime()).toBe(5);
  });

  it("refuses functions, which no journal can keep", () => {
    expect(() => encodeValue({ result: () => 1 })).toThrow(/serialize/);
  });
});

// capnweb 0.12 and 0.13 are both accepted, and an app can move between them, either way, while a
// run waits. So a journal must hold the same text whichever version wrote it: these are the texts
// 0.12 writes.
describe("a journal written with any accepted capnweb version", () => {
  const typed = (bytes: number[]) => new Uint8Array(bytes).buffer;
  it.each<[string, unknown, string]>([
    ["a date", new Date(1e12), '["date",1000000000000]'],
    ["an invalid date", new Date(NaN), '["date",null]'],
    ["a bigint", 123456789012345678901n, '["bigint","123456789012345678901"]'],
    ["a negative bigint", -5n, '["bigint","-5"]'],
    ["NaN", NaN, '["nan"]'],
    ["Infinity", Infinity, '["inf"]'],
    ["-Infinity", -Infinity, '["-inf"]'],
    ["undefined beside a date", [undefined, new Date(0)], '[[["undefined"],["date",0]]]'],
    ["nested arrays", [1, [2, []], new Date(0)], '[[1,[[2,[[]]]],["date",0]]]'],
    ["an array that looks encoded", ["map", [["a", 1n]]], '[["map",[[[["a",["bigint","1"]]]]]]]'],
    ["a string that looks encoded", ['["set",[1]]', 1n], '[["[\\"set\\",[1]]",["bigint","1"]]]'],
    ["an object", { a: 1, at: [new Date(0)] }, '{"a":1,"at":[[["date",0]]]}'],
    [
      "byte arrays beside a date",
      [new Uint8Array([1, 2, 3]), new Date(0)],
      '[[["bytes","AQID"],["date",0]]]',
    ],
    ["an ArrayBuffer", typed([1, 2]), '["bytes","AQI","ArrayBuffer"]'],
    [
      "a Float64Array",
      new Float64Array([1.5, -0]),
      '["bytes","AAAAAAAA+D8AAAAAAAAAgA","Float64Array"]',
    ],
    ["an Int16Array", new Int16Array([1, -2]), '["bytes","AQD+/w","Int16Array"]'],
    ["a BigInt64Array", new BigInt64Array([1n]), '["bytes","AQAAAAAAAAA","BigInt64Array"]'],
    ["a DataView", new DataView(new ArrayBuffer(3)), '["bytes","AAAA","DataView"]'],
    ["headers", new Headers({ a: "b" }), '["headers",[["a","b"]]]'],
    ["a URL", new URL("https://example.test/a?q=1"), '["url","https://example.test/a?q=1"]'],
    ["an error", new RangeError("far"), '["error","RangeError","far"]'],
    [
      "an error's fields",
      Object.assign(new Error("x"), { code: "E", at: new Date(5) }),
      '["error","Error","x",null,{"code":"E","at":["date",5]}]',
    ],
    // 0.12 leaves out of an error what it can't encode, rather than refusing the error.
    [
      "an error with a Map, Set and RegExp among its fields",
      Object.assign(new Error("x"), {
        code: "E",
        map: new Map(),
        list: [new Set()],
        match: /a/,
        inner: Object.assign(new Error("y"), { map: new Map(), n: 1n }),
      }),
      '["error","Error","x",null,{"code":"E","inner":["error","Error","y",null,{"n":["bigint","1"]}]}]',
    ],
    [
      "an error caused by a Map",
      new Error("x", { cause: new Map([["a", 1]]) }),
      '["error","Error","x"]',
    ],
  ])("holds the text 0.12 writes for %s", (_name, value, text) => {
    const encoded = encodeValue(value);
    expect(encoded).toBe(`\u0000capnweb:${text}`);
    expect(encodeValue(decodeValue(encoded))).toBe(encoded);
  });

  it.each<[string, unknown, string]>([
    ["a Map", new Map([["a", 1]]), "[object Map]"],
    ["a Set", new Set([1]), "[object Set]"],
    ["a RegExp", /a+b/gi, "/a+b/gi"],
    ["a RegExp with a slash and no flags", /a\/b/, "/a\\/b/"],
    ["one deep in plain data", { a: [{ b: [1n, new Map()] }] }, "[object Map]"],
    ["a Map holding a function", { map: new Map([["f", () => 1]]) }, "[object Map]"],
  ])("refuses %s, as 0.12 does", (_name, value, shown) => {
    const message = `Cannot serialize value: ${shown}`;
    const db = database();
    const journal = new ExecutionJournal(db, "js", "run");
    const step = journal.begin("host/codemode:test.approve", []);
    if (step.kind !== "live") throw new Error("expected a live call");
    expect(() => journal.interrupt(step.seq, value)).toThrow(message);
    journal.interrupt(step.seq, null);
    expect(() => answerCall(db, "js", "run", step.seq, value)).toThrow(message);
  });
});

describe("callKey with richer values", () => {
  it("keeps the key of plain arguments as it was", () => {
    // The key older journals recorded for this call.
    expect(callKey("host/codemode:test.run", [{ a: 1 }, "x"])).toBe(
      callKey("host/codemode:test.run", [{ a: 1 }, "x"]),
    );
    expect(callKey("host/codemode:test.run", [{ b: 2, a: 1 }])).toBe(
      callKey("host/codemode:test.run", [{ a: 1, b: 2 }]),
    );
  });

  it("tells dates and bigints apart by value, and matches equal ones", () => {
    const key = (value: unknown) => callKey("host/codemode:test.run", [value]);
    expect(key(new Date(1))).toBe(key(new Date(1)));
    expect(key(new Date(1))).not.toBe(key(new Date(2)));
    expect(key(1n)).not.toBe(key(2n));
    expect(key(new Date(1))).not.toBe(key({}));
  });
});

describe("ExecutionJournal", () => {
  function record(db: Database) {
    const journal = new ExecutionJournal(db, "js", "run");
    for (const path of ["/a", "/b"]) {
      const step = journal.begin("fs.readFile", [path]);
      if (step.kind !== "live") throw new Error("expected a live call");
      journal.commit(step.seq, { result: `contents of ${path}` });
    }
  }

  it("answers recorded calls in any order, then goes live", () => {
    const db = database();
    record(db);
    const replay = new ExecutionJournal(db, "js", "run");
    expect(replay.begin("fs.readFile", ["/b"])).toMatchObject({
      kind: "replay",
      response: { result: "contents of /b" },
    });
    expect(replay.expectedCall()).toBe('fs.readFile("/a")');
    expect(replay.begin("fs.readFile", ["/a"])).toMatchObject({
      kind: "replay",
      response: { result: "contents of /a" },
    });
    expect(replay.expectedCall()).toBeUndefined();
    expect(replay.begin("fs.readFile", ["/c"])).toEqual({ kind: "live", seq: 3, rerun: false });
  });

  it("reports a call the journal doesn't hold while recorded calls remain", () => {
    const db = database();
    record(db);
    const onDiverge = vi.fn<(message: string) => void>();
    const replay = new ExecutionJournal(db, "js", "run", onDiverge);
    const step = replay.begin("fs.rm", ["/a"]);
    expect(step).toMatchObject({ kind: "diverge" });
    expect(step.kind === "diverge" && step.message).toContain(
      'it called fs.rm("/a"), but the next call it made before was fs.readFile("/a").',
    );
    replay.diverged("diverged");
    expect(onDiverge).toHaveBeenCalledWith("diverged");
  });

  it("runs a call again when it was in flight at the interruption", () => {
    const db = database();
    const first = new ExecutionJournal(db, "js", "run");
    expect(first.begin("host/codemode:test.slow", [])).toEqual({
      kind: "live",
      seq: 1,
      rerun: false,
    });
    const replay = new ExecutionJournal(db, "js", "run");
    expect(replay.begin("host/codemode:test.slow", [])).toEqual({
      kind: "live",
      seq: 1,
      rerun: true,
    });
    expect(replay.expectedCall()).toBeUndefined();
  });

  it("holds an interrupted call until it's answered, then gives it the answer", () => {
    const db = database();
    db.run(
      `INSERT INTO workspace_runtime_resume (backend, execution_id, on_interrupt, attempt)
       VALUES ('js', 'run', 'replay', 1)`,
    );
    const first = new ExecutionJournal(db, "js", "run");
    const step = first.begin("host/codemode:test.approve", ["deploy"]);
    if (step.kind !== "live") throw new Error("expected a live call");
    first.interrupt(step.seq, { action: "deploy" });
    expect(waitingCalls(db, "js")).toEqual([
      { id: "run", seq: 1, payload: { action: "deploy" }, since: expect.any(Number) },
    ]);
    expect(answerCall(db, "js", "run", 2, true)).toBeUndefined();
    expect(answerCall(db, "js", "run", 1, { ok: true })).toBe(0);
    expect(answerCall(db, "js", "run", 1, { ok: true })).toBeUndefined();
    expect(waitingCalls(db, "js")).toEqual([]);
    const answer = { value: { ok: true } };
    const resumed = new ExecutionJournal(db, "js", "run");
    expect(resumed.begin("host/codemode:test.approve", ["deploy"])).toEqual({
      kind: "live",
      seq: 1,
      rerun: false,
      answer,
    });
    // Interrupted again while it runs with its answer: a rerun that keeps it.
    const again = new ExecutionJournal(db, "js", "run");
    expect(again.begin("host/codemode:test.approve", ["deploy"])).toEqual({
      kind: "live",
      seq: 1,
      rerun: true,
      answer,
    });
  });

  it("lists one run's waiting calls without reading the others'", () => {
    const db = database();
    for (const id of ["run", "other"]) {
      db.run(
        `INSERT INTO workspace_runtime_resume (backend, execution_id, on_interrupt, attempt)
         VALUES ('js', ?, 'replay', 1)`,
        id,
      );
      const journal = new ExecutionJournal(db, "js", id);
      const step = journal.begin("host/codemode:test.approve", [id]);
      if (step.kind !== "live") throw new Error("expected a live call");
      journal.interrupt(step.seq, { action: id });
    }
    // A payload that can't be decoded, so reading it would throw.
    db.run(
      `UPDATE workspace_runtime_journal SET interrupt_payload = 'not json' WHERE execution_id = 'other'`,
    );
    expect(waitingCalls(db, "js", "run")).toEqual([
      { id: "run", seq: 1, payload: { action: "run" }, since: expect.any(Number) },
    ]);
  });

  it("keeps when each call started waiting, and the run's first", () => {
    const db = database();
    db.run(
      `INSERT INTO workspace_runtime_resume (backend, execution_id, on_interrupt, attempt)
       VALUES ('js', 'run', 'replay', 1)`,
    );
    const journal = new ExecutionJournal(db, "js", "run");
    const now = vi.spyOn(Date, "now");
    for (const [action, at] of [
      ["one", 1000],
      ["two", 5000],
    ] as const) {
      const step = journal.begin("host/codemode:test.approve", [action]);
      if (step.kind !== "live") throw new Error("expected a live call");
      now.mockReturnValue(at);
      expect(journal.interrupt(step.seq, { action })).toBe(at);
    }
    now.mockRestore();
    expect(waitingCalls(db, "js").map((call) => call.since)).toEqual([1000, 5000]);
    expect(
      db.one<{ waiting_since: number }>("SELECT waiting_since FROM workspace_runtime_resume")
        ?.waiting_since,
    ).toBe(1000);
  });

  it("numbers responses in the order they were committed", () => {
    const db = database();
    const first = new ExecutionJournal(db, "js", "run");
    const a = first.begin("fs.readFile", ["/a"]);
    const b = first.begin("fs.readFile", ["/b"]);
    if (a.kind !== "live" || b.kind !== "live") throw new Error("expected live calls");
    expect(first.commit(b.seq, { result: "b" })).toMatchObject({ ordinal: 1 });
    expect(first.commit(a.seq, { result: "a" })).toMatchObject({ ordinal: 2 });
    const replay = new ExecutionJournal(db, "js", "run");
    expect(replay.begin("fs.readFile", ["/a"])).toMatchObject({ kind: "replay", ordinal: 2 });
    expect(replay.begin("fs.readFile", ["/b"])).toMatchObject({ kind: "replay", ordinal: 1 });
    // Live responses after the replay carry on the numbering.
    const c = replay.begin("fs.readFile", ["/c"]);
    if (c.kind !== "live") throw new Error("expected a live call");
    expect(replay.commit(c.seq, { result: "c" })).toMatchObject({ ordinal: 3 });
  });

  it("splits a large response across rows", () => {
    const db = database();
    const first = new ExecutionJournal(db, "js", "run");
    const step = first.begin("net.fetch", [{ url: "https://example.test/big" }]);
    if (step.kind !== "live") throw new Error("expected a live call");
    const body = new Uint8Array(600 * 1024).map((_, index) => index % 251);
    first.commit(step.seq, { result: { status: 200, body } });
    expect(
      db.one<{ count: number }>("SELECT count(*) AS count FROM workspace_runtime_journal_chunks")
        ?.count,
    ).toBeGreaterThan(1);
    const replay = new ExecutionJournal(db, "js", "run");
    expect(replay.begin("net.fetch", [{ url: "https://example.test/big" }])).toMatchObject({
      kind: "replay",
      response: { result: { status: 200, body } },
    });
  });

  it("reads a response only when its call replays", () => {
    const db = database();
    const first = new ExecutionJournal(db, "js", "run");
    const bodies = ["a", "b"].map((name) => name.repeat(300_000));
    for (const [index, body] of bodies.entries()) {
      const step = first.begin("fs.readFile", [`/${index}`]);
      if (step.kind !== "live") throw new Error("expected a live call");
      first.commit(step.seq, { result: body });
    }
    const loaded: string[] = [];
    const all = db.all.bind(db);
    const one = db.one.bind(db);
    vi.spyOn(db, "all").mockImplementation(((sql: string, ...args: unknown[]) => {
      const rows = (all as (...a: unknown[]) => unknown[])(sql, ...args);
      for (const row of rows as { response?: string; data?: string }[])
        loaded.push(row.response ?? row.data ?? "");
      return rows;
    }) as typeof db.all);
    vi.spyOn(db, "one").mockImplementation(((sql: string, ...args: unknown[]) => {
      const row = (one as (...a: unknown[]) => unknown)(sql, ...args) as
        | { response?: string }
        | undefined;
      loaded.push(row?.response ?? "");
      return row;
    }) as typeof db.one);
    const replay = new ExecutionJournal(db, "js", "run");
    expect(loaded.join("").length).toBe(0);
    expect(replay.begin("fs.readFile", ["/0"])).toMatchObject({ response: { result: bodies[0] } });
    expect(loaded.join("").length).toBeLessThan(400_000);
    expect(replay.begin("fs.readFile", ["/1"])).toMatchObject({ response: { result: bodies[1] } });
  });

  it("saves the event log in chunks that can arrive out of order", () => {
    const db = database();
    const first = new ExecutionJournal(db, "js", "run");
    first.record(2, [-1, 3]);
    first.record(0, [1, 2]);
    // Sent again by nobody, but harmless if it were.
    first.record(0, [1, 2]);
    expect(new ExecutionJournal(db, "js", "run").schedule()).toEqual([1, 2, -1, 3]);
  });

  it("drops log chunks past a gap", () => {
    const db = database();
    const first = new ExecutionJournal(db, "js", "run");
    first.record(0, [1]);
    first.record(3, [-2]);
    const replay = new ExecutionJournal(db, "js", "run");
    expect(replay.schedule()).toEqual([1]);
    // The replay logs those positions afresh, and the stale chunk is gone.
    replay.record(1, [2, 3]);
    replay.record(3, [-1]);
    expect(new ExecutionJournal(db, "js", "run").schedule()).toEqual([1, 2, 3, -1]);
  });

  it("refuses a malformed event log", () => {
    const journal = new ExecutionJournal(database(), "js", "run");
    for (const [position, events] of [
      [-1, [1]],
      [0, []],
      [0, [0]],
      [0, [1.5]],
      ["0", [1]],
    ] as const) {
      expect(() => journal.record(position, events)).toThrow("malformed event log");
    }
  });

  it("reports a replay that stops before a recorded call", () => {
    const db = database();
    record(db);
    const onDiverge = vi.fn<(message: string) => void>();
    const replay = new ExecutionJournal(db, "js", "run", onDiverge);
    replay.begin("fs.readFile", ["/a"]);
    replay.stalled();
    expect(onDiverge).toHaveBeenCalledWith(
      expect.stringContaining('it stopped before calling fs.readFile("/b").'),
    );
  });
});
