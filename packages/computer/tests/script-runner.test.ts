import { SELF } from "cloudflare:test";

async function write(path: string, source: string) {
  const response = await SELF.fetch(`https://example.test/write?path=${encodeURIComponent(path)}`, {
    method: "POST",
    body: source,
  });
  expect(response.status).toBe(204);
}

async function symlink(target: string, path: string) {
  const response = await SELF.fetch(
    `https://example.test/symlink?target=${encodeURIComponent(target)}&path=${encodeURIComponent(path)}`,
    { method: "POST" },
  );
  expect(response.status).toBe(204);
}

async function read(path: string) {
  const response = await SELF.fetch(`https://example.test/read?path=${encodeURIComponent(path)}`);
  expect(response.status).toBe(200);
  return response.text();
}

async function runtime(body: Record<string, unknown>) {
  return SELF.fetch("https://example.test/runtime", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("WorkspaceRuntime", () => {
  it("resolves reserved, relative, and literal dynamic Worker Loader modules", async () => {
    const response = await SELF.fetch("https://example.test/module-probe");
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toBe("host:/workspace/probe.txt|relative|trusted");
  });

  it("transfers byte streams across the loader boundary", async () => {
    const response = await SELF.fetch("https://example.test/stdio-probe");
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text)).toEqual({
      stdin: "from-host",
      sink: "ok",
      sinkResult: "from-isolate",
    });
  });

  it("executes an ES module with source and host modules", async () => {
    const response = await runtime({
      source: `
        import { double } from "math-kit";
        import fs from "node:fs/promises";
        import { promises as nodeFs } from "node:fs";
        import * as git from "codemode:git";
        import { echo, sum, delete as remove } from "codemode:test-host";
        export default async function main(input) {
          const value = double(input.value);
          await fs.writeFile("/workspace/runtime-result.txt", String(value));
          const initialized = await git.cli({ argv: ["init"], cwd: "/workspace/repository" });
          return {
            value,
            persisted: await fs.readFile("/workspace/runtime-result.txt", "utf8"),
            gitExitCode: initialized.exitCode,
            trusted: await echo(input.value, "second"),
            summed: await sum(1, 2, 3),
            removed: await remove("/workspace/gone.txt"),
            nodeFs: {
              isFile: (await nodeFs.stat("/workspace/runtime-result.txt")).isFile(),
              entries: await nodeFs.readdir("/workspace"),
            },
          };
        }
      `,
      value: { value: 21 },
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: {
        status: "completed",
        exitCode: 0,
        value: {
          value: 42,
          persisted: "42",
          gitExitCode: 0,
          trusted: { args: [21, "second"] },
          summed: 6,
          removed: { deleted: "/workspace/gone.txt" },
          nodeFs: {
            isFile: true,
            entries: expect.arrayContaining(["runtime-result.txt"]),
          },
        },
      },
    });
  });

  it("moves bytes through node:fs without inflating them", async () => {
    // 900 bytes fits under this fixture's 1024-byte capability limit as
    // raw bytes. Encoded as JSON numbers it would be about four times
    // larger and rejected.
    const response = await runtime({
      source: `
        import fs from "node:fs/promises";
        export default async () => {
          await fs.writeFile("/workspace/blob.bin", new Uint8Array(900).fill(255));
          const back = await fs.readFile("/workspace/blob.bin");
          return { isBytes: back instanceof Uint8Array, length: back.byteLength, last: back[899] };
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result, text).toMatchObject({
      status: "completed",
      value: { isBytes: true, length: 900, last: 255 },
    });
  });

  it("reads ranges of a file larger than the capability limit through a FileHandle", async () => {
    // 5000 bytes is far over this fixture's 1024-byte capability limit,
    // so readFile refuses it whole, but a FileHandle reads any range.
    await write("/workspace/large.txt", "0123456789".repeat(500));
    const response = await runtime({
      source: `
        import fs from "node:fs/promises";
        const text = (result) => new TextDecoder().decode(result.buffer.subarray(0, result.bytesRead));
        const digits = (start, length) => Array.from({ length }, (_, i) => String((start + i) % 10)).join("");
        export default async () => {
          const whole = await fs.readFile("/workspace/large.txt").then(() => "read", (error) => error.message);
          const handle = await fs.open("/workspace/large.txt");
          const at = await handle.read(new Uint8Array(10), 0, 10, 4003);
          // Longer than one call carries, so it takes several.
          const big = await handle.read({ buffer: new Uint8Array(3000), position: 1000 });
          // Without a position, reads go on from the handle's own.
          const first = await handle.read({ buffer: new Uint8Array(4) });
          const second = await handle.read(new Uint8Array(4), 0, 4, null);
          // Reads without a position take turns, so these are consecutive.
          const together = await Promise.all([
            handle.read({ buffer: new Uint8Array(3) }),
            handle.read({ buffer: new Uint8Array(3) }),
          ]);
          const invalid = await handle.read(new ArrayBuffer(4)).then(() => "read", (error) => error.code);
          const tail = await handle.read(new Uint8Array(10), 0, 10, 4995);
          const past = await handle.read(new Uint8Array(10), 0, 10, 6000);
          const into = new Uint8Array(6).fill(45);
          const placed = await handle.read(into, 2, 3, 7);
          const size = (await handle.stat()).size;
          await handle.close();
          const closed = await handle.read(new Uint8Array(1), 0, 1, 0).then(() => "read", (error) => error.code);
          return {
            whole,
            at: text(at),
            big: { bytesRead: big.bytesRead, matches: text(big) === digits(1000, 3000) },
            first: text(first),
            second: text(second),
            together: together.map(text),
            invalid,
            tail: text(tail),
            past: past.bytesRead,
            placed: { bytesRead: placed.bytesRead, buffer: new TextDecoder().decode(into), same: placed.buffer === into },
            size,
            closed,
          };
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result, text).toMatchObject({
      status: "completed",
      value: {
        whole: "Workspace runtime file read exceeds 1024 bytes.",
        at: "3456789012",
        big: { bytesRead: 3000, matches: true },
        first: "0123",
        second: "4567",
        together: ["890", "123"],
        invalid: "ERR_INVALID_ARG_TYPE",
        tail: "56789",
        past: 0,
        placed: { bytesRead: 3, buffer: "--789-", same: true },
        size: 5000,
        closed: "EBADF",
      },
    });
  });

  it("refuses to open a missing file, a directory, or a file for writing", async () => {
    await write("/workspace/present.txt", "here");
    const response = await runtime({
      source: `
        import fs from "node:fs/promises";
        export default async () => ({
          missing: await fs.open("/workspace/absent.txt").then(() => "opened", (error) => error.code),
          writing: await fs.open("/workspace/present.txt", "w").then(() => "opened", (error) => error.message),
          directory: await fs.open("/workspace").then(() => "opened", (error) => error.code),
          callback: await fs.open("/workspace/present.txt", "r", () => {}).then(() => "opened", (error) => error.message),
          reading: await fs.open("/workspace/present.txt", "r").then(async (handle) => {
            await handle.close();
            return "opened";
          }),
        });
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result, text).toMatchObject({
      status: "completed",
      value: {
        missing: "ENOENT",
        writing: expect.stringContaining('only the "r" flag'),
        directory: "EISDIR",
        callback: expect.stringContaining("doesn't take a callback"),
        reading: "opened",
      },
    });
  });

  it("streams a file through more chunks than a run's capability call budget", async () => {
    // At under 1 KiB a call, 300,000 bytes takes over 256 calls, the
    // budget ordinary capability calls share, so these must not spend it.
    await write("/workspace/huge.txt", "0123456789".repeat(30_000));
    const response = await runtime({
      source: `
        import { createReadStream } from "node:fs";
        import fs from "node:fs/promises";
        const total = async (stream) => {
          let bytes = 0, sum = 0, chunks = 0;
          for await (const chunk of stream) {
            chunks += 1;
            bytes += chunk.byteLength;
            for (const byte of chunk) sum += byte - 48;
          }
          return { bytes, sum, chunks };
        };
        export default async () => {
          const streamed = await total(createReadStream("/workspace/huge.txt"));
          const handle = await fs.open("/workspace/huge.txt");
          const web = await total(handle.readableWebStream());
          await handle.close();
          let window = "";
          for await (const chunk of createReadStream("/workspace/huge.txt", { start: 15, end: 24 })) {
            window += new TextDecoder().decode(chunk);
          }
          const missing = await total(createReadStream("/workspace/nowhere.txt")).then(() => "read", (error) => error.code);
          const refused = (options) => {
            try {
              createReadStream("/workspace/huge.txt", options);
              return "made";
            } catch (error) {
              return error.code ?? error.name;
            }
          };
          return {
            streamed,
            web,
            window,
            missing,
            backwards: refused({ start: 10, end: 5 }),
            empty: refused({ highWaterMark: 0 }),
            text: refused("utf8"),
          };
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const result = JSON.parse(text).result;
    expect(result, text).toMatchObject({
      status: "completed",
      value: {
        streamed: { bytes: 300_000, sum: 1_350_000 },
        web: { bytes: 300_000, sum: 1_350_000 },
        window: "5678901234",
        missing: "ENOENT",
        backwards: "ERR_OUT_OF_RANGE",
        empty: "ERR_OUT_OF_RANGE",
        text: "TypeError",
      },
    });
    expect(result.value.streamed.chunks).toBeGreaterThan(256);
  });

  it("reads the rest of a file, and its lines, through a FileHandle", async () => {
    // Both are larger than the fixture's 1024-byte calls. The first line
    // ends with an é whose two bytes straddle the first call's 960.
    await write("/workspace/rest.txt", "0123456789".repeat(300));
    await write("/workspace/lines.txt", `${"a".repeat(959)}é\r\nsecond\n\nthird\rfourth\r\nlast`);
    await write("/workspace/short-lines.txt", "one\ntwo\nthree\n");
    const response = await runtime({
      source: `
        import fs from "node:fs/promises";
        const code = async (fn) => {
          try {
            await fn();
            return "ok";
          } catch (error) {
            return error.code;
          }
        };
        const collect = async (lines) => {
          const all = [];
          for await (const line of lines) all.push(line);
          return all;
        };
        export default async () => {
          const handle = await fs.open("/workspace/rest.txt");
          await handle.read({ buffer: new Uint8Array(4) });
          const rest = await handle.readFile();
          const after = await handle.readFile();
          await handle.close();
          const text = await fs.open("/workspace/rest.txt").then(async (h) => {
            const value = await h.readFile("utf8");
            await h.close();
            return value;
          });

          const lineHandle = await fs.open("/workspace/lines.txt");
          const lines = await collect(lineHandle.readLines());
          const short = await fs.open("/workspace/short-lines.txt");
          const window = await collect(short.readLines({ start: 4, end: 10 }));
          const early = await fs.open("/workspace/short-lines.txt");
          let first;
          for await (const line of early.readLines()) {
            first = line;
            break;
          }
          return {
            rest: { length: rest.byteLength, isBytes: rest instanceof Uint8Array, first: String.fromCharCode(rest[0]) },
            after: after.byteLength,
            text: { length: text.length, start: text.slice(0, 3) },
            lines: [lines[0].length, lines[0].endsWith("é"), ...lines.slice(1)],
            closedAfterLines: { fd: lineHandle.fd, read: await code(() => lineHandle.read({ buffer: new Uint8Array(1) })) },
            window,
            first,
            closedAfterBreak: early.fd,
          };
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result, text).toMatchObject({
      status: "completed",
      value: {
        rest: { length: 2996, isBytes: true, first: "4" },
        after: 0,
        text: { length: 3000, start: "012" },
        lines: [960, true, "second", "", "third", "fourth", "last"],
        closedAfterLines: { fd: -1, read: "EBADF" },
        window: ["two", "thr"],
        first: "one",
        closedAfterBreak: -1,
      },
    });
  });

  it("streams from a FileHandle's position, and locks the handle while a stream is open", async () => {
    await write("/workspace/handle-stream.txt", "0123456789".repeat(300));
    const response = await runtime({
      source: `
        import fs from "node:fs/promises";
        const code = async (fn) => {
          try {
            await fn();
            return "ok";
          } catch (error) {
            return error.code;
          }
        };
        const drain = async (stream) => {
          let text = "";
          for await (const chunk of stream) text += new TextDecoder().decode(chunk);
          return text;
        };
        export default async () => {
          const handle = await fs.open("/workspace/handle-stream.txt");
          await handle.read({ buffer: new Uint8Array(10) });
          const stream = handle.createReadStream({ autoClose: false });
          const whileOpen = {
            read: await code(() => handle.read({ buffer: new Uint8Array(1) })),
            readFile: await code(() => handle.readFile()),
            stream: await code(() => handle.createReadStream()),
            web: await code(() => handle.readableWebStream()),
          };
          const streamed = await drain(stream);
          // The stream moved the handle's position to the end.
          const afterStream = (await handle.read({ buffer: new Uint8Array(1) })).bytesRead;
          const stillOpen = handle.fd !== -1;
          await handle.close();

          const windowed = await fs.open("/workspace/handle-stream.txt");
          const window = await drain(windowed.createReadStream({ start: 5, end: 9 }));
          const autoClosed = windowed.fd;

          const web = await fs.open("/workspace/handle-stream.txt");
          const webStream = web.readableWebStream();
          const webLocked = await code(() => web.read({ buffer: new Uint8Array(1) }));
          await webStream.cancel();
          const afterCancel = new TextDecoder().decode((await web.read({ buffer: new Uint8Array(4) })).buffer);
          await web.close();
          return {
            whileOpen,
            streamed: { length: streamed.length, start: streamed.slice(0, 3) },
            afterStream,
            stillOpen,
            window,
            autoClosed,
            webLocked,
            afterCancel,
          };
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result, text).toMatchObject({
      status: "completed",
      value: {
        whileOpen: {
          read: "ERR_INVALID_STATE",
          readFile: "ERR_INVALID_STATE",
          stream: "ERR_INVALID_STATE",
          web: "ERR_INVALID_STATE",
        },
        streamed: { length: 2990, start: "012" },
        afterStream: 0,
        stillOpen: true,
        window: "56789",
        autoClosed: -1,
        webLocked: "ERR_INVALID_STATE",
        afterCancel: "0123",
      },
    });
  });

  it("keeps a FileHandle's position in order across concurrent reads and streams", async () => {
    // 3000 bytes takes several of the fixture's calls, so a read that
    // didn't wait its turn would overlap another.
    await write("/workspace/concurrent.txt", "0123456789".repeat(300));
    const response = await runtime({
      source: `
        import fs from "node:fs/promises";
        const decode = (bytes) => new TextDecoder().decode(bytes);
        const digits = (start, length) => Array.from({ length }, (_, i) => String((start + i) % 10)).join("");
        const drain = async (stream) => {
          let text = "";
          for await (const chunk of stream) text += decode(chunk);
          return text;
        };
        const open = () => fs.open("/workspace/concurrent.txt");
        export default async () => {
          const a = await open();
          const [first, rest] = await Promise.all([a.read({ buffer: new Uint8Array(4) }), a.readFile()]);
          await a.close();

          const b = await open();
          const [whole, after] = await Promise.all([b.readFile(), b.read({ buffer: new Uint8Array(4) })]);
          await b.close();

          const c = await open();
          const pending = c.read({ buffer: new Uint8Array(4) });
          const streamed = await drain(c.createReadStream({ autoClose: false }));
          const beforeStream = decode((await pending).buffer);
          await c.close();

          const d = await open();
          const pendingLine = d.read({ buffer: new Uint8Array(4) });
          const lines = [];
          for await (const line of d.readLines()) lines.push(line);
          await pendingLine;

          return {
            first: decode(first.buffer),
            rest: rest.byteLength === 2996 && decode(rest) === digits(4, 2996),
            whole: whole.byteLength,
            after: after.bytesRead,
            beforeStream,
            streamed: streamed === digits(4, 2996),
            lines: lines.length === 1 && lines[0] === digits(4, 2996),
          };
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result, text).toMatchObject({
      status: "completed",
      value: {
        first: "0123",
        rest: true,
        whole: 3000,
        after: 0,
        beforeStream: "0123",
        streamed: true,
        lines: true,
      },
    });
  });

  it("caps what a run reads by range at its stream budget, even past the end of a file", async () => {
    // This backend's runs may stream 8 KiB. Each range read costs at
    // least 1 KiB each way, so even reads that find nothing run out.
    await write("/workspace/capped.txt", "0123456789".repeat(2000));
    const past = await runtime({
      backend: "codemode-small-streams",
      source: `
        import fs from "node:fs/promises";
        export default async () => {
          const handle = await fs.open("/workspace/capped.txt");
          let reads = 0;
          try {
            for (;;) {
              await handle.read(new Uint8Array(10), 0, 10, 1_000_000);
              reads += 1;
            }
          } catch (error) {
            return { reads, message: error.message };
          }
        };
      `,
      cwd: "/workspace",
    });
    const pastText = await past.text();
    expect(past.status, pastText).toBe(200);
    expect(JSON.parse(pastText).result, pastText).toMatchObject({
      status: "completed",
      value: { reads: 4, message: "Workspace execution streams exceed 8192 bytes." },
    });

    const streamed = await runtime({
      backend: "codemode-small-streams",
      source: `
        import { createReadStream } from "node:fs";
        export default async () => {
          let bytes = 0;
          try {
            for await (const chunk of createReadStream("/workspace/capped.txt")) bytes += chunk.byteLength;
            return { bytes };
          } catch (error) {
            return { bytes, message: error.message };
          }
        };
      `,
      cwd: "/workspace",
    });
    const streamedText = await streamed.text();
    expect(streamed.status, streamedText).toBe(200);
    const value = JSON.parse(streamedText).result.value;
    expect(value.message, streamedText).toBe("Workspace execution streams exceed 8192 bytes.");
    expect(value.bytes).toBeGreaterThan(0);
    expect(value.bytes).toBeLessThan(8192);
  });

  it("round-trips bytes, and plain objects shaped like the old codec, unchanged", async () => {
    const response = await runtime({
      source: `
        import fs from "node:fs/promises";
        import { marker } from "codemode:test-host";
        export default async () => {
          await fs.writeFile("/workspace/bytes.bin", new Uint8Array([0, 127, 255]));
          const value = await fs.readFile("/workspace/bytes.bin");
          return {
            isBytes: value instanceof Uint8Array,
            bytes: Array.from(value),
            marker: await marker(),
          };
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: {
        status: "completed",
        value: {
          isBytes: true,
          bytes: [0, 127, 255],
          marker: {
            __workspace_codec__: { version: 1, type: "bytes", data: [1] },
            keep: true,
          },
        },
      },
    });
  });

  it("exposes caller-supplied env through process.env and hides host env", async () => {
    const response = await runtime({
      source: `
        export default () => ({
          greeting: process.env.GREETING ?? null,
          hasHostSecret: "HOST_SECRET" in process.env,
          keys: Object.keys(process.env).sort(),
        });
      `,
      env: { GREETING: "hello" },
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: {
        status: "completed",
        value: {
          greeting: "hello",
          hasHostSecret: false,
          keys: ["GREETING"],
        },
      },
    });
  });

  it("reflects the exec cwd and inert argv/platform on process", async () => {
    const response = await runtime({
      source: `
        export default () => ({
          cwd: process.cwd(),
          argvLength: process.argv.length,
          platform: process.platform,
        });
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: {
        status: "completed",
        value: { cwd: "/workspace", argvLength: 2, platform: "linux" },
      },
    });
  });

  it("exposes caller-supplied stdin as an async-iterable process.stdin", async () => {
    const response = await runtime({
      source: `
        export default async () => {
          const decoder = new TextDecoder();
          let text = "";
          for await (const chunk of process.stdin) text += decoder.decode(chunk);
          return { text, isTTY: process.stdin.isTTY };
        };
      `,
      stdin: "hello stdin",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: {
        status: "completed",
        value: { text: "hello stdin", isTTY: false },
      },
    });
  });

  it("routes console and process.stdout/stderr writes to the right streams", async () => {
    const response = await runtime({
      source: `
        export default () => {
          console.log("log-line");
          console.error("error-line");
          process.stderr.write("raw-err");
          return true;
        };
      `,
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const payload = JSON.parse(text);
    expect(payload.result.status).toBe("completed");
    expect(payload.result.stdout).toBe("log-line\n");
    expect(payload.result.stderr).toBe("error-line\nraw-err");
  });

  it("bounds persisted console output including truncation markers and newlines", async () => {
    const response = await runtime({
      source: `export default () => { console.log("🙂".repeat(256)); return true; };`,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const payload = JSON.parse(text);
    expect(payload.result.status).toBe("completed");
    expect(new TextEncoder().encode(payload.result.stdout).byteLength).toBeLessThanOrEqual(64);
    expect(payload.result.stdout).toContain("stdio truncated");
  });

  it("bounds oversized host module error responses", async () => {
    const response = await runtime({
      source: `
        import { largeError } from "codemode:test-host";
        export default () => largeError();
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const payload = JSON.parse(text);
    expect(payload.result.status).toBe("failed");
    expect(new TextEncoder().encode(payload.result.stderr).byteLength).toBeLessThanOrEqual(64);
  });

  it("bounds many small writes by the shared stdio byte ceiling", async () => {
    const response = await runtime({
      source: `export default () => { for (let i = 0; i < 100; i++) console.log("xy"); return true; };`,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const payload = JSON.parse(text);
    expect(payload.result.status).toBe("completed");
    expect(new TextEncoder().encode(payload.result.stdout).byteLength).toBeLessThanOrEqual(64);
    expect(payload.result.stdout.split("\n").filter(Boolean).length).toBeLessThan(100);
  });

  it("bounds concurrent host capability calls", async () => {
    const response = await runtime({
      source: `
        import { slow } from "codemode:test-host";
        export default async () => {
          const settled = await Promise.allSettled([slow(), slow(), slow()]);
          return settled.map((item) => item.status);
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result.value).toEqual(["fulfilled", "fulfilled", "rejected"]);
  });

  it("rejects non-plain results from host modules", async () => {
    const response = await runtime({
      source: `
        import { invalidResult } from "codemode:test-host";
        export default () => invalidResult();
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: {
        status: "failed",
        stderr: expect.stringContaining("plain objects"),
      },
    });
  });

  it("imports the root module by the scheme's own name", async () => {
    const response = await runtime({
      source: `
        import { greet, ToolError } from "codemode";
        import { failTool, ToolError as AgentError } from "codemode:test-agent";
        export default async () => {
          const greeter = await greet("root");
          let error;
          try { await failTool(); } catch (caught) { error = caught; }
          return { said: await greeter.say(), same: ToolError === AgentError, tool: error instanceof ToolError };
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result).toMatchObject({
      status: "completed",
      value: { said: "hello root", same: true, tool: true },
    });
  });

  it("exposes only the functions a host module declares", async () => {
    const response = await runtime({
      source: `
        import * as host from "codemode:test-host";
        export default () => Object.keys(host).sort();
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result.value).toEqual([
      "approve",
      "approveLater",
      "delete",
      "echo",
      "execution",
      "executionGate",
      "failNamed",
      "failTool",
      "gate",
      "hold",
      "invalidResult",
      "largeError",
      "marker",
      "slow",
      "slowTick",
      "sum",
      "tick",
      "unsafeGate",
      "wait",
    ]);
  });

  it("hands host modules a run's metadata and keeps it from the run's code", async () => {
    const response = await SELF.fetch("https://example.test/runtime-stub", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: `
          import { execution } from "codemode:test-host";
          export default async (input) => ({
            execution: await execution(),
            seen: JSON.stringify({ input, env: process.env, argv: process.argv, globals: Object.keys(globalThis) }),
          });
        `,
        metadata: { conversation: "secret-conversation" },
      }),
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const { value } = JSON.parse(text) as {
      value: { execution: { metadata: unknown }; seen: string };
    };
    expect(value.execution).toMatchObject({
      metadata: { conversation: "secret-conversation" },
    });
    expect(value.seen).not.toContain("secret-conversation");
  });

  it("gives host modules empty metadata when a run has none", async () => {
    const response = await runtime({
      source: `import { execution } from "codemode:test-host"; export default () => execution();`,
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result.value.metadata).toEqual({});
  });

  it("fails to link an import the host module does not export", async () => {
    const response = await runtime({
      source: `
        import { call } from "codemode:test-host";
        export default () => call("echo");
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: { status: "failed", stderr: expect.stringContaining("does not provide") },
    });
  });

  it("runs container commands from isolate code through codemode:container", async () => {
    const response = await runtime({
      source: `
        import { exec } from "codemode:container";
        export default () =>
          exec("npm test", { cwd: "/workspace/app", env: { WHO: "isolate" }, stdin: "y" });
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: {
        status: "completed",
        value: {
          exitCode: 8,
          stdout: "ran npm test in /workspace/app with isolate and y\n",
          stderr: "warn\n",
        },
      },
    });
  });

  it("rejects a malformed codemode:container call inside the isolate", async () => {
    const response = await runtime({
      source: `
        import { exec } from "codemode:container";
        export default async () => {
          try {
            await exec("ls", { shell: "zsh" });
            return "ran";
          } catch (error) {
            return error.message;
          }
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result.value).toContain('unknown option "shell"');
  });

  it("rejects a cyclic argument with a clear error", async () => {
    const response = await runtime({
      source: `
        import { echo } from "codemode:test-host";
        export default async () => {
          const value = {};
          value.self = value;
          try {
            await echo(value);
            return "sent";
          } catch (error) {
            return error.message;
          }
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result.value, text).toContain("acyclic");
  });

  it("fails a run when a floating promise at module scope rejects", async () => {
    const response = await runtime({
      source: `
        import fs from "node:fs/promises";
        (async () => {
          await fs.writeFile("/workspace/floating.txt", "never");
        })();
        export default () => "returned";
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const { result } = JSON.parse(text);
    expect(result, text).toMatchObject({ status: "failed", exitCode: 1 });
    expect(result.stderr, text).toContain("node:fs writeFile can't run at module scope");
  });

  it("fails a run that caught a call refused at module scope", async () => {
    const response = await runtime({
      source: `
        import { echo } from "codemode:test-host";
        (async () => {
          try {
            await echo("too early");
          } catch {}
        })();
        export default () => "returned";
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const { result } = JSON.parse(text);
    expect(result, text).toMatchObject({ status: "failed", exitCode: 1 });
    expect(result.stderr, text).toContain("codemode:test-host echo can't run at module scope");
  });

  it("names the call when top-level await does I/O", async () => {
    const response = await runtime({
      source: `
        import fs from "node:fs/promises";
        await fs.readdir("/workspace");
        export default () => "returned";
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const { result } = JSON.parse(text);
    expect(result, text).toMatchObject({ status: "failed", exitCode: 1 });
    expect(result.stderr, text).toContain("node:fs readdir can't run at module scope");
  });

  it("fails a run when a promise the default export left behind rejects", async () => {
    const response = await runtime({
      source: `
        export default async () => {
          Promise.reject(new Error("left behind"));
          return "returned";
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const { result } = JSON.parse(text);
    expect(result, text).toMatchObject({ status: "failed", exitCode: 1 });
    expect(result.stderr, text).toContain("left behind");
  });

  it("ignores a rejection the module handles", async () => {
    const response = await runtime({
      source: `
        export default async () => {
          const failing = Promise.reject(new Error("handled"));
          await new Promise((resolve) => setTimeout(resolve, 0));
          return await failing.catch((error) => error.message);
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result, text).toMatchObject({ status: "completed", value: "handled" });
  });

  it("creates its root in a fresh Workspace", async () => {
    const response = await SELF.fetch(
      `https://example.test/runtime?object=${crypto.randomUUID()}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: `
            import fs from "node:fs/promises";
            export default async () => {
              await fs.writeFile("/workspace/first.txt", "written");
              return await fs.readdir("/workspace");
            };
          `,
        }),
      },
    );
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result, text).toMatchObject({
      status: "completed",
      value: ["first.txt"],
    });
  });

  it("drops undefined fields from a run result, as JSON does", async () => {
    const response = await runtime({
      source: `export default () => ({ kept: 1, dropped: undefined, nested: { also: undefined } });`,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result, text).toMatchObject({
      status: "completed",
      value: { kept: 1, nested: {} },
    });
    expect(JSON.parse(text).result.value).not.toHaveProperty("dropped");
  });

  it("does not expose unrestricted host operations through the node:fs dispatcher", async () => {
    const response = await runtime({
      source: `
        export default async function () {
          const call = globalThis[Symbol.for("cloudflare.workspace.runtime.call")];
          return call("fs", "find", ["/workspace"]);
        }
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: {
        status: "failed",
        stderr: expect.stringContaining("internal Workspace filesystem dispatcher"),
      },
    });
  });

  it("preserves supported node:fs write and relative-symlink semantics", async () => {
    const response = await runtime({
      source: `
        import fs from "node:fs/promises";
        export default async function () {
          await fs.mkdir("/workspace/links", { recursive: true });
          await fs.writeFile("/workspace/target.txt", "target");
          await fs.symlink("../target.txt", "/workspace/links/target");
          let exclusive;
          try { await fs.writeFile("/workspace/target.txt", "overwrite", { flag: "wx" }); }
          catch (error) { exclusive = error.code; }
          let missingParent;
          try { await fs.writeFile("/workspace/missing/file.txt", "nope"); }
          catch (error) { missingParent = error.code; }
          let unsupportedEncoding;
          try { await fs.readFile("/workspace/target.txt", "base64"); }
          catch (error) { unsupportedEncoding = error.message; }
          return {
            exclusive,
            missingParent,
            unsupportedEncoding,
            link: await fs.readlink("/workspace/links/target"),
            isLink: (await fs.lstat("/workspace/links/target")).isSymbolicLink(),
          };
        }
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: {
        status: "completed",
        value: {
          exclusive: "EEXIST",
          missingParent: "ENOENT",
          unsupportedEncoding: expect.stringContaining("supports only utf8"),
          link: "../target.txt",
          isLink: true,
        },
      },
    });
  });

  it("confines codemode:git operations to the backend root", async () => {
    const response = await runtime({
      source: `
        import { status } from "codemode:git";
        export default () => status({ dir: "/" });
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({
      result: {
        status: "failed",
        stderr: expect.stringContaining("must stay under /workspace"),
      },
    });
  });

  it("confines a leading Git CLI -C to the runtime root", async () => {
    const response = await runtime({
      source: `
        import { cli } from "codemode:git";
        export default () => cli({ cwd: "/workspace", argv: ["-C", "/outside", "status"] });
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: {
        status: "failed",
        stderr: expect.stringContaining("must stay under /workspace"),
      },
    });
  });

  it("runs a Git CLI command in a leading -C directory", async () => {
    const response = await runtime({
      source: `
        import { cli } from "codemode:git";
        export default async () => {
          await cli({ cwd: "/workspace", argv: ["init", "c-repo"] });
          return cli({ cwd: "/workspace", argv: ["-C", "c-repo", "rev-parse", "--show-toplevel"] });
        };
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text).result, text).toMatchObject({
      status: "completed",
      value: { exitCode: 0, stdout: expect.stringContaining("/workspace/c-repo") },
    });
  });

  it("rejects Git CLI path overrides after the subcommand", async () => {
    const response = await runtime({
      source: `
        import { cli } from "codemode:git";
        export default () => cli({ cwd: "/workspace", argv: ["status", "--git-dir=/outside"] });
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: {
        status: "failed",
        stderr: expect.stringContaining("path overrides are not available"),
      },
    });
  });

  it("denies host-side Artifact import authority by default", async () => {
    const response = await runtime({
      source: `
        import { importArtifact } from "codemode:artifacts";
        export default () => importArtifact("repo", { url: "https://example.com/repo.git" });
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: {
        status: "failed",
        stderr: expect.stringContaining("createArtifactsModule"),
      },
    });
  });

  it("denies host-side Git network authority by default", async () => {
    const response = await runtime({
      source: `
        import { clone } from "codemode:git";
        export default () => clone({ url: "https://example.com/repository.git", dir: "/workspace/repository" });
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text), text).toMatchObject({
      result: {
        status: "failed",
        stderr: expect.stringContaining("createGitModule"),
      },
    });
  });

  it("rejects codemode:git paths that traverse a symlink", async () => {
    await write("/outside/repository/README.md", "outside");
    await symlink("/outside/repository", "/workspace/linked-repository");
    const response = await runtime({
      source: `
        import { status } from "codemode:git";
        export default () => status({ dir: "/workspace/linked-repository" });
      `,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({
      result: {
        status: "failed",
        stderr: expect.stringContaining("cannot traverse symbolic link"),
      },
    });
  });

  it("loads transitive durable relative modules", async () => {
    await write("/workspace/lib/math.js", "export const add = (a, b) => a + b;");
    await write(
      "/workspace/task.js",
      `
        import { add } from "./lib/math.js";
        import { writeFile } from "node:fs/promises";
        export default async function task(input) {
          const value = add(input.a, input.b);
          await writeFile("/workspace/module-result.txt", String(value));
          return value;
        }
      `,
    );
    const response = await runtime({
      source: `import task from "./task.js"; export default task;`,
      value: { a: 2, b: 5 },
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ result: { value: 7 } });
    expect(await read("/workspace/module-result.txt")).toBe("7");
  });

  it("bounds thrown errors before transport and persistence", async () => {
    const response = await runtime({
      source: `export default () => { throw new Error("🙂".repeat(1024)); };`,
      cwd: "/workspace",
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const payload = JSON.parse(text);
    expect(payload.result.status).toBe("failed");
    expect(new TextEncoder().encode(payload.result.stderr).byteLength).toBeLessThanOrEqual(64);
  });

  it("supports start, kill, get, tail result, and dispose for isolate execution", async () => {
    const id = `managed-${crypto.randomUUID()}`;
    const start = await SELF.fetch("https://example.test/runtime-start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id,
        source: `export default async function () { await new Promise((resolve) => setTimeout(resolve, 10000)); }`,
      }),
    });
    expect(start.status).toBe(200);
    const killed = await SELF.fetch(
      `https://example.test/runtime-kill?id=${encodeURIComponent(id)}`,
      { method: "POST" },
    );
    expect(killed.status).toBe(204);
    const result = await SELF.fetch(
      `https://example.test/runtime-get?id=${encodeURIComponent(id)}`,
    );
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      status: "cancelled",
      exitCode: 130,
    });
    const tail = await SELF.fetch(
      `https://example.test/runtime-get?id=${encodeURIComponent(id)}&resume=tail`,
    );
    expect(tail.status).toBe(200);
    expect(await tail.json()).toMatchObject({ status: "cancelled", exitCode: 130 });
    const disposed = await SELF.fetch(
      `https://example.test/runtime-dispose?id=${encodeURIComponent(id)}`,
      { method: "POST" },
    );
    expect(disposed.status).toBe(204);
    const missing = await SELF.fetch(
      `https://example.test/runtime-get?id=${encodeURIComponent(id)}`,
    );
    expect(missing.status).toBe(400);
  });
});

// The Worker Loader resolves import specifiers differently under its
// legacy and new module registries, so each case runs on both.
describe.each([
  ["the legacy module registry", "codemode"],
  ["the new module registry", "codemode-new-registry"],
])("module resolution on %s", (_label, backend) => {
  async function run(source: string, cwd = "/workspace/app") {
    const response = await runtime({ source, cwd, backend });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return (JSON.parse(text) as { result: { status: string; value?: unknown; stderr?: string } })
      .result;
  }

  it("runs Node.js built-ins the runtime provides, by node: or bare name", async () => {
    const result = await run(`
      import { join } from "node:path";
      import { createHash } from "node:crypto";
      import { gzipSync, gunzipSync } from "node:zlib";
      import path from "path";
      export default () => ({
        joined: join("/workspace", "a", "..", "b.txt"),
        bare: path.basename("/workspace/c.txt"),
        sha: createHash("sha256").update("abc").digest("hex").slice(0, 8),
        zipped: gunzipSync(gzipSync("round trip")).toString(),
      });
    `);
    expect(result).toMatchObject({
      status: "completed",
      value: { joined: "/workspace/b.txt", bare: "c.txt", sha: "ba7816bf", zipped: "round trip" },
    });
  });

  it("runs a default export re-exported from a workspace file", async () => {
    await write(
      "/workspace/app/main.js",
      `import fs from "node:fs/promises";
      export default async (input) => {
        await fs.writeFile("/workspace/app/out.txt", String(input.n * 21));
        return fs.readFile("/workspace/app/out.txt", "utf8");
      };`,
    );
    const response = await runtime({
      source: `export { default } from "./main.js";`,
      cwd: "/workspace/app",
      backend,
      value: { n: 2 },
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ result: { status: "completed", value: "42" } });
  });

  it("runs the Node.js timer, async context, and diagnostics built-ins", async () => {
    const result = await run(`
      import { setTimeout as fire } from "node:timers";
      import { setTimeout as sleep } from "node:timers/promises";
      import { AsyncLocalStorage } from "node:async_hooks";
      import diagnostics from "node:diagnostics_channel";
      export default async () => {
        const fired = await new Promise((resolve) => fire(() => resolve("fired"), 1));
        const slept = await sleep(1, "slept");
        const storage = new AsyncLocalStorage();
        const stored = await storage.run(7, async () => {
          await sleep(1);
          return storage.getStore();
        });
        const channel = diagnostics.channel("probe");
        let published;
        channel.subscribe((message) => {
          published = message;
        });
        channel.publish("sent");
        return { fired, slept, stored, published };
      };
    `);
    expect(result).toMatchObject({
      status: "completed",
      value: { fired: "fired", slept: "slept", stored: 7, published: "sent" },
    });
  });

  it("resolves bare, relative, and absolute imports from nested directories", async () => {
    await write(
      "/workspace/app/lib/util.js",
      `import { double } from "math-kit";
       import { echo } from "codemode:test-host";
       import { shared } from "/workspace/shared/abs.js";
       export const fromNested = async () => ({ doubled: double(2), echoed: await echo("nested"), shared });`,
    );
    await write("/workspace/shared/abs.js", `export const shared = "absolute";`);

    const result = await run(`
      import { double } from "math-kit";
      import { echo } from "codemode:test-host";
      import { fromNested } from "./lib/util.js";
      import { shared } from "/workspace/shared/abs.js";
      const lazy = await import("/workspace/shared/abs.js");
      export default async () => ({
        doubled: double(1),
        echoed: await echo("entry"),
        nested: await fromNested(),
        shared,
        lazy: lazy.shared,
      });
    `);
    expect(result).toMatchObject({
      status: "completed",
      value: {
        doubled: 2,
        echoed: { args: ["entry"] },
        nested: { doubled: 4, echoed: { args: ["nested"] }, shared: "absolute" },
        shared: "absolute",
        lazy: "absolute",
      },
    });
  });

  it("shares one instance of a configured module across directories", async () => {
    await write(
      "/workspace/app/deep/er/bump.js",
      `import { bump } from "counter"; export const again = () => bump();`,
    );
    const result = await run(`
      import { bump } from "counter";
      import { again } from "./deep/er/bump.js";
      export default () => { bump(); return again(); };
    `);
    expect(result).toMatchObject({ status: "completed", value: 2 });
  });

  it("names a module as it was written when linking fails", async () => {
    const result = await run(`import { missing } from "math-kit"; export default missing;`);
    expect(result).toMatchObject({
      status: "failed",
      stderr: expect.stringContaining("'math-kit'"),
    });
    expect(result).not.toMatchObject({ stderr: expect.stringContaining("__modules__") });
  });

  it("lets a configured module import other configured and host modules", async () => {
    const result = await run(`
      import { both } from "facade";
      export default () => both(3);
    `);
    expect(result).toMatchObject({
      status: "completed",
      value: { doubled: 6, echoed: { args: [3] } },
    });
  });
});

describe("durable executions", () => {
  const source = `
    import fs from "node:fs/promises";
    import { tick, gate } from "codemode:test-host";
    export default async function () {
      const roll = Math.random();
      console.log("a");
      await fs.writeFile("/workspace/roll.txt", String(roll));
      const first = await tick("work");
      await gate();
      console.log("b");
      const second = await tick("work");
      return { roll, saved: await fs.readFile("/workspace/roll.txt", "utf8"), first, second };
    }
  `;

  async function start(
    id: string,
    body: {
      source: string;
      onInterrupt?: string;
      network?: boolean;
      metadata?: Record<string, string>;
      detach?: boolean;
    },
  ) {
    const response = await SELF.fetch("https://example.test/durable-start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, ...body }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    await SELF.fetch("https://example.test/durable-restart", { method: "POST" });
  }

  async function result(id: string, options: { network?: boolean } = {}) {
    const response = await SELF.fetch(
      `https://example.test/runtime-get?id=${encodeURIComponent(id)}${options.network === true ? "&network" : ""}`,
    );
    return (await response.json()) as {
      status: string;
      exitCode: number;
      stdout: string;
      stderr: string;
      value?: unknown;
    };
  }

  async function calls() {
    return (await (await SELF.fetch("https://example.test/durable-calls")).json()) as Record<
      string,
      number
    >;
  }

  it("replays a run after a restart without repeating its calls or output", async () => {
    await start("durable-replay", { source, onInterrupt: "replay" });
    const settled = await result("durable-replay");
    expect(settled).toMatchObject({ status: "completed", exitCode: 0, stdout: "a\nb\n" });
    const value = settled.value as { roll: number; saved: string; first: number; second: number };
    expect(value.saved).toBe(String(value.roll));
    expect(value).toMatchObject({ first: 1, second: 2 });
    // The first tick came from the journal. The gate was in flight, so
    // it ran again.
    expect(await calls()).toEqual({ work: 2, gate: 2 });
  });

  it("hands onDetachedExit the metadata of a detached run that failed because it was interrupted", async () => {
    await start("exit-fail-metadata", {
      source,
      onInterrupt: "fail",
      metadata: { conversation: "c2" },
      detach: true,
    });
    expect(await result("exit-fail-metadata")).toMatchObject({ status: "failed" });
    let heard: Array<{ status: string; metadata: Record<string, string> }> = [];
    for (let attempt = 0; attempt < 200 && heard.length === 0; attempt += 1) {
      const response = await SELF.fetch("https://example.test/exits?id=exit-fail-metadata");
      heard = (await response.json()) as typeof heard;
      if (heard.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(heard).toMatchObject([{ status: "failed", metadata: { conversation: "c2" } }]);
  });

  it("replays the clock a run read before it was interrupted", async () => {
    await start("durable-clock", {
      source: `
        import fs from "node:fs/promises";
        import { gate, tick } from "codemode:test-host";
        export default async function () {
          const started = Date.now();
          await fs.writeFile("/workspace/clock.txt", String(started));
          await new Promise((resolve) => setTimeout(resolve, 5));
          const slept = new Date().getTime();
          await tick(slept - started >= 5 ? "slept" : "early");
          await gate();
          return { started, slept, later: Date.now() >= slept };
        }
      `,
      onInterrupt: "replay",
    });
    const settled = await result("durable-clock");
    expect(settled, settled.stderr).toMatchObject({
      status: "completed",
      value: { later: true },
    });
    expect(await calls()).toEqual({ slept: 1, gate: 2 });
  });

  it("doesn't wait out a replayed run's sleeps again", async () => {
    await start("durable-sleep", {
      source: `
        import { gate, tick } from "codemode:test-host";
        export default async function () {
          const started = Date.now();
          for (let index = 0; index < 3; index += 1) {
            await new Promise((resolve) => setTimeout(resolve, 1000));
            await tick("slept");
          }
          await gate();
          return Date.now() - started;
        }
      `,
      onInterrupt: "replay",
    });
    const resumed = Date.now();
    const settled = await result("durable-sleep");
    expect(Date.now() - resumed).toBeLessThan(1000);
    // The clock still counts the sleeps.
    expect(settled).toMatchObject({ status: "completed" });
    expect(settled.value).toBeGreaterThanOrEqual(3000);
    expect(await calls()).toEqual({ slept: 3, gate: 2 });
  });

  it("tells host calls the same execution after a restart", async () => {
    await start("durable-execution", {
      source: `
        import { executionGate } from "codemode:test-host";
        export default async () => executionGate();
      `,
      onInterrupt: "replay",
      metadata: { conversation: "c1" },
    });
    const execution = {
      id: "durable-execution",
      metadata: { conversation: "c1" },
    };
    expect(await result("durable-execution")).toMatchObject({
      status: "completed",
      value: execution,
    });
    // The gate was in flight at the restart, so it ran again.
    const seen = await (await SELF.fetch("https://example.test/durable-executions")).json();
    expect(seen).toEqual([execution, execution]);
  });

  it("restarts a run from the beginning", async () => {
    await start("durable-restart", { source, onInterrupt: "restart" });
    const settled = await result("durable-restart");
    expect(settled).toMatchObject({ status: "completed", stdout: "a\na\nb\n" });
    expect(settled.stderr).toContain("restarted from the beginning");
    expect(settled.value).toMatchObject({ first: 2, second: 3 });
    expect(await calls()).toEqual({ work: 3, gate: 2 });
  });

  it("fails a replay that takes a different path", async () => {
    await start("durable-diverge", {
      source: `
        import fs from "node:fs/promises";
        import { gate, tick } from "codemode:test-host";
        export default async function () {
          // Generated keys are the one source of randomness a replay
          // doesn't repeat.
          const key = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
          const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key));
          await fs.writeFile("/workspace/" + raw.slice(0, 8).join("-") + ".txt", "x");
          await gate();
          await tick("after");
        }
      `,
      onInterrupt: "replay",
    });
    const settled = await result("durable-diverge");
    expect(settled).toMatchObject({ status: "failed", exitCode: 1 });
    expect(settled.stderr).toContain("took a different path");
    expect(await calls()).toEqual({ gate: 1 });
  });

  it("repeats a run's random numbers when it replays", async () => {
    await start("durable-random", {
      source: `
        import { gate } from "codemode:test-host";
        export default async function () {
          // Short enough to stay under the test backend's output limit.
          const values = [
            Math.random().toFixed(8),
            crypto.randomUUID().slice(0, 13),
            crypto.getRandomValues(new Uint8Array(4)).join(","),
          ];
          console.log(values.join(" "));
          await gate();
          return values;
        }
      `,
      onInterrupt: "replay",
    });
    const settled = await result("durable-random");
    // The replay checks the line it prints against the one recorded, and
    // would fail on a different one.
    expect(settled).toMatchObject({ status: "completed", exitCode: 0 });
    expect(settled.stdout).toBe(`${(settled.value as string[]).join(" ")}\n`);
  });

  it("delivers replayed responses in the order they first arrived", async () => {
    await start("durable-order", {
      source: `
        import { gate, wait } from "codemode:test-host";
        export default async function () {
          const slow = wait(80, "slow").then(() => "slow");
          const fast = wait(5, "fast").then(() => "fast");
          const winner = await Promise.race([slow, fast]);
          await Promise.all([slow, fast]);
          console.log(winner);
          await gate();
          return winner;
        }
      `,
      onInterrupt: "replay",
    });
    const settled = await result("durable-order");
    expect(settled).toMatchObject({ status: "completed", stdout: "fast\n", value: "fast" });
    expect(await calls()).toEqual({ slow: 1, fast: 1, gate: 2 });
  });

  it("fires replayed timers in order with replayed responses", async () => {
    await start("durable-race", {
      source: `
        import { gate, wait } from "codemode:test-host";
        // unref() checks the timers hand back the same kind of handle as
        // the runtime's own.
        const sleep = (ms, value) =>
          new Promise((resolve) => setTimeout(() => resolve(value), ms).unref());
        export default async function () {
          const long = wait(150, "long");
          const first = await Promise.race([sleep(20, "timer"), long.then(() => "call")]);
          await long;
          const short = wait(5, "short");
          const second = await Promise.race([sleep(150, "timer"), short.then(() => "call")]);
          console.log(first, second);
          await gate();
          return [first, second];
        }
      `,
      onInterrupt: "replay",
    });
    const settled = await result("durable-race");
    expect(settled).toMatchObject({ status: "completed", stdout: "timer call\n" });
    expect(await calls()).toEqual({ long: 1, short: 1, gate: 2 });
  });

  it("keeps the live order when the run computes between events", async () => {
    await start("durable-compute", {
      source: `
        import { gate, wait } from "codemode:test-host";
        const sleep = (ms, value) => new Promise((resolve) => setTimeout(resolve, ms));
        export default async function () {
          // The clock doesn't move while code computes, so the timer is
          // due earlier by the clock than it fires in fact.
          let x = 0;
          for (let i = 0; i < 1e9; i++) x ^= i;
          const call = wait(100, "call").then(() => "call");
          const winner = await Promise.race([sleep(300, "timer"), call]);
          await call;
          console.log(winner, x > -1);
          await gate();
          return winner;
        }
      `,
      onInterrupt: "replay",
    });
    const settled = await result("durable-compute");
    expect(settled).toMatchObject({ status: "completed", stdout: "call true\n", value: "call" });
  });

  it("journals fetch so a replay doesn't send it again", async () => {
    await start("durable-fetch", {
      source: `
        import { gate } from "codemode:test-host";
        export default async function () {
          const response = await fetch("https://gateway.test/items", { method: "POST", body: "hi" });
          const text = await response.text();
          console.log(response.status, response.headers.get("x-count"), text);
          await gate();
          return text;
        }
      `,
      onInterrupt: "replay",
      network: true,
    });
    const settled = await result("durable-fetch", { network: true });
    expect(settled).toMatchObject({
      status: "completed",
      stdout: "200 1 POST /items hi #1\n",
      value: "POST /items hi #1",
    });
    expect(await calls()).toEqual({ fetch: 1, gate: 2 });
  });

  it("streams a replayable run's fetch body larger than one call carries, and replays it", async () => {
    await start("durable-fetch-stream", {
      source: `
        import { gate } from "codemode:test-host";
        export default async function () {
          const response = await fetch("https://gateway.test/bytes/200000");
          const reader = response.body.getReader();
          let total = 0;
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            total += value.byteLength;
          }
          const refused = await fetch("https://gateway.test/bytes/200000")
            .then((response) => response.text())
            .then(() => "read", (error) => error.message);
          await gate();
          return { total, refused };
        }
      `,
      onInterrupt: "replay",
      network: true,
    });
    const settled = await result("durable-fetch-stream", { network: true });
    expect(settled).toMatchObject({
      status: "completed",
      value: {
        total: 200000,
        refused:
          "fetch response body exceeds 1024 bytes; read response.body as a stream for larger responses.",
      },
    });
    expect(await calls()).toEqual({ fetch: 2, gate: 2 });
  });

  it("replays fetch bodies read side by side with a timer", async () => {
    await start("durable-fetch-race", {
      source: `
        import { gate } from "codemode:test-host";
        export default async function () {
          const order = [];
          const read = async (bytes, name) => {
            const reader = (await fetch("https://gateway.test/bytes/" + bytes)).body.getReader();
            let total = 0;
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              total += value.byteLength;
              order.push(name);
            }
            return total;
          };
          const timer = new Promise((resolve) => setTimeout(() => resolve(order.push("timer")), 5));
          const [a, b] = await Promise.all([read(150000, "a"), read(90000, "b"), timer]);
          console.log(order.join(","));
          await gate();
          return { a, b };
        }
      `,
      onInterrupt: "replay",
      network: true,
    });
    const settled = await result("durable-fetch-race", { network: true });
    expect(settled).toMatchObject({ status: "completed", value: { a: 150000, b: 90000 } });
    expect(await calls()).toEqual({ fetch: 2, gate: 2 });
  });

  it("doesn't count a replayable run's fetches toward its capability calls", async () => {
    await start("durable-many-fetches", {
      source: `
        import { gate } from "codemode:test-host";
        export default async function () {
          // More than the default 256 capability calls, a dozen at a time.
          for (let round = 0; round < 25; round++) {
            await Promise.all(Array.from({ length: 12 }, () => fetch("https://gateway.test/x")));
          }
          await gate();
          return "done";
        }
      `,
      onInterrupt: "replay",
      network: true,
    });
    const settled = await result("durable-many-fetches", { network: true });
    expect(settled).toMatchObject({ status: "completed", value: "done" });
    expect(await calls()).toEqual({ fetch: 300, gate: 2 });
  });

  const durableFileHandleSource = `
        import fs from "node:fs/promises";
        import { gate } from "codemode:test-host";
        const text = (result) => new TextDecoder().decode(result.buffer.subarray(0, result.bytesRead));
        export default async function () {
          const handle = await fs.open("/workspace/durable-large.txt");
          const before = await handle.read({ buffer: new Uint8Array(4) });
          await gate();
          const after = await handle.read({ buffer: new Uint8Array(4) });
          const far = await handle.read(new Uint8Array(5), 0, 5, 2995);
          await handle.close();
          return { before: text(before), after: text(after), far: text(far) };
        }
      `;

  it("replays a run's FileHandle reads from its journal", async () => {
    await write("/workspace/durable-large.txt", "0123456789".repeat(500));
    const started = await SELF.fetch("https://example.test/durable-start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "durable-file-handle",
        onInterrupt: "replay",
        source: durableFileHandleSource,
      }),
    });
    expect(started.status, await started.clone().text()).toBe(200);
    // The run has read its first range and waits at the gate. A replay
    // that read it again would see this instead.
    await write("/workspace/durable-large.txt", "abcdefghij".repeat(500));
    await SELF.fetch("https://example.test/durable-restart", { method: "POST" });
    const settled = await result("durable-file-handle");
    expect(settled).toMatchObject({
      status: "completed",
      value: { before: "0123", after: "efgh", far: "fghij" },
    });
  });

  it("fails a replay that prints different output", async () => {
    await start("durable-output", {
      source: `
        import { gate } from "codemode:test-host";
        export default async function () {
          const key = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
          console.log(new Uint8Array(await crypto.subtle.exportKey("raw", key)).slice(0, 8).join(","));
          await gate();
        }
      `,
      onInterrupt: "replay",
      // This backend's output limit leaves the whole message.
      network: true,
    });
    const settled = await result("durable-output", { network: true });
    expect(settled).toMatchObject({ status: "failed", exitCode: 1 });
    expect(settled.stderr).toContain("it wrote different stdout from the first time");
  });

  it("fails a replay interrupted during a call that isn't safe to repeat", async () => {
    await start("durable-unsafe", {
      source: `
        import { unsafeGate } from "codemode:test-host";
        export default async function () {
          await unsafeGate();
        }
      `,
      onInterrupt: "replay",
      network: true,
    });
    const settled = await result("durable-unsafe", { network: true });
    expect(settled).toMatchObject({ status: "failed", exitCode: 1 });
    expect(settled.stderr).toContain(
      "interrupted while codemode:test-host.unsafeGate was running, which isn't safe to repeat",
    );
    expect(await calls()).toEqual({ gate: 1 });
  });

  it("replays a run interrupted a second time during its replay", async () => {
    await start("durable-twice", {
      source: `
        import { gate, hold, tick } from "codemode:test-host";
        export default async function () {
          console.log("one", await tick("a"));
          await gate();
          console.log("two", await tick("b"));
          await hold("second");
          console.log("three", await tick("c"));
          return Math.random();
        }
      `,
      onInterrupt: "replay",
    });
    // Resume the run, and wait for it to reach the second hold.
    await SELF.fetch("https://example.test/durable-recover", { method: "POST" });
    for (let attempt = 0; attempt < 100 && (await calls()).second !== 1; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await SELF.fetch("https://example.test/durable-restart?open=second", { method: "POST" });
    const settled = await result("durable-twice");
    expect(settled).toMatchObject({ status: "completed", stdout: "one 1\ntwo 1\nthree 1\n" });
    // Each tick ran once. The gate and the hold were each in flight at an
    // interruption, so each ran again once.
    expect(await calls()).toEqual({ a: 1, gate: 2, b: 1, second: 2, c: 1 });
  });

  it("fails an interrupted run by default", async () => {
    await start("durable-fail", { source });
    const settled = await result("durable-fail");
    expect(settled).toMatchObject({ status: "failed", exitCode: 1 });
    expect(settled.stderr).toContain("interrupted when its Workspace runtime restarted");
  });

  it("replays calls on exported objects and their fallbacks without making them again", async () => {
    await start("durable-exports", {
      source: `
        import { gate } from "codemode:test-host";
        import { main } from "codemode:test-objects";
        export default async function () {
          const before = [await main.ping(), await main.list_issues({ page: 1 })];
          await gate();
          return { before, after: await main["files.read"]("x") };
        }
      `,
      onInterrupt: "replay",
    });
    expect(await result("durable-exports")).toMatchObject({
      status: "completed",
      value: {
        before: ["pong main", { tool: "list_issues", args: [{ page: 1 }] }],
        after: { tool: "files.read", args: ["x"] },
      },
    });
    expect(await calls()).toEqual({
      "ping main": 1,
      "tool main.list_issues": 1,
      gate: 2,
      "tool main.files.read": 1,
    });
  });

  it("continues an iterator from its last journaled page after a restart", async () => {
    await start("durable-pages", {
      source: `
        import { gate } from "codemode:test-host";
        import { main } from "codemode:test-objects";
        export default async function () {
          const pages = main.list_issues.pages({});
          const first = await pages.next();
          await gate();
          const rest = [];
          for await (const page of pages) rest.push(page.cursor);
          return { first: first.value.cursor, rest };
        }
      `,
      onInterrupt: "replay",
    });
    expect(await result("durable-pages")).toMatchObject({
      status: "completed",
      value: { first: 0, rest: [1, 2] },
    });
    // The first page came from the journal after the restart, and the rest were read live from
    // the state it carried, so each page was read once.
    expect(await calls()).toEqual({
      "page main.list_issues 0": 1,
      gate: 2,
      "page main.list_issues 1": 1,
      "page main.list_issues 2": 1,
    });
  });

  it("resumes runs when the host calls recover", async () => {
    await start("durable-recover", { source, onInterrupt: "replay" });
    await SELF.fetch("https://example.test/durable-recover", { method: "POST" });
    for (let attempt = 0; attempt < 100 && (await calls()).work !== 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await calls()).toEqual({ work: 2, gate: 2 });
    expect(await result("durable-recover")).toMatchObject({ status: "completed" });
  });
});

describe("interrupts", () => {
  type Pending = {
    id: string;
    backend: string;
    callId: string;
    payload: unknown;
    since: number;
    metadata: Record<string, string>;
    paused: boolean;
  };

  async function start(id: string, source: string, options: Record<string, unknown> = {}) {
    const response = await SELF.fetch("https://example.test/interrupt-start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, source, ...options }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
  }

  async function pending(id: string): Promise<Pending[]> {
    const response = await SELF.fetch("https://example.test/interrupt-pending");
    return ((await response.json()) as Pending[]).filter((call) => call.id === id);
  }

  // The first of a run's calls to wait, other than `skip`, once one does.
  async function waitingCall(id: string, skip?: string): Promise<Pending> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const call = (await pending(id)).find((item) => item.callId !== skip);
      if (call !== undefined) return call;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`no call of ${id} is waiting`);
  }

  async function respond(id: string, callId: string, value: unknown, backend?: string) {
    const response = await SELF.fetch("https://example.test/interrupt-respond", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, callId, value, backend }),
    });
    return (await response.json()) as { ok: boolean; code?: string; message?: string };
  }

  async function result(id: string, backend = "codemode") {
    const response = await SELF.fetch(
      `https://example.test/runtime-get?id=${encodeURIComponent(id)}&backend=${backend}`,
    );
    return (await response.json()) as {
      status: string;
      stdout: string;
      stderr: string;
      value?: unknown;
    };
  }

  async function calls() {
    return (await (await SELF.fetch("https://example.test/durable-calls")).json()) as Record<
      string,
      number
    >;
  }

  // The calls the host made into a run's Dynamic Workers, on the watched backend, and whether
  // each has ended.
  async function evaluations(id: string) {
    const response = await SELF.fetch(
      `https://example.test/evaluations?run=${encodeURIComponent(id)}`,
    );
    return ((await response.json()) as Array<{ ended: boolean }>).map((call) => call.ended);
  }

  // Starts a run on the watched backend, which notes its calls into Dynamic Workers.
  const watched = (id: string) => ({ backend: "codemode-watched", env: { RUN: id } });

  const approval = `
    import { approve, tick } from "codemode:test-host";
    export default async function () {
      console.log("before", await tick("a"));
      const answer = await approve("deploy");
      console.log("after", answer.ok);
      return answer;
    }
  `;

  it("waits for an answer, then resumes where it was", async () => {
    await start("wait-answer", approval);
    const call = await waitingCall("wait-answer");
    expect(call).toMatchObject({
      backend: "codemode",
      callId: expect.any(String),
      payload: { kind: "approval", action: "deploy" },
      metadata: {},
    });
    await expect(respond("wait-answer", call.callId, { ok: true })).resolves.toEqual({ ok: true });
    expect(await result("wait-answer")).toMatchObject({
      status: "completed",
      stdout: "before 1\nafter true\n",
      value: { ok: true },
    });
    // The function ran again to get its answer; nothing else repeated.
    expect(await calls()).toEqual({ a: 1, "ask:deploy": 2, "answered:deploy": 1 });
    expect(await pending("wait-answer")).toEqual([]);
    await expect(respond("wait-answer", call.callId, { ok: true })).resolves.toEqual({
      ok: false,
      code: "ENOTWAITING",
      message: `execution wait-answer has no call ${call.callId} waiting for an answer`,
    });
  });

  async function sessionEvents(id: string) {
    const response = await SELF.fetch(
      `https://example.test/session-events?id=${encodeURIComponent(id)}`,
    );
    return (await response.json()) as string[];
  }

  // Two concurrent first reads of a scoped context, a wait, and one
  // more call to it if the answer is ok.
  const session = `
    import { approve } from "codemode:test-host";
    import { use } from "codemode:test-session";
    export default async function () {
      const before = await Promise.all([use(), use()]);
      const answer = await approve("deploy");
      const after = answer.ok ? await use() : "none";
      console.log(before.join(" "), after);
      return answer;
    }
  `;

  // codemode:browser on createCodemodeModule(), end to end.
  const browsing = `
    import * as browser from "codemode:browser";
    import { approve } from "codemode:test-host";
    export default async function () {
      await Promise.all([browser.cdp({ method: "A" }), browser.spec()]);
      const answer = await approve("deploy");
      await browser.cdp({ method: "B" });
      return answer;
    }
  `;

  it("codemode:browser opens one session per scope, closes it on pause, and logs notices at the end", async () => {
    await start("browse", browsing, { metadata: { browserScope: "b1" } });
    const call = await waitingCall("browse");
    await vi.waitFor(async () =>
      expect(await sessionEvents("browser:b1")).toEqual([
        "open",
        "lock",
        'cdp {"method":"A"}',
        "spec null",
        "close",
      ]),
    );
    await respond("browse", call.callId, { ok: true });
    expect(await result("browse")).toMatchObject({
      status: "completed",
      stderr: "notice from b1\n",
    });
    // The resumed scope replays A and spec without a session, then
    // opens one for B.
    expect(await sessionEvents("browser:b1")).toEqual([
      "open",
      "lock",
      'cdp {"method":"A"}',
      "spec null",
      "close",
      "open",
      "lock",
      'cdp {"method":"B"}',
      "close",
    ]);
  });

  it("codemode:browser fails a run at once while a run waiting for a person holds its browser scope", async () => {
    await start("browse-held", browsing, { metadata: { browserScope: "b2" } });
    const call = await waitingCall("browse-held");
    await start(
      "browse-second",
      `import * as browser from "codemode:browser";
       export default () => browser.cdp({ method: "C" });`,
      { metadata: { browserScope: "b2" } },
    );
    const second = await result("browse-second");
    expect(second.status).toBe("failed");
    // This harness keeps 64 bytes of stdio.
    expect(second.stderr).toContain('codemode:browser: browser scope "b2" is held by a run');
    await respond("browse-held", call.callId, { ok: true });
    expect(await result("browse-held")).toMatchObject({ status: "completed" });
  });

  it("codemode:browser doesn't count a waiting run that never browsed", async () => {
    await start(
      "approve-only",
      `import { approve } from "codemode:test-host";
       export default () => approve("deploy");`,
      { metadata: { browserScope: "b3" } },
    );
    const call = await waitingCall("approve-only");
    await start(
      "browse-free",
      `import * as browser from "codemode:browser";
       export default () => browser.cdp({ method: "D" });`,
      { metadata: { browserScope: "b3" } },
    );
    expect(await result("browse-free")).toMatchObject({ status: "completed" });
    await respond("approve-only", call.callId, { ok: true });
    expect(await result("approve-only")).toMatchObject({ status: "completed" });
  });

  it("starts a scoped context once per scope, and resumes only after it closes", async () => {
    await start("session", session, { metadata: { holdClose: "1", closeLog: "closed" } });
    const call = await waitingCall("session");
    await vi.waitFor(async () =>
      expect(await sessionEvents("session")).toEqual(["start 1", "approve", "close paused 1"]),
    );
    // Answered while the close holds the run.
    await respond("session", call.callId, { ok: true });
    const released = await SELF.fetch("https://example.test/session-release?id=session");
    expect(await released.json()).toBe(true);

    // The calls the second scope replays don't start an instance; the
    // live one after the answer does.
    expect(await result("session")).toMatchObject({
      status: "completed",
      stdout: "1 1 2\n",
      stderr: "closed\n",
    });
    expect(await sessionEvents("session")).toEqual([
      "start 1",
      "approve",
      "close paused 1",
      "closed 1",
      "approve",
      "start 2",
      "close completed 2",
      "closed 2",
    ]);
  });

  it("starts no instance for a scope whose calls to the module are all replayed", async () => {
    await start("session-replayed", session);
    const call = await waitingCall("session-replayed");
    await respond("session-replayed", call.callId, { ok: false });
    expect(await result("session-replayed")).toMatchObject({
      status: "completed",
      stdout: "1 1 none\n",
    });
    expect(await sessionEvents("session-replayed")).toEqual([
      "start 1",
      "approve",
      "close paused 1",
      "closed 1",
      "approve",
    ]);
  });

  it("closes nothing when a run is killed while it waits", async () => {
    await start("session-kill", session);
    await waitingCall("session-kill");
    await vi.waitFor(async () => expect(await sessionEvents("session-kill")).toContain("closed 1"));
    await SELF.fetch("https://example.test/runtime-kill?id=session-kill");
    expect(await result("session-kill")).toMatchObject({ status: "cancelled" });
    expect(await sessionEvents("session-kill")).toEqual([
      "start 1",
      "approve",
      "close paused 1",
      "closed 1",
    ]);
  });

  // Objects made before a wait, used after it.
  const objects = `
    import { approve } from "codemode:test-host";
    import { createJob } from "codemode:test-jobs";
    export default async function () {
      const job = await createJob("build");
      const run = await job.start("main");
      await approve("deploy");
      const done = await run.wait();
      console.log(done.status);
      return done;
    }
  `;

  it("keeps objects working across a wait, without running anything twice", async () => {
    await start("objects-wait", objects);
    const call = await waitingCall("objects-wait");
    await respond("objects-wait", call.callId, { ok: true });
    expect(await result("objects-wait")).toMatchObject({
      status: "completed",
      stdout: "done\n",
      value: { id: "build/main", status: "done" },
    });
    expect(await calls()).toMatchObject({
      "create build": 1,
      "start build": 1,
      "wait build/main": 1,
    });
    // The run was live in the first scope and closed when it paused. The
    // second scope rebuilt it from its state for wait, and closed it at the end.
    const disposals = (await sessionEvents("objects-wait")).filter((event) =>
      event.startsWith("dispose"),
    );
    expect(disposals).toEqual(["dispose build/main paused", "dispose build/main completed"]);
  });

  it("doesn't dispose an object again when the released isolate lets go of it", async () => {
    await start(
      "objects-using",
      `
        import { approve } from "codemode:test-host";
        import { createJob } from "codemode:test-jobs";
        export default async function () {
          const job = await createJob("build");
          await using run = await job.start("main");
          await approve("deploy");
          return await run.wait();
        }
      `,
      watched("objects-using"),
    );
    const call = await waitingCall("objects-using");
    // The released isolate's wait fails, so its `await using` lets go of the object.
    await vi.waitFor(async () => expect(await evaluations("objects-using")).toEqual([true]), {
      timeout: 2000,
    });
    await respond("objects-using", call.callId, { ok: true });
    expect(await result("objects-using", "codemode-watched")).toMatchObject({
      status: "completed",
      value: { id: "build/main", status: "done" },
    });
    // Closed once when the run paused, and once by the resumed run's `await using`.
    const disposals = (await sessionEvents("objects-using")).filter((event) =>
      event.startsWith("dispose"),
    );
    expect(disposals).toEqual(["dispose build/main paused", "dispose build/main disposed"]);
  });

  it("replays a stream read before a wait, and streams the rest live after it", async () => {
    await start(
      "members-wait",
      `
        import { approve } from "codemode:test-host";
        import { spawn, upload, received } from "codemode:test-streams";
        export default async function () {
          const proc = await spawn("durable");
          const decoder = new TextDecoder();
          let out = "";
          for await (const chunk of proc.stdout) out += decoder.decode(chunk);
          await approve("deploy");
          const writer = proc.stdin.getWriter();
          await writer.write(new TextEncoder().encode("y".repeat(1500)));
          await writer.write("tail");
          await writer.close();
          return {
            pid: proc.pid,
            name: proc.name,
            out: [out.length, out.slice(0, 7), out.slice(-4)],
            exit: await proc.exitCode,
            uploaded: await upload(new Blob(["up", "load"]).stream()),
            received: await received(),
          };
        }
      `,
    );
    const call = await waitingCall("members-wait");
    await respond("members-wait", call.callId, { ok: true });
    expect(await result("members-wait")).toMatchObject({
      status: "completed",
      value: {
        pid: 7,
        name: "durable",
        out: [2011, "line 1\n", "end\n"],
        exit: 42,
        uploaded: "upload",
        received: 1504,
      },
    });
    // The second scope replayed the spawn and every stdout chunk from the journal; what came
    // after the wait ran once, live.
    expect(await calls()).toMatchObject({
      "spawn durable": 1,
      "open stdout durable": 1,
      "open stdin durable": 1,
      "close stdin durable": 1,
      "settle durable": 1,
      upload: 1,
    });
    const disposals = (await sessionEvents("members-wait")).filter((event) =>
      event.startsWith("dispose"),
    );
    expect(disposals).toEqual(["dispose durable paused", "dispose durable completed"]);
  });

  it("rebuilds objects from their state after a restart", async () => {
    await start("objects-restart", objects);
    await waitingCall("objects-restart");
    await SELF.fetch("https://example.test/durable-restart", { method: "POST" });
    const call = await waitingCall("objects-restart");
    await respond("objects-restart", call.callId, { ok: true });
    expect(await result("objects-restart")).toMatchObject({
      status: "completed",
      value: { id: "build/main", status: "done" },
    });
    expect(await calls()).toMatchObject({
      "create build": 1,
      "start build": 1,
      "wait build/main": 1,
    });
  });

  it("keeps richer values and errors across a wait", async () => {
    await start(
      "objects-richer",
      `
        import { approve } from "codemode:test-host";
        import { richer, failRich } from "codemode:test-jobs";
        export default async function () {
          const value = await richer(new Date(10));
          let error;
          try {
            await failRich();
          } catch (caught) {
            error = caught;
          }
          await approve("deploy");
          return {
            isDate: value.isDate,
            next: value.next instanceof Date ? value.next.getTime() : String(value.next),
            big: typeof value.big === "bigint" ? value.big.toString() : typeof value.big,
            bytes: value.bytes instanceof Uint8Array ? [...value.bytes] : typeof value.bytes,
            buffer: value.buffer instanceof ArrayBuffer ? value.buffer.byteLength : typeof value.buffer,
            error: {
              isRange: error instanceof RangeError,
              message: error.message,
              code: error.code,
              limit: error.details?.limit,
              at: error.at instanceof Date ? error.at.getTime() : typeof error.at,
            },
          };
        }
      `,
    );
    const call = await waitingCall("objects-richer");
    await respond("objects-richer", call.callId, { ok: true });
    // The second scope replays richer and failRich from the journal.
    expect(await result("objects-richer")).toMatchObject({
      status: "completed",
      value: {
        isDate: true,
        next: 11,
        big: (2n ** 70n).toString(),
        bytes: [1, 2],
        buffer: 4,
        error: { isRange: true, message: "too far", code: "EFAR", limit: 3, at: 7 },
      },
    });
    expect(await calls()).toMatchObject({ richer: 1, failRich: 1 });
  });

  it("refuses a Map, Set or RegExp in a replayable run, whichever way it goes", async () => {
    await start(
      "objects-collections",
      `
        import { collection, createJob } from "codemode:test-jobs";
        const refusal = (call) => call.then(() => "carried", (error) => error.message);
        export default async function () {
          const results = {};
          for (const name of ["map", "set", "regexp", "mapOfUrl", "errorWithMapOfUrl"]) {
            results[name] = await refusal(collection(name));
          }
          for (const [name, value] of [["mapArg", new Map()], ["setArg", [new Set()]], ["regexpArg", { match: /a/ }]]) {
            results[name] = await refusal(createJob(value));
          }
          return results;
        }
      `,
    );
    const refusedResult = expect.stringMatching(/must be serializable/);
    const refusedArgument = expect.stringMatching(/can't be passed to a host module/);
    expect(await result("objects-collections")).toMatchObject({
      status: "completed",
      value: {
        map: refusedResult,
        set: refusedResult,
        regexp: refusedResult,
        mapOfUrl: refusedResult,
        errorWithMapOfUrl: refusedResult,
        mapArg: refusedArgument,
        setArg: refusedArgument,
        regexpArg: refusedArgument,
      },
    });
  });

  it("rebuilds declared error classes from any module, live and on replay", async () => {
    await start(
      "objects-error-classes",
      `
        import { approve, failTool as hostFail, failNamed as hostNamed } from "codemode:test-host";
        import { failTool, failNamed, ToolError } from "codemode:test-agent";
        import { failTool as toolsFail, ToolError as ToolsError } from "codemode:test-tools";
        const caught = async (call) => { try { await call(); } catch (error) { return error; } };
        const describe = (error) => ({
          tool: error instanceof ToolError,
          tools: error instanceof ToolsError,
          error: error instanceof Error,
          name: error.name,
          message: error.message,
          code: error.code,
          actionId: error.actionId,
          keys: Object.keys(error),
          constructor: error.constructor === ToolError,
        });
        export default async function () {
          const before = await caught(failTool);
          await approve("deploy");
          const made = new ToolError("made here", { code: "local", other: 1 });
          return {
            same: ToolError === ToolsError,
            agent: describe(before),
            tools: describe(await caught(toolsFail)),
            host: describe(await caught(hostFail)),
            named: describe(await caught(failNamed)),
            hostNamed: describe(await caught(hostNamed)),
            made: describe(made),
            string: String(made),
          };
        }
      `,
    );
    const call = await waitingCall("objects-error-classes");
    await respond("objects-error-classes", call.callId, { ok: true });
    const declared = { tool: true, tools: true, error: true, name: "ToolError", constructor: true };
    // The second scope replays the first failTool from the journal.
    expect(await result("objects-error-classes")).toMatchObject({
      status: "completed",
      value: {
        same: true,
        agent: {
          ...declared,
          message: "owner is required",
          code: "failed",
          actionId: "a1",
          keys: ["code", "actionId"],
        },
        tools: { ...declared, message: "denied", code: "denied", keys: ["code"] },
        host: { ...declared, message: "from a host module", code: "host", keys: ["code"] },
        // An undeclared error is as it was: a codemode module's keeps its own name, a plain
        // host module's keeps its message and code.
        named: {
          tool: false,
          error: true,
          name: "ToolError",
          code: "failed",
          keys: ["name", "code"],
          constructor: false,
        },
        hostNamed: {
          tool: false,
          error: true,
          name: "Error",
          code: "failed",
          keys: ["code"],
          constructor: false,
        },
        made: { ...declared, message: "made here", code: "local", keys: ["code"] },
        string: "ToolError: made here",
      },
    });
    expect(await calls()).toMatchObject({ "agent failTool": 1 });
  });

  // The interface codemode modules are meant to build, under scheme "agent": a root module with
  // functions, an object whose \`list\` is callable, and an error class, beside a tools module
  // whose server answers any tool. The run waits mid-iteration, so its second scope replays
  // every call before the wait from the journal, then carries on live.
  it("serves the agent interface from host modules alone, across a replay", async () => {
    await start(
      "agent-interface",
      `
        import { help, search, resources, ToolError } from "agent";
        import { github } from "agent:tools";
        import { approve } from "agent:host";
        export default async function () {
          const issue = await github.get_issue({ owner: "cloudflare", issue_number: 1 });
          const dotted = await github["files.read"]({ path: "README.md" });
          const raw = await github.list_issues.raw({ owner: "cloudflare" });
          const all = await github.list_issues.all({ owner: "cloudflare" });
          const docs = await github.$.describe("list_issues");
          const pages = [];
          for await (const page of github.list_issues.pages({ owner: "cloudflare" })) {
            pages.push(page.items);
            if (pages.length === 1) await approve("keep paging");
            if (pages.length === 2) break;
          }
          let failure;
          try {
            await github.create_issue({});
          } catch (error) {
            failure = { tool: error instanceof ToolError, error: error instanceof Error, name: error.name, message: error.message, code: error.code, server: error.server };
          }
          return {
            help: await help(),
            found: await search("issues"),
            page: await resources.list(),
            every: await resources.list.all(),
            types: [typeof github.list_issues, typeof resources.list, typeof github.$.describe],
            issue, dotted, raw, all, docs, pages, failure,
          };
        }
      `,
      { backend: "agent" },
    );
    const call = await waitingCall("agent-interface");
    expect(await respond("agent-interface", call.callId, { ok: true }, "agent")).toEqual({
      ok: true,
    });
    const response = await SELF.fetch(
      "https://example.test/runtime-get?id=agent-interface&backend=agent",
    );
    expect(await response.json()).toMatchObject({
      status: "completed",
      value: {
        help: "Call tools as server.tool(args).",
        found: [{ server: "github", tool: "list_issues", words: "issues" }],
        page: { items: ["r1"], next: "c1" },
        every: ["r1", "r2"],
        types: ["function", "function", "function"],
        issue: { tool: "get_issue", args: { owner: "cloudflare", issue_number: 1 } },
        dotted: { tool: "files.read", args: { path: "README.md" } },
        raw: { content: [{ type: "text", text: "list_issues" }] },
        all: { items: [1, 2, 3, 4, 5, 6] },
        docs: "github.list_issues",
        pages: [
          [1, 2],
          [3, 4],
        ],
        failure: {
          tool: true,
          error: true,
          name: "ToolError",
          message: "github.create_issue: owner is required",
          code: "failed",
          server: "github",
        },
      },
    });
    // Each call ran once: the second scope answered those before the wait from the journal.
    // Only the call that waited ran again, to take its answer.
    // The break closed the iterator at the page after the last one read.
    expect(await calls()).toEqual({
      "agent ask:keep paging": 2,
      "agent answered:keep paging": 1,
      "agent call github.get_issue": 1,
      "agent call github.files.read": 1,
      "agent raw github.list_issues": 1,
      "agent all github.list_issues": 1,
      "agent describe github": 1,
      "agent page github.list_issues 0": 1,
      "agent page github.list_issues 1": 1,
      "agent close github.list_issues 2": 1,
      "agent call github.create_issue": 1,
      "agent help": 1,
      "agent search": 1,
      "agent resources.list": 1,
      "agent resources.list.all": 1,
    });
  });

  it("refuses a callback to a codemode module in a replayable run", async () => {
    await start(
      "objects-callback-replay",
      `
        import { watch } from "codemode:test-jobs";
        export default async () => watch(() => "ack");
      `,
    );
    const settled = await result("objects-callback-replay");
    expect(settled).toMatchObject({ status: "failed" });
    // This backend cuts stderr at 64 bytes.
    expect(settled.stderr).toContain("Callbacks, streams and stubs can't");
  });

  it("keeps waiting across a restart", async () => {
    await start("wait-restart", approval, { metadata: { conversation: "c2" } });
    expect((await waitingCall("wait-restart")).metadata).toEqual({ conversation: "c2" });
    await SELF.fetch("https://example.test/durable-restart", { method: "POST" });
    const call = await waitingCall("wait-restart");
    expect(call.payload).toEqual({ kind: "approval", action: "deploy" });
    expect(call.metadata).toEqual({ conversation: "c2" });
    await respond("wait-restart", call.callId, { ok: false });
    expect(await result("wait-restart")).toMatchObject({
      status: "completed",
      stdout: "before 1\nafter false\n",
    });
    expect(await calls()).toEqual({ a: 1, "ask:deploy": 2, "answered:deploy": 1 });
  });

  it("asks calls made together one after another", async () => {
    await start(
      "wait-both",
      `
        import { approve } from "codemode:test-host";
        export default async () => (await Promise.all([approve("one"), approve("two")])).map((a) => a.v);
      `,
    );
    // The second call reaches the host once the run is being released,
    // so it waits until the first is answered and the run resumes.
    const first = await waitingCall("wait-both");
    expect(first.payload).toEqual({ kind: "approval", action: "one" });
    await respond("wait-both", first.callId, { v: "first" });
    const second = await waitingCall("wait-both", first.callId);
    expect(second.payload).toEqual({ kind: "approval", action: "two" });
    await respond("wait-both", second.callId, { v: "second" });
    expect(await result("wait-both")).toMatchObject({
      status: "completed",
      value: ["first", "second"],
    });
    expect(await calls()).toEqual({
      "ask:one": 2,
      "answered:one": 1,
      "ask:two": 2,
      "answered:two": 1,
    });
  });

  it("waits on calls in flight that interrupt after the first", async () => {
    await start(
      "wait-later",
      `
        import { approveLater } from "codemode:test-host";
        export default async () => Promise.all([approveLater("one"), approveLater("two")]);
      `,
    );
    const first = await waitingCall("wait-later");
    const second = await waitingCall("wait-later", first.callId);
    await respond("wait-later", first.callId, 1);
    await respond("wait-later", second.callId, 2);
    expect(await result("wait-later")).toMatchObject({ status: "completed", value: [1, 2] });
  });

  it("lets other calls in flight finish before it releases the run", async () => {
    await start(
      "wait-inflight",
      `
        import { approve, slowTick } from "codemode:test-host";
        // slowTick reaches the host first, so it's in flight when approve interrupts.
        export default async () => Promise.all([slowTick(300, "slow"), approve("x")]);
      `,
    );
    const call = await waitingCall("wait-inflight");
    await respond("wait-inflight", call.callId, { ok: true });
    expect(await result("wait-inflight")).toMatchObject({
      status: "completed",
      value: [1, { ok: true }],
    });
    // Journaled when it finished, so the resumed run didn't start it again.
    expect(await calls()).toMatchObject({ "start:slow": 1, slow: 1 });
  });

  it("resumes when the answer arrives before the run is released", async () => {
    await start(
      "wait-early",
      `
        import { approve, slowTick } from "codemode:test-host";
        export default async () => Promise.all([slowTick(1000, "early"), approve("x")]);
      `,
    );
    const call = await waitingCall("wait-early");
    await respond("wait-early", call.callId, { ok: true });
    // slowTick is still running, so the run hadn't been released yet.
    expect(await calls()).not.toHaveProperty("early");
    expect(await result("wait-early")).toMatchObject({
      status: "completed",
      value: [1, { ok: true }],
    });
  });

  it("doesn't count waiting toward the run's timeout", async () => {
    await start("wait-timeout", approval, { timeoutMs: 1500 });
    const call = await waitingCall("wait-timeout");
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await respond("wait-timeout", call.callId, { ok: true });
    expect(await result("wait-timeout")).toMatchObject({ status: "completed" });
  });

  it("tells onWait about a wait once, even across a restart and resume", async () => {
    await start("wait-notify", approval);
    const call = await waitingCall("wait-notify");
    await SELF.fetch("https://example.test/durable-restart", { method: "POST" });
    await waitingCall("wait-notify");
    await respond("wait-notify", call.callId, { ok: true });
    expect(await result("wait-notify")).toMatchObject({ status: "completed" });
    const waits = await (await SELF.fetch("https://example.test/interrupt-waits")).json();
    // It had only started to pause when onWait heard about it.
    expect(waits).toEqual([{ ...call, paused: false }]);
  });

  it("refuses an answer meant for a killed run once a new run has its id", async () => {
    await start("wait-reuse", approval);
    const stale = await waitingCall("wait-reuse");
    await SELF.fetch("https://example.test/runtime-kill?id=wait-reuse", { method: "POST" });
    await SELF.fetch("https://example.test/runtime-dispose?id=wait-reuse", { method: "POST" });
    await start("wait-reuse", approval);
    const current = await waitingCall("wait-reuse");
    await expect(
      respond("wait-reuse", stale.callId, { ok: true }, "codemode"),
    ).resolves.toMatchObject({ ok: false, code: "ENOTWAITING" });
    expect(await pending("wait-reuse")).toMatchObject([{ callId: current.callId }]);
    await expect(respond("wait-reuse", current.callId, { ok: false })).resolves.toEqual({
      ok: true,
    });
    expect(await result("wait-reuse")).toMatchObject({
      status: "completed",
      value: { ok: false },
    });
  });

  it("can be killed while it waits", async () => {
    await start("wait-kill", approval);
    const call = await waitingCall("wait-kill");
    await SELF.fetch("https://example.test/runtime-kill?id=wait-kill", { method: "POST" });
    expect(await result("wait-kill")).toMatchObject({ status: "cancelled" });
    expect(await pending("wait-kill")).toEqual([]);
    await expect(respond("wait-kill", call.callId, { ok: true })).resolves.toMatchObject({
      code: "ENOTWAITING",
    });
  });

  type Pause = {
    exec: { id: string; backend: string; metadata: Record<string, string>; waiting: Pending[] };
    events: string[];
    calls: Record<string, number>;
    evaluations: boolean[];
  };

  // What onPaused heard about a run, with what the run had done by then.
  async function pauses(id: string): Promise<Pause[]> {
    const response = await SELF.fetch(
      `https://example.test/interrupt-pauses?id=${encodeURIComponent(id)}`,
    );
    return (await response.json()) as Pause[];
  }

  it("tells onPaused once the call into the run's Dynamic Worker has ended", async () => {
    await start("pause-evaluate", approval, watched("pause-evaluate"));
    const call = await waitingCall("pause-evaluate");
    await vi.waitFor(async () => expect(await pauses("pause-evaluate")).toHaveLength(1), {
      timeout: 2000,
    });
    const [pause] = await pauses("pause-evaluate");
    expect(pause?.evaluations).toEqual([true]);
    await respond("pause-evaluate", call.callId, { ok: true });
    expect(await result("pause-evaluate", "codemode-watched")).toMatchObject({
      status: "completed",
    });
  });

  it("tells onPaused once a waiting run's other calls have finished and its scope has closed", async () => {
    await start(
      "pause-hook",
      `
        import { approve, slowTick } from "codemode:test-host";
        import { use } from "codemode:test-session";
        export default async () => {
          await use();
          return Promise.all([slowTick(300, "slow"), approve("x")]);
        };
      `,
      { metadata: { conversation: "c4" } },
    );
    const call = await waitingCall("pause-hook");
    await vi.waitFor(async () => expect(await pauses("pause-hook")).toHaveLength(1), {
      timeout: 2000,
    });
    const [pause] = await pauses("pause-hook");
    expect(pause?.exec).toEqual({
      id: "pause-hook",
      backend: "codemode",
      metadata: { conversation: "c4" },
      waiting: [{ ...call, paused: true }],
    });
    // By then the call in flight had finished, and the scope had closed.
    expect(pause?.calls).toMatchObject({ slow: 1 });
    expect(pause?.events).toEqual(["start 1", "approve", "close paused 1", "closed 1"]);
    await respond("pause-hook", call.callId, { ok: true });
    expect(await result("pause-hook")).toMatchObject({ status: "completed" });
    expect(await pauses("pause-hook")).toHaveLength(1);
  });

  it("tells onPaused only once a stream the run left open has finished cancelling", async () => {
    await start(
      "pause-stream",
      `
        import { approve } from "codemode:test-host";
        import { slowStream } from "codemode:test-streams";
        export default async () => {
          const proc = await slowStream("out");
          await proc.stdout.getReader().read();
          return approve("x");
        };
      `,
    );
    const call = await waitingCall("pause-stream");
    await vi.waitFor(async () => expect(await pauses("pause-stream")).toHaveLength(1), {
      timeout: 2000,
    });
    const [pause] = await pauses("pause-stream");
    expect(pause?.events).toEqual(["approve", "start cancel out", "end cancel out"]);
    expect(await pending("pause-stream")).toMatchObject([{ paused: true }]);
    await respond("pause-stream", call.callId, { ok: true });
    expect(await result("pause-stream")).toMatchObject({ status: "completed" });
  });

  it("closes a paused run's scope while a stream it left open is still cancelling", async () => {
    await start(
      "pause-tapped",
      `
        import { approve } from "codemode:test-host";
        import { tappedStream } from "codemode:test-streams";
        export default async () => {
          const proc = await tappedStream("out");
          await proc.stdout.getReader().read();
          return approve("x");
        };
      `,
    );
    const call = await waitingCall("pause-tapped");
    await vi.waitFor(async () => expect(await pauses("pause-tapped")).toHaveLength(1), {
      timeout: 2000,
    });
    const [pause] = await pauses("pause-tapped");
    expect(pause?.events).toEqual([
      "approve",
      "start cancel out",
      "close tap paused",
      "end cancel out",
    ]);
    await respond("pause-tapped", call.callId, { ok: true });
    expect(await result("pause-tapped")).toMatchObject({ status: "completed" });
  });

  it("tells onPaused only once an object the run let go of early has been disposed", async () => {
    await start(
      "pause-disposed",
      `
        import { approve } from "codemode:test-host";
        import { slowDispose } from "codemode:test-streams";
        export default async () => {
          {
            using thing = await slowDispose("thing");
          }
          return approve("x");
        };
      `,
    );
    const call = await waitingCall("pause-disposed");
    await vi.waitFor(async () => expect(await pauses("pause-disposed")).toHaveLength(1), {
      timeout: 2000,
    });
    const [pause] = await pauses("pause-disposed");
    expect(pause?.events).toEqual([
      "start dispose thing disposed",
      "approve",
      "end dispose thing disposed",
    ]);
    await respond("pause-disposed", call.callId, { ok: true });
    expect(await result("pause-disposed")).toMatchObject({ status: "completed" });
  });

  it("says in pending() whether a waiting run has paused", async () => {
    await start("pause-state", session, { metadata: { holdClose: "1" } });
    const call = await waitingCall("pause-state");
    // Its scope's close is held, so it hasn't paused yet.
    await vi.waitFor(async () =>
      expect(await sessionEvents("pause-state")).toContain("close paused 1"),
    );
    expect(call.paused).toBe(false);
    expect(await pending("pause-state")).toMatchObject([{ callId: call.callId, paused: false }]);
    expect(await pauses("pause-state")).toEqual([]);
    await SELF.fetch("https://example.test/session-release?id=pause-state");
    await vi.waitFor(async () =>
      expect(await pending("pause-state")).toMatchObject([{ paused: true }]),
    );
    expect(await pauses("pause-state")).toHaveLength(1);
    await respond("pause-state", call.callId, { ok: true });
    expect(await result("pause-state")).toMatchObject({ status: "completed" });
  });

  it("says a run waiting across a restart is paused, without telling onPaused again", async () => {
    await start("pause-restart", approval);
    await vi.waitFor(async () =>
      expect(await pending("pause-restart")).toMatchObject([{ paused: true }]),
    );
    await SELF.fetch("https://example.test/durable-restart", { method: "POST" });
    const call = await waitingCall("pause-restart");
    expect(call.paused).toBe(true);
    expect(await pauses("pause-restart")).toHaveLength(1);
    await respond("pause-restart", call.callId, { ok: true });
    expect(await result("pause-restart")).toMatchObject({ status: "completed" });
  });

  it("tells onPaused nothing when the answer arrives before the run has paused", async () => {
    await start(
      "pause-early",
      `
        import { approve, slowTick } from "codemode:test-host";
        export default async () => Promise.all([slowTick(1000, "early"), approve("x")]);
      `,
    );
    const call = await waitingCall("pause-early");
    expect(call.paused).toBe(false);
    await respond("pause-early", call.callId, { ok: true });
    expect(await result("pause-early")).toMatchObject({ status: "completed" });
    expect(await pauses("pause-early")).toEqual([]);
  });

  it("tells onPaused each time a run pauses", async () => {
    await start(
      "pause-twice",
      `
        import { approve } from "codemode:test-host";
        export default async () => (await Promise.all([approve("one"), approve("two")])).map((a) => a.v);
      `,
    );
    const first = await waitingCall("pause-twice");
    await vi.waitFor(async () => expect(await pauses("pause-twice")).toHaveLength(1));
    await respond("pause-twice", first.callId, { v: "first" });
    const second = await waitingCall("pause-twice", first.callId);
    await vi.waitFor(async () => expect(await pauses("pause-twice")).toHaveLength(2));
    expect((await pauses("pause-twice")).map((pause) => pause.exec.waiting)).toEqual([
      [{ ...first, paused: true }],
      [{ ...second, paused: true }],
    ]);
    await respond("pause-twice", second.callId, { v: "second" });
    expect(await result("pause-twice")).toMatchObject({ status: "completed" });
  });

  // What onResumed heard about a run, with the session events it had made by then.
  async function resumes(id: string) {
    const response = await SELF.fetch(
      `https://example.test/interrupt-resumes?id=${encodeURIComponent(id)}`,
    );
    return (await response.json()) as Array<{
      exec: { id: string; backend: string; metadata: Record<string, string> };
      events: string[];
    }>;
  }

  it("tells onResumed when its answer starts a released run again", async () => {
    await start("resume-hook", session, { metadata: { conversation: "c5" } });
    const call = await waitingCall("resume-hook");
    // Released: its scope has closed.
    await vi.waitFor(async () => expect(await sessionEvents("resume-hook")).toContain("closed 1"));
    expect(await resumes("resume-hook")).toEqual([]);
    await respond("resume-hook", call.callId, { ok: true });
    expect(await result("resume-hook")).toMatchObject({ status: "completed" });
    // Heard before the resumed run made its first call.
    expect(await resumes("resume-hook")).toEqual([
      {
        exec: { id: "resume-hook", backend: "codemode", metadata: { conversation: "c5" } },
        events: ["start 1", "approve", "close paused 1", "closed 1"],
      },
    ]);
  });

  it("tells onResumed once, when the last of a run's waiting calls is answered", async () => {
    await start(
      "resume-last",
      `
        import { approveLater } from "codemode:test-host";
        export default async () => Promise.all([approveLater("one"), approveLater("two")]);
      `,
    );
    const first = await waitingCall("resume-last");
    const second = await waitingCall("resume-last", first.callId);
    await respond("resume-last", first.callId, 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await resumes("resume-last")).toEqual([]);
    await respond("resume-last", second.callId, 2);
    expect(await result("resume-last")).toMatchObject({ status: "completed", value: [1, 2] });
    expect(await resumes("resume-last")).toHaveLength(1);
  });

  it("tells onResumed when the answer arrived while the run was being released", async () => {
    await start(
      "resume-early",
      `
        import { approve, slowTick } from "codemode:test-host";
        export default async () => Promise.all([slowTick(500, "early"), approve("x")]);
      `,
    );
    const call = await waitingCall("resume-early");
    await respond("resume-early", call.callId, { ok: true });
    expect(await result("resume-early")).toMatchObject({ status: "completed" });
    expect(await resumes("resume-early")).toHaveLength(1);
  });

  it("tells onResumed when a run waiting across a restart is answered", async () => {
    await start("resume-restart", approval);
    await waitingCall("resume-restart");
    await SELF.fetch("https://example.test/durable-restart", { method: "POST" });
    const call = await waitingCall("resume-restart");
    expect(await resumes("resume-restart")).toEqual([]);
    await respond("resume-restart", call.callId, { ok: true });
    expect(await result("resume-restart")).toMatchObject({ status: "completed" });
    expect(await resumes("resume-restart")).toHaveLength(1);
  });

  it("tells onResumed nothing when the answered run can't start again", async () => {
    await start("resume-refused", approval);
    const call = await waitingCall("resume-refused");
    await SELF.fetch("https://example.test/refuse-loads?refuse=load");
    try {
      await respond("resume-refused", call.callId, { ok: true });
      const settled = await result("resume-refused");
      expect(settled.status).toBe("failed");
      expect(settled.stderr).toContain("The loader refused the run.");
    } finally {
      await SELF.fetch("https://example.test/refuse-loads?refuse=");
    }
    expect(await resumes("resume-refused")).toEqual([]);
  });

  it("tells onResumed nothing when the answered run's isolate fails before it runs", async () => {
    await start("resume-refused-evaluate", approval);
    const call = await waitingCall("resume-refused-evaluate");
    await SELF.fetch("https://example.test/refuse-loads?refuse=evaluate");
    try {
      await respond("resume-refused-evaluate", call.callId, { ok: true });
      const settled = await result("resume-refused-evaluate");
      expect(settled.status).toBe("failed");
      expect(settled.stderr).toContain("The isolate refused the run.");
    } finally {
      await SELF.fetch("https://example.test/refuse-loads?refuse=");
    }
    expect(await resumes("resume-refused-evaluate")).toEqual([]);
  });

  it("tells onResumed when a restart cut short the release its answer arrived during", async () => {
    await start("resume-restart-releasing", session, { metadata: { holdClose: "1" } });
    const call = await waitingCall("resume-restart-releasing");
    // Its scope's close is held, so it's still being released when the answer comes.
    await vi.waitFor(async () =>
      expect(await sessionEvents("resume-restart-releasing")).toContain("close paused 1"),
    );
    await respond("resume-restart-releasing", call.callId, { ok: true });
    await SELF.fetch("https://example.test/durable-restart", { method: "POST" });
    expect(await result("resume-restart-releasing")).toMatchObject({ status: "completed" });
    expect(await resumes("resume-restart-releasing")).toHaveLength(1);
  });

  it("tells onResumed nothing about a run killed while it waits", async () => {
    await start("resume-kill", approval);
    await waitingCall("resume-kill");
    await SELF.fetch("https://example.test/runtime-kill?id=resume-kill", { method: "POST" });
    expect(await result("resume-kill")).toMatchObject({ status: "cancelled" });
    expect(await resumes("resume-kill")).toEqual([]);
  });

  it("ends the call into its Dynamic Worker once it's released, and resumes with the answer", async () => {
    await start("watch-release", approval, watched("watch-release"));
    const call = await waitingCall("watch-release");
    // Nothing is left open in the object while the run waits.
    await vi.waitFor(async () => expect(await evaluations("watch-release")).toEqual([true]), {
      timeout: 2000,
    });
    await respond("watch-release", call.callId, { ok: true });
    expect(await result("watch-release", "codemode-watched")).toMatchObject({
      status: "completed",
      stdout: "before 1\nafter true\n",
      value: { ok: true },
    });
    expect(await calls()).toEqual({ a: 1, "ask:deploy": 2, "answered:deploy": 1 });
    expect(await evaluations("watch-release")).toEqual([true, true]);
  });

  it("ends the call into its Dynamic Worker when a call reached the host while it was released", async () => {
    await start(
      "watch-held",
      `
        import { approve } from "codemode:test-host";
        export default async () => (await Promise.all([approve("one"), approve("two")])).map((a) => a.v);
      `,
      watched("watch-held"),
    );
    const first = await waitingCall("watch-held");
    await vi.waitFor(async () => expect(await evaluations("watch-held")).toEqual([true]), {
      timeout: 2000,
    });
    await respond("watch-held", first.callId, { v: "first" });
    const second = await waitingCall("watch-held", first.callId);
    await vi.waitFor(async () => expect(await evaluations("watch-held")).toEqual([true, true]), {
      timeout: 2000,
    });
    await respond("watch-held", second.callId, { v: "second" });
    expect(await result("watch-held", "codemode-watched")).toMatchObject({
      status: "completed",
      value: ["first", "second"],
    });
    expect(await calls()).toEqual({
      "ask:one": 2,
      "answered:one": 1,
      "ask:two": 2,
      "answered:two": 1,
    });
  });

  it("ends the call into its Dynamic Worker when it's killed while it waits", async () => {
    await start(
      "watch-kill",
      `
        import { approve, slowTick } from "codemode:test-host";
        // Killed while slowTick is in flight, so the run hasn't been released yet.
        export default async () =>
          Promise.all([slowTick(1000, "slow").catch(() => "stopped"), approve("x")]);
      `,
      watched("watch-kill"),
    );
    await waitingCall("watch-kill");
    await SELF.fetch("https://example.test/runtime-kill?id=watch-kill&backend=codemode-watched", {
      method: "POST",
    });
    expect(await result("watch-kill", "codemode-watched")).toMatchObject({ status: "cancelled" });
    await vi.waitFor(async () => expect(await evaluations("watch-kill")).toEqual([true]), {
      timeout: 2000,
    });
  });

  it("throws in a run that can't be released", async () => {
    await start("wait-fail", approval, { onInterrupt: "fail" });
    const settled = await result("wait-fail");
    expect(settled.status).toBe("failed");
    // The test backend keeps 64 bytes of standard error.
    expect(settled.stderr).toContain("ctx.interrupt() needs a replayable run");
  });

  type Exit = {
    id: string;
    backend: string;
    status: string;
    exitCode: number;
    result?: unknown;
    metadata: Record<string, string>;
    stdout: string;
    stderr: string;
    exitedAt: number;
  };

  async function exits(id: string): Promise<Exit[]> {
    const response = await SELF.fetch(`https://example.test/exits?id=${encodeURIComponent(id)}`);
    return (await response.json()) as Exit[];
  }

  // What onDetachedExit was handed for an exec, once it has anything.
  async function exited(id: string): Promise<Exit[]> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const heard = await exits(id);
      if (heard.length > 0) return heard;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`onDetachedExit never heard about ${id}`);
  }

  async function detach(id: string): Promise<{ detached?: boolean; error?: string }> {
    const response = await SELF.fetch(`https://example.test/detach?id=${encodeURIComponent(id)}`, {
      method: "POST",
    });
    return (await response.json()) as { detached?: boolean; error?: string };
  }

  it("hands onDetachedExit how a detached run ended, once, after its answer", async () => {
    await start("exit-answer", approval, { metadata: { conversation: "c1" } });
    const call = await waitingCall("exit-answer");
    expect(await detach("exit-answer")).toEqual({ detached: true });
    expect(await exits("exit-answer")).toEqual([]);
    await respond("exit-answer", call.callId, { ok: true });
    expect(await result("exit-answer")).toMatchObject({ status: "completed" });
    const [heard, ...rest] = await exited("exit-answer");
    expect(rest).toEqual([]);
    expect(heard).toMatchObject({
      id: "exit-answer",
      backend: "codemode",
      status: "completed",
      exitCode: 0,
      result: { ok: true },
      metadata: { conversation: "c1" },
    });
    expect(heard?.stdout).toContain("after true");
    expect(heard?.exitedAt).toBeGreaterThanOrEqual(call.since);
  });

  it("hands onDetachedExit nothing for a run nothing detached", async () => {
    await start("exit-attached", approval);
    const call = await waitingCall("exit-attached");
    await respond("exit-attached", call.callId, { ok: true });
    expect(await result("exit-attached")).toMatchObject({ status: "completed" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await exits("exit-attached")).toEqual([]);
    expect(await detach("exit-attached")).toEqual({ detached: false });
  });

  it("hands onDetachedExit a detached run killed while it waits", async () => {
    await start("exit-kill", approval);
    await waitingCall("exit-kill");
    await detach("exit-kill");
    await SELF.fetch("https://example.test/runtime-kill?id=exit-kill", { method: "POST" });
    expect(await exited("exit-kill")).toMatchObject([
      { id: "exit-kill", status: "cancelled", exitCode: 130 },
    ]);
  });

  it("hands onDetachedExit an exit again from recover() when the hook threw", async () => {
    await SELF.fetch("https://example.test/refuse-exit?id=exit-retry", { method: "POST" });
    await start("exit-retry", approval);
    const call = await waitingCall("exit-retry");
    await detach("exit-retry");
    await respond("exit-retry", call.callId, { ok: true });
    expect(await result("exit-retry")).toMatchObject({ status: "completed" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await exits("exit-retry")).toEqual([]);
    await SELF.fetch("https://example.test/durable-recover", { method: "POST" });
    expect(await exits("exit-retry")).toMatchObject([{ status: "completed" }]);
  });

  it("lets the exec tool detach from a run once it waits, and hears how it ended later", async () => {
    const response = await SELF.fetch("https://example.test/exec-detached", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: approval, metadata: { conversation: "c3" } }),
    });
    const reply = (await response.json()) as {
      executionId: string;
      status: string;
      waiting: Array<{ callId: string; payload: unknown }>;
    };
    expect(reply).toMatchObject({
      backend: "codemode-replay",
      status: "waiting",
      waiting: [{ payload: { kind: "approval", action: "deploy" } }],
    });
    // The tool came back, and the run waits on without it.
    const call = await waitingCall(reply.executionId);
    expect(call).toMatchObject({ backend: "codemode-replay", metadata: { conversation: "c3" } });
    expect(await exits(reply.executionId)).toEqual([]);
    await respond(reply.executionId, call.callId, { ok: true });
    expect(await exited(reply.executionId)).toMatchObject([
      { status: "completed", result: { ok: true }, metadata: { conversation: "c3" } },
    ]);
  });

  it("lets the exec tool detach from a run only once it has paused", async () => {
    const response = await SELF.fetch("https://example.test/exec-detached", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: `
          import { approve, slowTick } from "codemode:test-host";
          export default async () => Promise.all([slowTick(500, "slow-detach"), approve("x")]);
        `,
        metadata: {},
      }),
    });
    const reply = (await response.json()) as { executionId: string; status: string };
    expect(reply).toMatchObject({ status: "waiting" });
    // The call in flight when the run started waiting had finished.
    expect(await calls()).toMatchObject({ "slow-detach": 1 });
    const call = await waitingCall(reply.executionId);
    expect(call.paused).toBe(true);
    await respond(reply.executionId, call.callId, { ok: true });
    expect(await exited(reply.executionId)).toMatchObject([{ status: "completed" }]);
  });

  async function execReattaching(source: string, id: string, sameCall = false) {
    const response = await SELF.fetch("https://example.test/exec-reattaching", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source, id, sameCall }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  }

  // Goes on for a while after its answer, so the tool can come back before it ends.
  const approvalThenWork = `
    import { approve, wait } from "codemode:test-host";
    export default async function () {
      const answer = await approve("deploy");
      await wait(500, "after-answer");
      return answer;
    }
  `;

  it("lets the exec tool come back to a paused run again and again", async () => {
    // More times than a run has readers: each one lets go as it detaches.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(await execReattaching(approvalThenWork, "reattach")).toMatchObject({
        executionId: "reattach",
        status: "waiting",
      });
    }
    const call = await waitingCall("reattach");
    await respond("reattach", call.callId, { ok: true });
    expect(await execReattaching(approvalThenWork, "reattach")).toMatchObject({
      exitCode: 0,
      result: { ok: true },
    });
    // The tool took the run back, so onDetachedExit doesn't hear it too.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await exits("reattach")).toEqual([]);
  });

  it("hands onDetachedExit a run that ended while the exec tool was away, and not the tool", async () => {
    expect(await execReattaching(approval, "reattach-late")).toMatchObject({ status: "waiting" });
    const call = await waitingCall("reattach-late");
    await respond("reattach-late", call.callId, { ok: true });
    expect(await exited("reattach-late")).toMatchObject([{ status: "completed" }]);
    expect(await execReattaching(approval, "reattach-late")).toMatchObject({
      executionId: "reattach-late",
      status: "ended",
    });
    expect(await exits("reattach-late")).toHaveLength(1);
  });

  it("gives a same-call exec tool the result of a run that ended while it was away", async () => {
    expect(await execReattaching(approval, "same-call-late", true)).toMatchObject({
      status: "waiting",
    });
    const call = await waitingCall("same-call-late");
    await respond("same-call-late", call.callId, { ok: true });
    // onDetachedExit still hears it, so the host knows to make the call again.
    expect(await exited("same-call-late")).toMatchObject([{ status: "completed" }]);
    const reply = await execReattaching(approval, "same-call-late", true);
    expect(reply).toMatchObject({ exitCode: 0, result: { ok: true } });
    expect(reply).not.toHaveProperty("status");
    expect(await exits("same-call-late")).toHaveLength(1);
  });

  describe("after a deploy that changes the runtime", () => {
    // Restart the object as a deploy that changes the runtime runs resume on.
    const redeploy = () =>
      SELF.fetch("https://example.test/durable-restart?date=2026-06-01", { method: "POST" });
    // The date outlives the object, so put it back for the next test.
    afterEach(async () => {
      await SELF.fetch("https://example.test/durable-restart", { method: "POST" });
    });
    const runtimeChanged = "can't resume, because the JavaScript runtime changed since it started";

    it("fails a detached waiting run a deploy left unable to resume, and says why", async () => {
      await start("stranded", approval);
      const call = await waitingCall("stranded");
      expect(await detach("stranded")).toEqual({ detached: true });
      await redeploy();
      // Nobody answers: connecting is enough to hear how it ended.
      expect(await pending("stranded")).toEqual([]);
      expect(await exited("stranded")).toMatchObject([
        { status: "failed", stderr: expect.stringContaining(runtimeChanged) },
      ]);
      expect(await respond("stranded", call.callId, { ok: true }, "codemode")).toEqual({
        ok: false,
        code: "ENOTWAITING",
        message: expect.stringContaining(runtimeChanged),
      });
      expect(await result("stranded")).toMatchObject({
        status: "failed",
        stderr: expect.stringContaining(runtimeChanged),
      });
      // Going back to the old runtime doesn't bring it back, or tell anyone again.
      await SELF.fetch("https://example.test/durable-restart", { method: "POST" });
      expect(await pending("stranded")).toEqual([]);
      expect(await exits("stranded")).toHaveLength(1);
      expect(await calls()).toEqual({ a: 1, "ask:deploy": 1 });
    });

    it("gives a same-call exec tool the failure of a waiting run that can't resume", async () => {
      expect(await execReattaching(approval, "stranded-same-call", true)).toMatchObject({
        status: "waiting",
      });
      await redeploy();
      const reply = await execReattaching(approval, "stranded-same-call", true);
      expect(reply).toMatchObject({
        exitCode: 1,
        stderr: expect.stringContaining(runtimeChanged),
      });
      expect(reply).not.toHaveProperty("status");
    });

    it("tells an exec tool that comes back that a waiting run that can't resume has ended", async () => {
      expect(await execReattaching(approval, "stranded-reattach")).toMatchObject({
        status: "waiting",
      });
      await redeploy();
      expect(await execReattaching(approval, "stranded-reattach")).toMatchObject({
        executionId: "stranded-reattach",
        status: "ended",
      });
      expect(await exited("stranded-reattach")).toMatchObject([{ status: "failed" }]);
    });
  });

  it("hands onDetachedExit an exit after a restart when the hook missed it", async () => {
    await SELF.fetch("https://example.test/refuse-exit?id=exit-restart", { method: "POST" });
    await start("exit-restart", approval);
    const call = await waitingCall("exit-restart");
    await detach("exit-restart");
    await respond("exit-restart", call.callId, { ok: true });
    expect(await result("exit-restart")).toMatchObject({ status: "completed" });
    await SELF.fetch("https://example.test/durable-restart", { method: "POST" });
    // Any call reconnects the backend, which delivers what it still holds.
    await pending("exit-restart");
    expect(await exited("exit-restart")).toMatchObject([{ status: "completed" }]);
  });
});

describe("codemode module objects", () => {
  async function run(id: string, source: string) {
    const response = await runtime({ id, source, cwd: "/workspace" });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return (JSON.parse(text) as { result: Record<string, unknown> }).result;
  }

  async function events(id: string) {
    const response = await SELF.fetch(
      `https://example.test/session-events?id=${encodeURIComponent(id)}`,
    );
    return (await response.json()) as string[];
  }

  it("gives objects fields, promises and streams in both directions", async () => {
    expect(
      await run(
        "members-live",
        `
          import { spawn, upload, received } from "codemode:test-streams";
          export default async function () {
            const proc = await spawn("live");
            const decoder = new TextDecoder();
            const chunks = [];
            for await (const chunk of proc.stdout) chunks.push(decoder.decode(chunk));
            const writer = proc.stdin.getWriter();
            // Larger than one call carries, so it goes in pieces.
            await writer.write(new TextEncoder().encode("y".repeat(1500)));
            await writer.write("tail");
            await writer.close();
            return {
              fields: [proc.pid, proc.name],
              chunks: chunks.length,
              out: chunks.join("").length,
              exit: await proc.exitCode,
              again: await proc.exitCode,
              same: proc.stdout === proc.stdout,
              uploaded: await upload(new Blob(["up", "load"]).stream()),
              received: await received(),
            };
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: {
        fields: [7, "live"],
        // The 2,000-byte chunk arrives in pieces of what a 1,024-byte call carries.
        chunks: 5,
        out: 2011,
        exit: 42,
        again: 42,
        same: true,
        uploaded: "upload",
        received: 1504,
      },
    });
  });

  it("passes an AbortSignal to a codemode module, aborted now or later", async () => {
    expect(
      await run(
        "members-signal",
        `
          import { whenAborted } from "codemode:test-streams";
          export default async function () {
            const later = new AbortController();
            const waiting = whenAborted({ signal: later.signal });
            setTimeout(() => later.abort(new Error("stop now")), 20);
            return { later: await waiting, already: await whenAborted({ signal: AbortSignal.abort() }) };
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: { later: "AbortError: stop now", already: expect.stringMatching(/^AbortError: /) },
    });
  });

  it("refuses a disposed object's streams and promises", async () => {
    expect(
      await run(
        "members-disposed",
        `
          import { spawn } from "codemode:test-streams";
          export default async function () {
            const proc = await spawn("gone");
            await proc[Symbol.asyncDispose]();
            const failures = [];
            try { await proc.exitCode; } catch (error) { failures.push(error.message); }
            try { await proc.stdout.getReader().read(); } catch (error) { failures.push(error.message); }
            return failures;
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: [
        "This object was disposed, so its methods can't be called.",
        "This object was disposed, so its methods can't be called.",
      ],
    });
  });

  it("returns objects whose methods return more objects", async () => {
    expect(
      await run(
        "objects-chain",
        `
          import { createJob } from "codemode:test-jobs";
          export default async function () {
            const job = await createJob("chain");
            const run = await job.start("main");
            return { done: await run.wait(), awaitable: typeof job.then, json: JSON.stringify(job) };
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: { done: { id: "chain/main", status: "done" }, awaitable: "undefined" },
    });
  });

  it("disposes an object code releases early, and refuses calls on it after", async () => {
    const settled = await run(
      "objects-dispose",
      `
        import { createJob } from "codemode:test-jobs";
        export default async function () {
          const job = await createJob("tmp");
          const run = await job.start("x");
          await run.wait();
          await run[Symbol.asyncDispose]();
          try {
            await run.wait();
            return "called";
          } catch (error) {
            return error.message;
          }
        }
      `,
    );
    expect(settled).toMatchObject({
      status: "completed",
      value: "This object was disposed, so its methods can't be called.",
    });
    expect(await events("objects-dispose")).toEqual(["dispose tmp/x disposed"]);
  });

  it("keeps an error's code", async () => {
    expect(
      await run(
        "objects-error",
        `
          import { createJob } from "codemode:test-jobs";
          export default async function () {
            const job = await createJob("err");
            try {
              await job.fail();
            } catch (error) {
              return { message: error.message, code: error.code };
            }
          }
        `,
      ),
    ).toMatchObject({ value: { message: "no such ref", code: "ENOREF" } });
  });

  it("passes callbacks and streams in a run that doesn't replay", async () => {
    expect(
      await run(
        "objects-live",
        `
          import { watch, logs } from "codemode:test-jobs";
          export default async function () {
            const seen = [];
            const watched = await watch((event) => {
              seen.push(event);
              return "ack";
            });
            const text = await new Response(await logs()).text();
            return { watched, seen, text };
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: { watched: "watched ack", seen: ["built"], text: "line 1\nline 2\n" },
    });
  });

  it("refuses a ref the run wasn't given", async () => {
    const settled = await run(
      "objects-forged",
      `
        import { createJob } from "codemode:test-jobs";
        export default async function () {
          await createJob("real");
          const call = globalThis[Symbol.for("cloudflare.workspace.runtime.call")];
          try {
            await call("host/codemode:test-jobs#c99:0", "start", ["x"]);
            return "called";
          } catch (error) {
            return error.message;
          }
        }
      `,
    );
    // The filesystem dispatcher only takes node:fs calls, so a forged ref
    // can't even reach the host this way.
    expect(settled).toMatchObject({ status: "completed" });
    expect(settled.value).not.toBe("called");
  });
});

describe("exported codemode objects", () => {
  async function run(id: string, source: string) {
    const response = await runtime({ id, source, cwd: "/workspace" });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return (JSON.parse(text) as { result: Record<string, unknown> }).result;
  }

  it("imports an object, reads its fields and calls its methods", async () => {
    expect(
      await run(
        "exports-live",
        `
          import { main, other, plain } from "codemode:test-objects";
          export default async function () {
            return {
              names: [main.name, other.name],
              ping: await main.ping(),
              plain: await plain(),
              same: main === (await import("codemode:test-objects")).main,
            };
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: { names: ["main", "other"], ping: "pong main", plain: "plain", same: true },
    });
  });

  it("answers any key with the fallback, whatever its name", async () => {
    expect(
      await run(
        "exports-fallback",
        `
          import { main } from "codemode:test-objects";
          export default async function () {
            return [
              await main.list_issues({ page: 2 }),
              await main["list-issues"](),
              await main["files.read"]("a", "b"),
              typeof main.anything,
              main.anything === main.anything,
            ];
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: [
        { tool: "list_issues", args: [{ page: 2 }] },
        { tool: "list-issues", args: [] },
        { tool: "files.read", args: ["a", "b"] },
        "function",
        true,
      ],
    });
  });

  it("leaves then, toJSON and constructor alone, so awaiting or logging makes no call", async () => {
    expect(
      await run(
        "exports-reserved",
        `
          import { main } from "codemode:test-objects";
          export default async function () {
            const awaited = await main;
            return {
              keys: [typeof main.then, typeof main.toJSON, typeof main.constructor],
              json: JSON.stringify(main),
              awaited: awaited === main,
            };
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: {
        keys: ["undefined", "undefined", "undefined"],
        json: '{"name":"main","$":{"server":"main"}}',
        awaited: true,
      },
    });
  });

  it("builds exported objects at module scope without I/O", async () => {
    expect(
      await run(
        "exports-module-scope",
        `
          import { main } from "codemode:test-objects";
          const name = main.name;
          export default async function () {
            return name;
          }
        `,
      ),
    ).toMatchObject({ status: "completed", value: "main" });
  });

  it("reads objects in fields, of exported objects and of returned ones", async () => {
    expect(
      await run(
        "exports-nested",
        `
          import { main, connect } from "codemode:test-objects";
          export default async function () {
            const linear = await connect("linear");
            return {
              exported: [main.$.server, await main.$.describe("list_issues")],
              returned: [linear.name, linear.$.server, await linear.$.describe("x")],
              same: main.$ === main.$,
              json: JSON.stringify(main.$),
            };
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: {
        exported: ["main", "main has list_issues"],
        returned: ["linear", "linear", "linear has x"],
        same: true,
        json: '{"server":"main"}',
      },
    });
  });

  it("calls callable members, and their methods", async () => {
    expect(
      await run(
        "exports-callable",
        `
          import { main, catalog } from "codemode:test-objects";
          export default async function () {
            const tool = main.list_issues;
            return {
              types: [typeof tool, typeof tool.all, typeof tool.raw, typeof catalog.list, typeof tool.then],
              call: await tool({ page: 1 }),
              raw: await tool.raw({ page: 2 }),
              all: await main["files.read"].all({ path: "x" }),
              list: [await catalog.list(), await catalog.list("c2"), await catalog.list.all()],
              name: await catalog.list.name(),
              same: main.list_issues === tool,
              awaited: (await tool) === tool,
            };
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: {
        types: ["function", "function", "function", "function", "undefined"],
        call: { tool: "list_issues", args: [{ page: 1 }] },
        raw: { raw: "list_issues", args: [{ page: 2 }] },
        all: { all: "files.read", args: [{ path: "x" }] },
        list: [{ page: "first" }, { page: "c2" }, ["a", "b"]],
        name: "catalog",
        same: true,
        awaited: true,
      },
    });
  });

  it("iterates pages with for await, a host call each, and closes on break", async () => {
    expect(
      await run(
        "exports-pages",
        `
          import { main } from "codemode:test-objects";
          export default async function () {
            const every = [];
            for await (const page of main.iterate_all.pages({})) every.push(page.cursor);
            const early = [];
            for await (const page of main.break_early.pages({})) {
              early.push(page.cursor);
              break;
            }
            const pages = main.list_issues.pages({});
            return {
              every,
              early,
              typeof: [typeof main.list_issues.pages, typeof pages.next, typeof pages[Symbol.asyncIterator]],
            };
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: { every: [0, 1, 2], early: [0], typeof: ["function", "function", "function"] },
    });
    const calls = (await (await SELF.fetch("https://example.test/durable-calls")).json()) as Record<
      string,
      number
    >;
    expect(calls).toMatchObject({
      "page main.iterate_all 2": 1,
      "page main.break_early 0": 1,
      "close main.break_early 1": 1,
    });
    expect(calls["page main.break_early 1"]).toBeUndefined();
    expect(calls["close main.iterate_all 3"]).toBeUndefined();
  });

  it("keeps an iterator's state from code, and its member operations too", async () => {
    expect(
      await run(
        "exports-iterator-state",
        `
          import { pager } from "codemode:test-objects";
          export default async function () {
            const items = [];
            for await (const item of pager.items()) items.push(item);
            return { items, raw: [typeof pager["@iter:items"], typeof pager["@next:items"]] };
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: { items: [0, 1], raw: ["undefined", "undefined"] },
    });
  });

  it("closes an iterator whose next() fails, and ends it", async () => {
    expect(
      await run(
        "exports-pages-fail",
        `
          import { main } from "codemode:test-objects";
          export default async function () {
            const got = [];
            const pages = main.fails_at_1.pages({});
            try {
              for await (const page of pages) got.push(page.cursor);
            } catch (error) {
              got.push(error.message);
            }
            got.push((await pages.next()).done);
            return got;
          }
        `,
      ),
    ).toMatchObject({ status: "completed", value: [0, "page 1 is unavailable", true] });
    const calls = (await (await SELF.fetch("https://example.test/durable-calls")).json()) as Record<
      string,
      number
    >;
    expect(calls["close main.fails_at_1 1"]).toBe(1);
  });

  it("closes the iterators still open when the run ends", async () => {
    expect(
      await run(
        "exports-pages-open",
        `
          import { main } from "codemode:test-objects";
          export default async function () {
            const pages = main.left_open.pages({});
            return (await pages.next()).value.cursor;
          }
        `,
      ),
    ).toMatchObject({ status: "completed", value: 0 });
    const calls = (await (await SELF.fetch("https://example.test/durable-calls")).json()) as Record<
      string,
      number
    >;
    expect(calls["close main.left_open 1"]).toBe(1);
  });

  it("turns objects and callables into strings without a host call", async () => {
    const before = (await (
      await SELF.fetch("https://example.test/durable-calls")
    ).json()) as Record<string, number>;
    const settled = await run(
      "exports-strings",
      `
        import { main, catalog } from "codemode:test-objects";
        export default async function () {
          // The test backend keeps 64 bytes of output.
          console.log(main.$);
          console.log(\`c \${catalog}\`);
          return {
            strings: [String(main), "" + main.$, String(catalog), \`\${main.list_issues}\`],
            functions: [String(main.list_issues.all), String(main.ping), String(catalog.list)],
            methods: [main.toString(), main.toLocaleString(), main.valueOf() === main],
          };
        }
      `,
    );
    expect(settled).toMatchObject({
      status: "completed",
      stdout: 'Client {"server":"main"}\nc Catalog {}\n',
      value: {
        strings: [
          'Server {"name":"main","$":{"server":"main"}}',
          'Client {"server":"main"}',
          "Catalog {}",
          "[Function: Server.list_issues]",
        ],
        functions: [
          "[Function: Server.list_issues.all]",
          "[Function: Server.ping]",
          "[Function: Catalog.list]",
        ],
        methods: [
          'Server {"name":"main","$":{"server":"main"}}',
          'Server {"name":"main","$":{"server":"main"}}',
          true,
        ],
      },
    });
    const after = (await (await SELF.fetch("https://example.test/durable-calls")).json()) as Record<
      string,
      number
    >;
    for (const name of ["toString", "valueOf", "toLocaleString"]) {
      expect(after[`tool main.${name}`] ?? 0).toBe(before[`tool main.${name}`] ?? 0);
    }
  });

  it("shows an object's fields to node:util's inspect, without a host call", async () => {
    expect(
      await run(
        "exports-inspect",
        `
          import { inspect } from "node:util";
          import { main } from "codemode:test-objects";
          export default async function () {
            return [inspect(main.$), inspect(main.list_issues)];
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: ["Client { server: 'main' }", "[Function: Server.list_issues]"],
    });
  });

  it("shows an object's fields as its own properties, and nothing else", async () => {
    expect(
      await run(
        "exports-fields-own",
        `
          import { main } from "codemode:test-objects";
          export default async function () {
            const client = main.$;
            return {
              in: ["server" in client, "describe" in client, "anything" in main],
              keys: [Object.keys(main), Object.keys(client)],
              spread: { ...client },
              json: JSON.stringify(main),
              own: Object.getOwnPropertyNames(main.list_issues).filter((name) => !["length", "name"].includes(name)).sort(),
            };
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: {
        in: [true, false, false],
        keys: [["name", "$"], ["server"]],
        spread: { server: "main" },
        json: '{"name":"main","$":{"server":"main"}}',
        own: ["all", "pages", "raw"],
      },
    });
  });

  it("refuses properties code sets on objects and callables", async () => {
    expect(
      await run(
        "exports-read-only",
        `
          import { main } from "codemode:test-objects";
          export default async function () {
            const refused = [];
            for (const assign of [
              () => { main.note = "mine"; },
              () => { main.name = "other"; },
              () => { main.list_issues.note = "mine"; },
              () => { main.list_issues.all = null; },
              () => { delete main.name; },
            ]) {
              try {
                assign();
                refused.push(false);
              } catch (error) {
                refused.push(error instanceof TypeError);
              }
            }
            return { refused, name: main.name, all: typeof main.list_issues.all };
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: { refused: [true, true, true, true, true], name: "main", all: "function" },
    });
  });

  it("gives an exported object's fields the same keys as a returned object's", async () => {
    expect(
      await run(
        "exports-proto",
        `
          import { odd, makeOdd } from "codemode:test-objects";
          export default async function () {
            const shape = (info) => ({ keys: Object.keys(info), admin: info.admin ?? null });
            return { exported: shape(odd.info), returned: shape((await makeOdd()).info) };
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: {
        exported: { keys: ["__proto__", "ok"], admin: null },
        returned: { keys: ["__proto__", "ok"], admin: null },
      },
    });
  });

  it("keeps an exported object working after code disposes it", async () => {
    expect(
      await run(
        "exports-dispose",
        `
          import { main } from "codemode:test-objects";
          export default async function () {
            main[Symbol.dispose]();
            await main[Symbol.asyncDispose]();
            return [await main.ping(), await main.after()];
          }
        `,
      ),
    ).toMatchObject({
      status: "completed",
      value: ["pong main", { tool: "after", args: [] }],
    });
  });
});
