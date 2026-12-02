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
import { alive, eventually, finish, harness, write, type Harness } from "./testing/harness";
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
    for (const pid of keepers(proc.id)) process.kill(pid, "SIGKILL");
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

  it("commands with stdin aren't detachable, and run as before", async () => {
    const proc = await remoteExec(config, ["cat"], { stdin: new Blob(["hi"]).stream() });
    expect(await finish(proc)).toMatchObject({ stdout: "hi", exitCode: 0 });
    expect(target.execs.every((cmd) => !cmd.includes("--attach"))).toBe(true);
  });
});
