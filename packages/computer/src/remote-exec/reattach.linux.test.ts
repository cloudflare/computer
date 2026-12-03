/**
 * Commands that outlive a reset of the target (protocol 2), against the real binary: the target's
 * calls break as a Durable Object reset breaks them (testing/resettable.ts), and remoteExec()
 * reattaches to the keeper and resumes the streams.
 */
import { execFileSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { remoteExec, type RemoteExecConfig } from "./exec";
import { RemoteExecError } from "./session";
import type { ExecTarget } from "./target";
import { alive, BIN, eventually, finish, harness, write, type Harness } from "./testing/harness";
import { ResettableTarget } from "./testing/resettable";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let h: Harness;
let target: ResettableTarget;
let config: RemoteExecConfig;
let reattaches: { stdoutFrom: number; stderrFrom: number }[];
beforeEach(async () => {
  h = await harness();
  target = new ResettableTarget(h.env);
  reattaches = [];
  config = {
    ...h.config,
    target,
    reattach: {
      retentionMs: 5_000,
      // The new instance takes a moment to come up; output spooled meanwhile must still arrive.
      target: async () => {
        await sleep(300);
        return target;
      },
      onReattach: ({ stdoutFrom, stderrFrom }) => reattaches.push({ stdoutFrom, stderrFrom }),
    },
  };
});
afterEach(async () => {
  for (const { child } of target.inner.children) child.kill("SIGKILL");
  await h.cleanup();
});

/** Read a stream to the end, calling `onText` with all the text so far after each chunk. */
async function collect(
  stream: ReadableStream<Uint8Array> | undefined,
  onText?: (text: string) => void,
): Promise<string> {
  if (!stream) return "";
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    onText?.(text);
  }
  return text + decoder.decode();
}

