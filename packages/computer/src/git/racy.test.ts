// The clock is frozen so every write lands in the same second as the
// index write before it, which is when isomorphic-git's stats lie.

import type { SQLiteWorkspaceProvider } from "@cloudflare/dofs";
import { SQLiteTestStorage } from "@cloudflare/dofs/testing";
import git from "isomorphic-git";
import { fs as memfs, vol } from "memfs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Workspace } from "../workspace";
import type { IsomorphicGitFSClient } from "./adapter";
import { createGitClient } from "./index";

const DIR = "/repo";
const AUTHOR = { name: "t", email: "t@example.test" };

function memfsClient() {
  const adapter = async (): Promise<IsomorphicGitFSClient> => ({ promises: memfs.promises });
  const provider = () => ({}) as unknown as SQLiteWorkspaceProvider;
  return createGitClient({ adapter })({ ws: { provider }, defaultIdentity: AUTHOR });
}

async function headContent(filepath: string): Promise<string> {
  const oid = await git.resolveRef({ fs: memfs, dir: DIR, ref: "HEAD" });
  const { blob } = await git.readBlob({ fs: memfs, dir: DIR, oid, filepath });
  return new TextDecoder().decode(blob);
}

async function commitV1(g: ReturnType<typeof memfsClient>, content = "v1\n") {
  await g.init({ dir: DIR });
  await memfs.promises.writeFile(`${DIR}/a.txt`, content);
  await g.add({ dir: DIR, paths: ["a.txt"] });
  await g.commit({ dir: DIR, message: "one" });
}

