import { SQLiteTestStorage } from "@cloudflare/dofs/testing";
import { describe, expect, it, vi } from "vitest";
import { Workspace } from "../workspace";
import { assertRuntimeValue, WorkspaceRuntimeCapability } from "./capability";
import type { WorkspaceRuntimeFilesystem, WorkspaceRuntimeStat } from "./types";

function fakeFs(): WorkspaceRuntimeFilesystem {
  return {
    // Mock<T> can't carry readFile's overloads.
    readFile: vi.fn<
      WorkspaceRuntimeFilesystem["readFile"]
    >() as unknown as WorkspaceRuntimeFilesystem["readFile"],
    stat: vi
      .fn<WorkspaceRuntimeFilesystem["stat"]>()
      .mockResolvedValue({ size: 0 } as WorkspaceRuntimeStat),
    lstat: vi
      .fn<WorkspaceRuntimeFilesystem["lstat"]>()
      .mockResolvedValue({ isSymbolicLink: false } as WorkspaceRuntimeStat),
    readlink: vi.fn<WorkspaceRuntimeFilesystem["readlink"]>(),
    readdir: vi.fn<WorkspaceRuntimeFilesystem["readdir"]>().mockResolvedValue([]),
    find: vi.fn<WorkspaceRuntimeFilesystem["find"]>().mockResolvedValue([]),
    ls: vi.fn<WorkspaceRuntimeFilesystem["ls"]>().mockResolvedValue([]),
    grep: vi.fn<WorkspaceRuntimeFilesystem["grep"]>().mockResolvedValue([]),
    writeFile: vi.fn<WorkspaceRuntimeFilesystem["writeFile"]>(),
    mkdir: vi.fn<WorkspaceRuntimeFilesystem["mkdir"]>(),
    rm: vi.fn<WorkspaceRuntimeFilesystem["rm"]>(),
    chmod: vi.fn<WorkspaceRuntimeFilesystem["chmod"]>(),
    symlink: vi.fn<WorkspaceRuntimeFilesystem["symlink"]>(),
  };
}