/** What `remote-exec jobs` lists, as ExecSandbox asks before a snapshot. */
function jobs(): string[] {
  return execFileSync(BIN, ["jobs"], { env: { ...process.env, ...h.env }, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
}

function keepers(id: string): number[] {
  const out = execFileSync("sh", ["-c", `pgrep -f -- "session --id ${id}\\$" || true`], {
    encoding: "utf8",
  });
  return out.split("\n").filter(Boolean).map(Number);
}

const TICKS = "for i in $(seq 1 20); do echo tick $i; sleep 0.1; done; exit 7";
const EXPECTED = Array.from({ length: 20 }, (_, i) => `tick ${i + 1}\n`).join("");

describe("reattach", () => {
  it("a reset mid-run: every tick exactly once, and the real exit code", async () => {
    const proc = await remoteExec(config, ["sh", "-c", TICKS]);
    let reset = false;
    const [stdout, stderr, exitCode] = await Promise.all([
      collect(proc.stdout, (text) => {
        if (!reset && text.includes("tick 5\n")) {
          reset = true;
          target.reset();
        }
      }),
      collect(proc.stderr),
      proc.exitCode,
    ]);
    expect({ stdout, stderr, exitCode }).toEqual({ stdout: EXPECTED, stderr: "", exitCode: 7 });
    expect(target.resets).toBe(1);
    expect(reattaches.length).toBe(1);
    expect(reattaches[0]?.stdoutFrom ?? 0).toBeGreaterThanOrEqual(
      "tick 1\ntick 2\ntick 3\ntick 4\ntick 5\n".length,
    );
    expect(target.execs.some((cmd) => cmd.includes("--attach"))).toBe(true);
  });

  it("several resets, stderr too, and a large output stays byte-exact", async () => {
    const script =
      "seq 1 200000; echo err1 >&2; sleep 0.5; seq 200001 400000; echo err2 >&2; exit 3";
    const proc = await remoteExec(config, ["sh", "-c", script]);
    let resets = 0;
    const [stdout, stderr, exitCode] = await Promise.all([
      collect(proc.stdout, (text) => {
        if (resets === 0 && text.length > 100_000) {
          resets++;
          target.reset();
        } else if (resets === 1 && text.length > 1_500_000) {
          resets++;
          target.reset();
        }
      }),
      collect(proc.stderr),
      proc.exitCode,
    ]);
    const expected = Array.from({ length: 400000 }, (_, i) => `${i + 1}\n`).join("");
    expect(stdout.length).toBe(expected.length);
    expect(stdout === expected).toBe(true);
    expect(stderr).toBe("err1\nerr2\n");
    expect(exitCode).toBe(3);
    expect(target.resets).toBe(2);
  });

  it("a reset after the command finished still gets the rest and the exit code", async () => {
    const proc = await remoteExec(config, ["sh", "-c", "echo one; sleep 0.3; echo two; exit 5"]);
    const out = collect(proc.stdout);
    await sleep(100);
    // Make the first attachment miss "two": nobody reads while the keeper spools it.
    target.reset();
    const [stdout, exitCode] = await Promise.all([out, proc.exitCode]);
    expect({ stdout, exitCode }).toEqual({ stdout: "one\ntwo\n", exitCode: 5 });
  });

  it("pulls what the command changed, after a reset, from the keeper's baseline", async () => {
    await write(h.ws, { "src/a.txt": "before" });
    const proc = await remoteExec(
      config,
      ["sh", "-c", "sleep 0.3; echo after > src/a.txt; echo new > src/b.txt"],
      { push: ["src/**"], pull: ["src/**"] },
    );
    await sleep(100);
    target.reset();
    const { exitCode, pulled } = await finish(proc);
    expect(exitCode).toBe(0);
    expect(pulled).toMatchObject({ status: "done", files: 2 });
    expect(await fsp.readFile(path.join(h.ws, "src/a.txt"), "utf8")).toBe("after\n");
    expect(await fsp.readFile(path.join(h.ws, "src/b.txt"), "utf8")).toBe("new\n");
  });

  it("kill() after a reattach reaches the command", async () => {
    const proc = await remoteExec(config, ["sh", "-c", "echo up; exec sleep 30"]);
    const out = collect(proc.stdout);
    await sleep(200);
    target.reset();
    await eventually(() => reattaches.length === 1 && target.execs.at(-1)?.[1] === "run");
    await sleep(500);
    proc.kill(15);
    expect(await proc.exitCode).toBe(128 + 15);
    expect(await out).toBe("up\n");
  });

  it("without a keeper, reattaching fails with gone", async () => {
    const proc = await remoteExec(config, ["sh", "-c", "echo up; sleep 30"]);
    const out = collect(proc.stdout).catch((e: unknown) => e);
    await sleep(200);
    expect(jobs()).toEqual([proc.id]);
    for (const pid of keepers(proc.id)) process.kill(pid, "SIGKILL");
    // A keeper killed outright leaves its files, but isn't a job any more.
    await eventually(() => jobs().length === 0);
    target.reset();
    const error = await proc.exitCode.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RemoteExecError);
    expect(error).toMatchObject({ code: "gone" });
    expect(String((error as Error).message)).toMatch(/connection broke/);
    expect(await out).toBeInstanceOf(Error);
  });

  it("a keeper nobody reattaches to ends the command after retentionMs", async () => {
    const proc = await remoteExec(
      {
        ...config,
        reattach: {
          retentionMs: 500,
          target: async () => {
            await sleep(1_500);
            return target;
          },
        },
      },
      ["sh", "-c", "echo $$; exec sleep 30"],
    );
    let pid = 0;
    const out = collect(proc.stdout, (text) => {
      pid ||= Number(text.trim());
    }).catch(() => "");
    await eventually(() => pid > 0);
    target.reset();
    await eventually(() => !alive(pid), 3_000);
    const error = await proc.exitCode.catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "gone" });
    await out;
  });

  it("abort() kills the command at once and skips pull", async () => {
    const controller = new AbortController();
    const proc = await remoteExec(config, ["sh", "-c", "echo $$; exec sleep 30"], {
      signal: controller.signal,
      pull: ["**"],
    });
    let pid = 0;
    const out = collect(proc.stdout, (text) => {
      pid ||= Number(text.trim());
    });
    await eventually(() => pid > 0);
    controller.abort();
    expect(await proc.exitCode).toBe(137);
    expect(await proc.pulled).toMatchObject({ status: "skipped" });
    await out;
    expect(alive(pid)).toBe(false);
    await eventually(() => keepers(proc.id).length === 0);
  });

  it("without a reset, the keeper is gone once the command is done", async () => {
    const proc = await remoteExec(config, ["sh", "-c", "echo out; echo err >&2; exit 4"]);
    expect(await finish(proc)).toMatchObject({ stdout: "out\n", stderr: "err\n", exitCode: 4 });
    await eventually(() => keepers(proc.id).length === 0);
  });

  it("an abort after the command started, before awaitStart's answer, still kills it", async () => {
    // Once run is up, the session's answers arrive late, so the command starts well before
    // remoteExec() hears that it has: an abort then lands while it still thinks it's starting.
    let late = false;
    const slow: ExecTarget = {
      exec: async (cmd, options) => {
        const p = await target.exec(cmd, options);
        if (cmd[1] === "run") late = true;
        if (cmd[1] !== "session" || !p.stdout) return p;
        const stdout = p.stdout.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            async transform(chunk, controller) {
              if (late) await sleep(1_000);
              controller.enqueue(chunk);
            },
          }),
        );
        return {
          pid: p.pid,
          stdin: p.stdin,
          stdout,
          stderr: p.stderr,
          exitCode: p.exitCode,
          kill: (signal) => p.kill(signal),
        };
      },
    };
    const controller = new AbortController();
    const marker = path.join(h.ctr, "started");
    const starting = remoteExec(
      { ...config, target: slow },
      ["sh", "-c", "echo $$ > started; exec sleep 30"],
      { signal: controller.signal },
    );
    await eventually(
      async () => (await fsp.readFile(marker, "utf8").catch(() => "")).trim() !== "",
    );
    const pid = Number((await fsp.readFile(marker, "utf8")).trim());
    controller.abort();
    await expect(starting).rejects.toMatchObject({ name: "AbortError" });
    // Nobody is left to attach, so nothing may keep it.
    await eventually(() => !alive(pid), 2_000);
    await eventually(() => jobs().length === 0, 2_000);
  });

  it("refuses to start a second command under a live keeper's id, and leaves the first alone", async () => {
    const first = await remoteExec({ ...config, id: "jsame" }, ["sh", "-c", "sleep 0.5; echo one"]);
    const error = await remoteExec({ ...config, id: "jsame" }, ["sh", "-c", "echo two"]).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RemoteExecError);
    expect(error).toMatchObject({ code: "exists" });
    expect(await finish(first)).toMatchObject({ stdout: "one\n", exitCode: 0 });
    // Once the first is done, the id is free again.
    await eventually(() => keepers("jsame").length === 0);
    expect(
      await finish(await remoteExec({ ...config, id: "jsame" }, ["echo", "three"])),
    ).toMatchObject({ stdout: "three\n", exitCode: 0 });
  });

  it("input reaches the command through the keeper, and the command survives a reset", async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
      .map((line) => `${line}\n`)
      .join("");
    // Echoes its input slowly, so the reset lands while it's still reading.
    const proc = await remoteExec(
      config,
      ["sh", "-c", 'while read -r l; do echo "got $l"; sleep 0.05; done; exit 6'],
      { input: lines },
    );
    let reset = false;
    const [stdout, exitCode] = await Promise.all([
      collect(proc.stdout, (text) => {
        if (!reset && text.includes("got line 5\n")) {
          reset = true;
          target.reset();
        }
      }),
      proc.exitCode,
    ]);
    expect(stdout).toBe(lines.replace(/^/gm, "got ").replace(/got $/, ""));
    expect(exitCode).toBe(6);
    expect(target.resets).toBe(1);
  });

  it("stdin ends once the keeper has it all, however slowly the command reads", async () => {
    const big = "x".repeat(3 * 1024 * 1024);
    const proc = await remoteExec(config, ["sh", "-c", "echo up; sleep 1; wc -c"], { input: big });
    const spool = path.join(String(h.env.REMOTE_EXEC_STATE_DIR), "jobs", proc.id, "stdin");
    let up = false;
    const out = collect(proc.stdout, (text) => {
      up ||= text.startsWith("up\n");
    });
    await eventually(() => up);
    // The command hasn't read any of it yet, but the keeper has all of it: the reset is safe.
    await eventually(
      async () => (await fsp.stat(spool).catch(() => undefined))?.size === big.length,
    );
    target.reset();
    const [stdout, exitCode] = await Promise.all([out, proc.exitCode]);
    expect({ stdout, exitCode }).toEqual({ stdout: `up\n${big.length}\n`, exitCode: 0 });
    expect(target.resets).toBe(1);
  });

  it("a command that doesn't read its stdin still exits", async () => {
    const proc = await remoteExec(config, ["true"], { input: "x".repeat(3 * 1024 * 1024) });
    expect(await finish(proc)).toMatchObject({ exitCode: 0 });
  });

  it("output the keeper couldn't spool fails the command, rather than look whole", async () => {
    const full = await harness({ REMOTE_EXEC_TEST_SPOOL_MAX: "1000" });
    try {
      const proc = await remoteExec({ ...full.config, reattach: { retentionMs: 2_000 } }, [
        "head",
        "-c",
        "5000",
        "/dev/zero",
      ]);
      const [stdout, exit] = await Promise.all([
        collect(proc.stdout),
        proc.exitCode.catch((e: unknown) => e),
        collect(proc.stderr),
      ]);
      expect(stdout.length).toBeLessThanOrEqual(1000);
      expect(exit).toBeInstanceOf(RemoteExecError);
      expect(exit).toMatchObject({ code: "lost" });
      expect(String((exit as Error).message)).toMatch(/output is incomplete/);
    } finally {
      await full.cleanup();
    }
  });

  it("stdin the keeper couldn't spool fails the command, and nothing is pulled", async () => {
    const full = await harness({ REMOTE_EXEC_TEST_SPOOL_MAX: "1000" });
    try {
      const proc = await remoteExec(
        { ...full.config, reattach: { retentionMs: 2_000 } },
        ["sh", "-c", "mkdir -p out; wc -c > out/n"],
        { input: "x".repeat(5000), pull: ["out/**"] },
      );
      const [exit, pulled] = await Promise.all([
        proc.exitCode.catch((e: unknown) => e),
        proc.pulled.catch((e: unknown) => e),
        collect(proc.stdout),
        collect(proc.stderr),
      ]);
      expect(exit).toMatchObject({ code: "lost" });
      expect(String((exit as Error).message)).toMatch(/stdin is incomplete: 5000 bytes/);
      expect(pulled).toBeInstanceOf(Error);
      await expect(fsp.stat(path.join(full.ws, "out/n"))).rejects.toThrow(/ENOENT/);
    } finally {
      await full.cleanup();
    }
  });

  it("a stdin chunk that only partly fit reaches the command not at all", async () => {
    const full = await harness({ REMOTE_EXEC_TEST_SPOOL_MAX: "1000" });
    try {
      // Two chunks: the first fits, the second only partly, as on a disk that fills mid-write.
      const chunks = [new Uint8Array(600).fill(97), new Uint8Array(600).fill(98)];
      const stdin = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = chunks.shift();
            if (chunk === undefined) controller.close();
            else controller.enqueue(chunk);
          },
        },
        { highWaterMark: 0 },
      );
      const proc = await remoteExec(
        { ...full.config, reattach: { retentionMs: 2_000 } },
        ["sh", "-c", "sleep 0.5; wc -c"],
        { stdin },
      );
      const [stdout, exit] = await Promise.all([
        collect(proc.stdout),
        proc.exitCode.catch((e: unknown) => e),
        collect(proc.stderr),
      ]);
      // The command got what was counted, and none of the part after it.
      expect(stdout.trim()).toBe("600");
      expect(exit).toMatchObject({ code: "lost" });
      expect(String((exit as Error).message)).toMatch(/stdin is incomplete: 600 bytes/);
    } finally {
      await full.cleanup();
    }
  });

  it("ignored output goes nowhere, rather than to the container's disk", async () => {
    const script = "head -c 300000 /dev/zero; head -c 300000 /dev/zero >&2; touch written; sleep 1";
    const proc = await remoteExec(config, ["sh", "-c", script], {
      stdout: "ignore",
      stderr: "ignore",
    });
    await eventually(
      async () => (await fsp.stat(path.join(h.ctr, "written")).catch(() => null)) !== null,
    );
    const spool = path.join(String(h.env.REMOTE_EXEC_STATE_DIR), "jobs", proc.id);
    for (const stream of ["stdout", "stderr"])
      expect((await fsp.stat(path.join(spool, stream))).size, stream).toBe(0);
    expect(await proc.exitCode).toBe(0);
    expect(proc.stdout).toBeUndefined();
    expect(proc.stderr).toBeUndefined();
  });

  it("a reset while stdin is still open stops the command, saying why", async () => {
    const proc = await remoteExec(config, ["sh", "-c", "echo up; cat"], { stdin: "pipe" });
    const writer = (proc.stdin as WritableStream<Uint8Array>).getWriter();
    await writer.write(new TextEncoder().encode("partly\n"));
    const out = collect(proc.stdout).catch((e: unknown) => e);
    await sleep(200);
    target.reset();
    const error = await proc.exitCode.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RemoteExecError);
    expect(error).toMatchObject({ code: "stdin" });
    expect(String((error as Error).message)).toMatch(/stdin was still open/);
    expect(await out).toBeInstanceOf(Error);
    await eventually(() => keepers(proc.id).length === 0);
  });

  it('"pipe" stdin, once closed, carries on through a reset', async () => {
    const proc = await remoteExec(config, ["sh", "-c", "cat; echo up; sleep 0.5; echo done"], {
      stdin: "pipe",
    });
    const writer = (proc.stdin as WritableStream<Uint8Array>).getWriter();
    await writer.write(new TextEncoder().encode("in\n"));
    await writer.close();
    let reset = false;
    const [stdout, exitCode] = await Promise.all([
      collect(proc.stdout, (text) => {
        if (!reset && text.includes("up\n")) {
          reset = true;
          target.reset();
        }
      }),
      proc.exitCode,
    ]);
    expect({ stdout, exitCode }).toEqual({ stdout: "in\nup\ndone\n", exitCode: 0 });
    expect(target.resets).toBe(1);
  });

  it("a combined stderr is one stream in the order written, through a reset", async () => {
    const script = "for i in $(seq 1 10); do echo out $i; echo err $i >&2; sleep 0.05; done";
    const proc = await remoteExec(config, ["sh", "-c", script], { stderr: "combined" });
    expect(proc.stderr).toBeUndefined();
    let reset = false;
    const [stdout, exitCode] = await Promise.all([
      collect(proc.stdout, (text) => {
        if (!reset && text.includes("err 3\n")) {
          reset = true;
          target.reset();
        }
      }),
      proc.exitCode,
    ]);
    const expected = Array.from({ length: 10 }, (_, i) => `out ${i + 1}\nerr ${i + 1}\n`).join("");
    expect({ stdout, exitCode }).toEqual({ stdout: expected, exitCode: 0 });
    expect(target.resets).toBe(1);
  });

  it("a stream as stdin, once it has ended, carries on through a reset", async () => {
    const proc = await remoteExec(config, ["sh", "-c", "cat; echo up; sleep 0.5; echo done"], {
      stdin: new Blob(["hi\n"]).stream(),
    });
    let reset = false;
    const [stdout, exitCode] = await Promise.all([
      collect(proc.stdout, (text) => {
        if (!reset && text.includes("up\n")) {
          reset = true;
          target.reset();
        }
      }),
      proc.exitCode,
    ]);
    expect({ stdout, exitCode }).toEqual({ stdout: "hi\nup\ndone\n", exitCode: 0 });
    expect(target.resets).toBe(1);
  });

  it("a stream that fails ends the command's stdin there", async () => {
    let pulls = 0;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulls++ === 0) controller.enqueue(new TextEncoder().encode("some"));
          else controller.error(new Error("the source broke"));
        },
      },
      { highWaterMark: 0 },
    );
    const proc = await remoteExec(config, ["cat"], { stdin: source });
    expect(await finish(proc)).toMatchObject({ stdout: "some", exitCode: 0 });
  });
});
