/**
 * An ExecTarget whose `reset()` does to running execs what a reset of the sandbox's Durable Object
 * does (repro/container-reset): the host's calls fail with "Network connection lost.", every
 * exec'd process gets EOF on stdin, and nothing is killed. The processes' output is still drained,
 * as the platform does.
 */
import type { ExecTarget, ExecTargetOptions, ExecTargetProcess } from "../target";
import { LocalTarget } from "./local";

export const RESET_ERROR = "Network connection lost.";

export class ResettableTarget implements ExecTarget {
  readonly inner: LocalTarget;
  #live: (() => void)[] = [];
  resets = 0;
  execs: string[][] = [];

  constructor(env: Record<string, string>) {
    this.inner = new LocalTarget(env);
  }

  reset(): void {
    this.resets++;
    for (const break_ of this.#live.splice(0)) break_();
  }

  async exec(cmd: string[], options?: ExecTargetOptions): Promise<ExecTargetProcess> {
    this.execs.push(cmd);
    const p = await this.inner.exec(cmd, options);
    const child = this.inner.children.at(-1)?.child;
    const error = new Error(RESET_ERROR);
    let fail!: (e: Error) => void;
    const broken = new Promise<never>((_, reject) => {
      fail = reject;
    });
    broken.catch(() => undefined);
    const breakers: (() => void)[] = [];
    const wrap = (s: ReadableStream<Uint8Array> | undefined | null) => {
      if (!s) return undefined;
      const reader = s.getReader();
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let dead = false;
      breakers.push(() => {
        dead = true;
        try {
          controller.error(error);
        } catch {
          // Already done.
        }
        void (async () => {
          try {
            while (!(await reader.read()).done);
          } catch {
            // Drained.
          }
        })();
      });
      return new ReadableStream<Uint8Array>({
        start: (c) => {
          controller = c;
        },
        async pull(c) {
          if (dead) return;
          const { done, value } = await reader.read();
          if (dead) return;
          if (done) c.close();
          else c.enqueue(value);
        },
      });
    };
    const stdout = wrap(p.stdout);
    const stderr = wrap(p.stderr);
    let exited = false;
    void Promise.resolve(p.exitCode).then(() => {
      exited = true;
    });
    this.#live.push(() => {
      if (exited) return;
      for (const b of breakers) b();
      child?.stdin?.destroy();
      fail(error);
    });
    const exitCode = Promise.race([Promise.resolve(p.exitCode), broken]);
    exitCode.catch(() => undefined);
    return {
      pid: p.pid,
      stdin: p.stdin,
      stdout,
      stderr,
      exitCode,
      kill: (signal?: number) => p.kill(signal),
    };
  }
}
