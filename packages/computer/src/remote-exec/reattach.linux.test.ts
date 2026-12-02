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
      detachMs: 5_000,
      retryMs: 5_000,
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
    expect(String((error as Error).message)).toMatch(/sandbox restarted/);
    expect(await out).toBeInstanceOf(Error);
  });

  it("a keeper nobody reattaches to ends the command after detachMs", async () => {
    const proc = await remoteExec(
      {
        ...config,
        reattach: {
          detachMs: 500,
          retryMs: 3_000,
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

  it("abort() kills a detachable command at once and skips pull", async () => {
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

  it("without a reset, a detachable command behaves like any other", async () => {
    const proc = await remoteExec(config, ["sh", "-c", "echo out; echo err >&2; exit 4"]);
    expect(await finish(proc)).toMatchObject({ stdout: "out\n", stderr: "err\n", exitCode: 4 });
    await eventually(() => keepers(proc.id).length === 0);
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

  it("input reaches the command from the keeper, and the command survives a reset", async () => {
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

  it("input over MAX_INPUT isn't detachable, and is streamed as before", async () => {
    const big = "x".repeat(1024 * 1024 + 1);
    const proc = await remoteExec(config, ["wc", "-c"], { input: big });
    expect(await finish(proc)).toMatchObject({ stdout: `${big.length}\n`, exitCode: 0 });
    expect(target.execs.every((cmd) => !cmd.includes("--attach"))).toBe(true);
  });

  it("output the keeper couldn't spool fails the command, rather than look whole", async () => {
    const full = await harness({ REMOTE_EXEC_TEST_SPOOL_MAX: "1000" });
    try {
      const proc = await remoteExec({ ...full.config, reattach: { retryMs: 2_000 } }, [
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

  it("a streamed stdin isn't detachable, and a reset stops the command saying why", async () => {
    const proc = await remoteExec(config, ["sh", "-c", "echo up; sleep 30"], { stdin: "pipe" });
    const out = collect(proc.stdout).catch((e: unknown) => e);
    await sleep(200);
    target.reset();
    const error = await proc.exitCode.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RemoteExecError);
    expect(error).toMatchObject({ code: "gone" });
    expect(String((error as Error).message)).toMatch(/stdin isn't "pipe" or a stream/);
    expect(target.execs.every((cmd) => !cmd.includes("--attach"))).toBe(true);
    await out;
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

  it("commands with stdin aren't detachable, and run as before", async () => {
    const proc = await remoteExec(config, ["cat"], { stdin: new Blob(["hi"]).stream() });
    expect(await finish(proc)).toMatchObject({ stdout: "hi", exitCode: 0 });
    expect(target.execs.every((cmd) => !cmd.includes("--attach"))).toBe(true);
  });
});