describe("WorkspaceRuntimeCapability", () => {
  it("resolves relative and absolute paths under its root", () => {
    const workspace = new WorkspaceRuntimeCapability(fakeFs(), "/workspace", "read");
    expect(workspace.resolve("notes/a.txt")).toBe("/workspace/notes/a.txt");
    expect(workspace.resolve("/workspace/notes/./a.txt")).toBe("/workspace/notes/a.txt");
  });

  it("rejects traversal outside its root", () => {
    const workspace = new WorkspaceRuntimeCapability(fakeFs(), "/workspace", "read");
    expect(() => workspace.resolve("../secret.txt")).toThrow("stay under /workspace");
    expect(() => workspace.resolve("/etc/passwd")).toThrow("stay under /workspace");
  });

  it("blocks every mutation for a read-only capability", async () => {
    const fs = fakeFs();
    const workspace = new WorkspaceRuntimeCapability(fs, "/workspace", "read");
    await expect(workspace.writeFile("result.txt", "nope")).rejects.toThrow(
      "write access is not available",
    );
    await expect(workspace.mkdir("directory")).rejects.toThrow("write access is not available");
    await expect(workspace.rm("result.txt")).rejects.toThrow("write access is not available");
    await expect(workspace.chmod("result.txt", 0o600)).rejects.toThrow(
      "write access is not available",
    );
    await expect(workspace.symlink("target", "link")).rejects.toThrow(
      "write access is not available",
    );
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(fs.rm).not.toHaveBeenCalled();
    expect(fs.chmod).not.toHaveBeenCalled();
    expect(fs.symlink).not.toHaveBeenCalled();
  });

  it("creates parents and writes through a read-write capability", async () => {
    const fs = fakeFs();
    const workspace = new WorkspaceRuntimeCapability(fs, "/workspace", "read-write");
    await workspace.writeFile("nested/result.txt", "ok");
    expect(fs.mkdir).toHaveBeenCalledWith("/workspace/nested", { recursive: true });
    expect(fs.writeFile).toHaveBeenCalledWith("/workspace/nested/result.txt", "ok");
  });

  it("rejects files larger than the capability read ceiling before materializing them", async () => {
    const fs = fakeFs();
    vi.mocked(fs.stat).mockResolvedValue({ size: 5 } as never);
    const workspace = new WorkspaceRuntimeCapability(fs, "/workspace", "read", 4);
    await expect(workspace.readFile("large.txt")).rejects.toThrow("exceeds 4 bytes");
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it("reads a range of a file larger than the read ceiling, at most one call's bytes", async () => {
    const fs = fakeFs();
    vi.mocked(fs.stat).mockResolvedValue({ size: 10_000 } as never);
    const readFile = vi.mocked(fs.readFile as (path: string, options: object) => Promise<unknown>);
    readFile.mockImplementation(
      async (_path, options) =>
        new ReadableStream({
          start(controller) {
            const { byteLength } = options as { byteLength: number };
            controller.enqueue(new Uint8Array(byteLength - 10).fill(1));
            controller.enqueue(new Uint8Array(10).fill(2));
            controller.close();
          },
        }),
    );
    const workspace = new WorkspaceRuntimeCapability(fs, "/workspace", "read", 1024);

    const bytes = await workspace.readFileRange("large.bin", 5000, 4096);
    // The ceiling less room for the response's envelope.
    expect(bytes.byteLength).toBe(960);
    expect(bytes[949]).toBe(1);
    expect(bytes[950]).toBe(2);
    expect(readFile).toHaveBeenCalledWith("/workspace/large.bin", {
      byteOffset: 5000,
      byteLength: 960,
    });

    readFile.mockClear();
    await expect(workspace.readFileRange("large.bin", 0, 0)).resolves.toEqual(new Uint8Array());
    expect(readFile).not.toHaveBeenCalled();
    await expect(workspace.readFileRange("large.bin", -1, 10)).rejects.toThrow(RangeError);
    await expect(workspace.readFileRange("large.bin", 0, 1.5)).rejects.toThrow(RangeError);
    await expect(workspace.readFileRange("../escape.bin", 0, 10)).rejects.toThrow(
      "stay under /workspace",
    );
  });

  it("bounds directory materialization and returns dirent metadata without follow-up stats", async () => {
    const fs = fakeFs();
    vi.mocked(fs.readdir).mockResolvedValue([
      { name: "a", isFile: true, isDirectory: false, isSymbolicLink: false },
      { name: "b", isFile: false, isDirectory: true, isSymbolicLink: false },
      { name: "c", isFile: true, isDirectory: false, isSymbolicLink: false },
    ]);
    const workspace = new WorkspaceRuntimeCapability(fs, "/workspace", "read", 1024, 2);

    await expect(workspace.readdir(".")).rejects.toThrow("exceeds 2 entries");
    expect(fs.readdir).toHaveBeenCalledWith("/workspace", { limit: 3 });

    vi.mocked(fs.readdir).mockResolvedValueOnce([
      { name: "a", isFile: true, isDirectory: false, isSymbolicLink: false },
    ]);
    await expect(workspace.readdirWithFileTypes(".")).resolves.toEqual([
      { name: "a", isFile: true, isDirectory: false, isSymbolicLink: false },
    ]);
  });

  it("applies node writeFile parent and exclusive-create semantics", async () => {
    const fs = fakeFs();
    const workspace = new WorkspaceRuntimeCapability(fs, "/workspace", "read-write");
    const exists = Object.assign(new Error("exists"), { code: "EEXIST" });
    vi.mocked(fs.writeFile).mockRejectedValueOnce(exists);
    await expect(workspace.writeFileNode("existing.txt", "nope", { flag: "wx" })).rejects.toBe(
      exists,
    );
    expect(fs.writeFile).toHaveBeenCalledWith("/workspace/existing.txt", "nope", {
      exclusive: true,
    });

    const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
    vi.mocked(fs.lstat).mockImplementation(async (path) => {
      if (path === "/workspace/missing") throw missing;
      return { isSymbolicLink: false } as never;
    });
    await expect(workspace.writeFileNode("missing/file.txt", "nope")).rejects.toBe(missing);
  });

  it("preserves a relative symlink target after validating confinement", async () => {
    const fs = fakeFs();
    const workspace = new WorkspaceRuntimeCapability(fs, "/workspace", "read-write");
    await workspace.symlink("../target", "dir/link");
    expect(fs.symlink).toHaveBeenCalledWith("../target", "/workspace/dir/link");
  });

  it("rejects existing symlinks in the configured root and path", async () => {
    const fs = fakeFs();
    vi.mocked(fs.lstat).mockImplementation(async (path) =>
      path === "/workspace/link"
        ? ({ isSymbolicLink: true } as Awaited<ReturnType<WorkspaceRuntimeFilesystem["lstat"]>>)
        : ({ isSymbolicLink: false } as Awaited<ReturnType<WorkspaceRuntimeFilesystem["lstat"]>>),
    );
    const workspace = new WorkspaceRuntimeCapability(fs, "/workspace", "read-write");
    await expect(workspace.readFile("link/secret.txt")).rejects.toThrow(
      "cannot traverse symbolic link /workspace/link",
    );
    await expect(workspace.writeFile("link/result.txt", "nope")).rejects.toThrow(
      "cannot traverse symbolic link /workspace/link",
    );
  });

  it("removes a symlink itself, dangling or not, but not a path through one", async () => {
    const ws = new Workspace({ storage: new SQLiteTestStorage() });
    await ws.fs.mkdir("/workspace/real/sub", { recursive: true });
    await ws.fs.writeFile("/workspace/real/kept.txt", "kept");
    await ws.fs.symlink("missing.txt", "/workspace/dangling");
    await ws.fs.symlink("real", "/workspace/dirlink");
    const workspace = new WorkspaceRuntimeCapability(ws.fs, "/workspace", "read-write");

    await expect(workspace.rm("dirlink/kept.txt")).rejects.toThrow(
      "cannot traverse symbolic link /workspace/dirlink",
    );
    // A path that ends in "/", "." or ".." names a directory reached
    // through the link, not the link, even when it resolves to the link.
    for (const path of [
      "dirlink/",
      "dirlink/.",
      "dirlink//",
      "dirlink/./",
      "dirlink/sub/..",
      "dirlink/missing/..",
    ]) {
      await expect(workspace.rm(path, { recursive: true })).rejects.toThrow(
        "cannot traverse symbolic link /workspace/dirlink",
      );
      await expect(workspace.rm(path)).rejects.toThrow(
        "cannot traverse symbolic link /workspace/dirlink",
      );
    }
    expect((await ws.fs.lstat("/workspace/dirlink")).isSymbolicLink).toBe(true);
    await workspace.rm("dangling");
    await workspace.rm("dirlink", { recursive: true, force: true });

    expect((await ws.fs.readdir("/workspace")).map((entry) => entry.name)).toEqual(["real"]);
    expect(await ws.fs.readFile("/workspace/real/kept.txt", "utf8")).toBe("kept");
  });
});

describe("assertRuntimeValue", () => {
  it("accepts JSON-compatible values", () => {
    expect(() => assertRuntimeValue({ ok: true, values: [1, "two", null] })).not.toThrow();
  });

  it("rejects non-finite numbers, class instances, and cycles", () => {
    expect(() => assertRuntimeValue(Number.NaN)).toThrow("JSON-compatible");
    expect(() => assertRuntimeValue(new Date())).toThrow("plain objects");
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => assertRuntimeValue(cycle)).toThrow("cannot contain cycles");
  });
});
