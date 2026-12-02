/**
 * A command started with `reattach` outlives a reset of either Durable Object on its path: the
 * container's, as a deploy of the sandbox's Worker does, and the workspace's, which runs the code,
 * as a deploy of the host's does. Code reads its output once, every line in order with none twice,
 * and gets the command's real exit code and its changes to the workspace's files.
 */
import { afterAll, describe, expect, it } from "vitest";
import { workspace } from "./workspace";

const ws = workspace("reattach");
afterAll(() => ws.destroy());

const TICKS = 12;

// Ticks once a second into stdout and a file of its own the run pulls back, then exits 7.
const source = (file: string) => `
  import { exec } from "codemode:exec";

  export default async function () {
    const script = 'for i in $(seq 1 ${TICKS}); do echo "tick $i"; echo "$i" >> out/${file}; sleep 1; done; echo done >&2; exit 7';
    const proc = await exec(["sh", "-c", "mkdir -p out && " + script], { pull: ["out/**"] });
    const text = async (stream) => {
      const decoder = new TextDecoder();
      let all = "";
      for await (const chunk of stream) all += decoder.decode(chunk, { stream: true });
      return all;
    };
    const [stdout, stderr] = await Promise.all([text(proc.stdout), text(proc.stderr)]);
    return { stdout, stderr, exitCode: await proc.exitCode };
  }
`;

const expected = {
  stdout: Array.from({ length: TICKS }, (_, i) => `tick ${i + 1}\n`).join(""),
  stderr: "done\n",
  exitCode: 7,
};

describe("reattach", () => {
  it.each(["sandbox", "workspace"] as const)(
    "keeps a command running through a reset of the %s's Durable Object",
    async (which) => {
      const id = `${which}-${Date.now()}`;
      await ws.start(source(`${which}.txt`), id);
      // Partway through the command.
      await new Promise((resolve) => setTimeout(resolve, 4000));
      await ws.reset(which);
      const result = (await ws.result(id)) as { reattaches: number };
      expect(result).toMatchObject({ status: "completed", value: expected });
      // The reset landed while the command ran: the run had to reattach to it.
      expect(result.reattaches).toBeGreaterThan(0);
      expect(await ws.get(`out/${which}.txt`)).toBe(
        Array.from({ length: TICKS }, (_, i) => `${i + 1}\n`).join(""),
      );
    },
  );
});