describe("racily clean index entries", () => {
  beforeEach(async () => {
    vol.reset();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.250Z"));
    await memfs.promises.mkdir(DIR, { recursive: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("status reports a same-size edit made in the same second as the commit", async () => {
    const g = memfsClient();
    await commitV1(g);

    await memfs.promises.writeFile(`${DIR}/a.txt`, "v2\n");

    expect(await g.status({ dir: DIR })).toEqual([{ path: "a.txt", index: " ", worktree: "M" }]);
  });

  it("add -A stages the same-size edit, so the next commit carries it", async () => {
    const g = memfsClient();
    await commitV1(g);

    await memfs.promises.writeFile(`${DIR}/a.txt`, "v2\n");
    await g.add({ dir: DIR, paths: [], all: true });
    await g.commit({ dir: DIR, message: "two" });

    expect(await headContent("a.txt")).toBe("v2\n");
    expect(await g.status({ dir: DIR })).toEqual([]);
  });

  it("diff shows the same-size edit", async () => {
    const g = memfsClient();
    await commitV1(g);

    await memfs.promises.writeFile(`${DIR}/a.txt`, "v2\n");

    const patch = await g.diff({ dir: DIR });
    expect(patch).toContain("-v1");
    expect(patch).toContain("+v2");
  });

  it("keeps a racily clean entry whose content is unchanged reported as clean", async () => {
    const g = memfsClient();
    await commitV1(g);

    await memfs.promises.writeFile(`${DIR}/a.txt`, "v1\n");

    expect(await g.status({ dir: DIR })).toEqual([]);
  });

  it("sees the edit through the git CLI of a real Workspace", async () => {
    const ws = new Workspace({
      git: createGitClient(),
      storage: new SQLiteTestStorage(),
      defaultGitIdentity: AUTHOR,
    });
    await ws.ready();
    const run = async (...argv: string[]) => {
      const res = await ws.git.cli({ argv, cwd: "/" });
      expect(res.stderr).toBe("");
      expect(res.exitCode).toBe(0);
      return res.stdout;
    };

    await run("init");
    await ws.fs.writeFile("/color.txt", "color = red\n");
    await run("add", "-A");
    await run("commit", "-m", "red");

    await ws.fs.writeFile("/color.txt", "color = tan\n");
    expect(await run("status", "--porcelain")).toContain("color.txt");
    await run("add", "-A");
    await run("commit", "-m", "tan");

    const head = await ws.git.revParse({ dir: "/", ref: "HEAD" });
    expect(await run("cat-file", "-p", `${head}:color.txt`)).toBe("color = tan\n");
  });
  it("does not undo a git add that lands while status is checking a file", async () => {
    // Starts `git add` from inside status's read of a.txt.
    let pendingAdd: Promise<unknown> | undefined;
    let g: ReturnType<typeof memfsClient> | undefined;
    const promises = new Proxy(memfs.promises, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (prop !== "readFile" || typeof value !== "function") return value;
        return async (path: string, ...rest: unknown[]) => {
          const result: unknown = await value.call(target, path, ...rest);
          if (pendingAdd === undefined && g && String(path).endsWith("/a.txt")) {
            pendingAdd = g.add({ dir: DIR, paths: ["a.txt"] });
          }
          return result;
        };
      },
    });
    const adapter = async (): Promise<IsomorphicGitFSClient> => ({ promises });
    const provider = () => ({}) as unknown as SQLiteWorkspaceProvider;
    const client = createGitClient({ adapter })({ ws: { provider }, defaultIdentity: AUTHOR });
    await commitV1(client);
    await memfs.promises.writeFile(`${DIR}/a.txt`, "v2\n");

    g = client;
    await client.status({ dir: DIR });
    await pendingAdd;
    await client.commit({ dir: DIR, message: "two" });

    expect(pendingAdd).toBeDefined();
    expect(await headContent("a.txt")).toBe("v2\n");
  });
  it("sees a same-second edit that fills an empty tracked file", async () => {
    const g = memfsClient();
    await commitV1(g, "");

    await memfs.promises.writeFile(`${DIR}/a.txt`, "hello\n");
    await g.add({ dir: DIR, paths: [], all: true });
    await g.commit({ dir: DIR, message: "two" });

    expect(await headContent("a.txt")).toBe("hello\n");
  });

  it("sees a same-second edit made after a clean status", async () => {
    const g = memfsClient();
    await commitV1(g);
    expect(await g.status({ dir: DIR })).toEqual([]);

    await memfs.promises.writeFile(`${DIR}/a.txt`, "v2\n");
    await g.add({ dir: DIR, paths: [], all: true });
    await g.commit({ dir: DIR, message: "two" });

    expect(await headContent("a.txt")).toBe("v2\n");
  });

  it("still sees the edit after a status in a later second", async () => {
    const g = memfsClient();
    await g.init({ dir: DIR });
    await memfs.promises.writeFile(`${DIR}/a.txt`, "v1\n");
    await memfs.promises.writeFile(`${DIR}/b.txt`, "b\n");
    await g.add({ dir: DIR, paths: ["a.txt", "b.txt"] });
    await g.commit({ dir: DIR, message: "one" });
    await memfs.promises.writeFile(`${DIR}/a.txt`, "v2\n");

    vi.setSystemTime(new Date("2026-01-01T00:00:01.250Z"));
    expect(await g.status({ dir: DIR })).toEqual([{ path: "a.txt", index: " ", worktree: "M" }]);
    await g.add({ dir: DIR, paths: [], all: true });
    await g.commit({ dir: DIR, message: "two" });

    expect(await headContent("a.txt")).toBe("v2\n");
  });

  it("does not stage a mode change when core.filemode is false", async () => {
    const g = memfsClient();
    await g.init({ dir: DIR });
    await memfs.promises.writeFile(`${DIR}/run.sh`, "echo hi\n", { mode: 0o755 });
    await g.add({ dir: DIR, paths: ["run.sh"] });
    await g.commit({ dir: DIR, message: "one" });
    expect(await git.getConfig({ fs: memfs, dir: DIR, path: "core.filemode" })).toBe(false);

    await memfs.promises.chmod(`${DIR}/run.sh`, 0o644);
    await g.status({ dir: DIR });
    await g.commit({ dir: DIR, message: "two" });

    const oid = await git.resolveRef({ fs: memfs, dir: DIR, ref: "HEAD" });
    const { tree } = await git.readTree({ fs: memfs, dir: DIR, oid });
    expect(tree.find((entry) => entry.path === "run.sh")?.mode).toBe("100755");
  });
});
