import { SQLiteTestStorage } from "@cloudflare/dofs/testing";
import { validateToolCall } from "@earendil-works/pi-ai";
import { makeStrictJsonSchema } from "@earendil-works/pi-ai/api/constrained-sampling";
import { describe, expect, it } from "vitest";
import type { WorkspaceBackendInfo } from "../../runtime/runtime";
import { Workspace } from "../../workspace";
import { createPiTools, type PiJSONSchema } from "./index";

function makeWorkspace(): Workspace {
  return new Workspace({ storage: new SQLiteTestStorage(), now: () => 1_700_000_000_000 });
}

// Stands in for registered backends, so the tests can shape what the
// exec tool sees without running one.
function fakeBackends(workspace: Workspace, backends: WorkspaceBackendInfo[]): void {
  (workspace.runtime as unknown as Record<string, unknown>).backends = () => backends;
}

function declaration(tools: ReturnType<typeof createPiTools>, name: string) {
  const tool = tools.tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`no ${name} tool`);
  return tool;
}

describe("createPiTools declarations", () => {
  it("declares the default tool set with object parameter schemas", () => {
    const tools = createPiTools({ workspace: makeWorkspace() });

    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
      "delete",
      "edit",
      "find",
      "grep",
      "ls",
      "read",
      "write",
    ]);
    for (const tool of tools.tools) {
      expect(tool.parameters.type).toBe("object");
      expect(tool.description.length).toBeGreaterThan(0);
    }
  });

  it("omits mutating tools when readonly", () => {
    const tools = createPiTools({ workspace: makeWorkspace(), readonly: true });

    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(["find", "grep", "ls", "read"]);
  });

  it("names a backend on every exec call when there are several", () => {
    const workspace = makeWorkspace();
    fakeBackends(workspace, [
      { id: "worker-shell", callable: false, description: "Fast worker shell." },
      { id: "container-shell", callable: false, description: "Full Linux container." },
    ]);
    const tools = createPiTools({ workspace });

    const exec = declaration(tools, "exec");
    expect(exec.description).toContain("Fast worker shell.");
    expect(exec.description).toContain("Full Linux container.");
    const backend = exec.parameters.properties?.backend as { enum?: string[] };
    expect(backend.enum).toEqual(["worker-shell", "container-shell"]);
    expect(exec.parameters.required).toContain("backend");
  });

  it("offers only the backends `exec` lists, with no backend argument for one", () => {
    const workspace = makeWorkspace();
    fakeBackends(workspace, [
      { id: "worker-shell", callable: false, description: "Fast worker shell." },
      { id: "container-shell", callable: false, description: "Full Linux container." },
    ]);
    const tools = createPiTools({
      workspace,
      exec: { backends: { "worker-shell": { description: "Use for quick checks." } } },
    });

    const exec = declaration(tools, "exec");
    expect(exec.description).toContain("Use for quick checks.");
    expect(exec.description).not.toContain("Full Linux container.");
    expect(exec.parameters.properties).not.toHaveProperty("backend");
    expect(exec.parameters.properties).not.toHaveProperty("input");
  });

  it("offers every backend when `exec` lists none", () => {
    const workspace = makeWorkspace();
    fakeBackends(workspace, [
      { id: "worker-shell", callable: false },
      { id: "container-shell", callable: false },
    ]);

    for (const exec of [{ backends: undefined }, { metadata: { conversation: "c1" } }]) {
      const tools = createPiTools({ workspace, exec });
      const backend = declaration(tools, "exec").parameters.properties?.backend as {
        enum?: string[];
      };
      expect(backend.enum).toEqual(["worker-shell", "container-shell"]);
    }
  });

  it("rejects `exec: {}` and a backend map from before `exec.backends`", () => {
    const workspace = makeWorkspace();
    fakeBackends(workspace, [{ id: "worker-shell", callable: false }]);
    const oldMap = { "worker-shell": {} } as never;

    expect(() => createPiTools({ workspace, exec: {} })).toThrow(/exec: \{ backends: \{\} \}/);
    expect(() => createPiTools({ workspace, exec: oldMap })).toThrow(/under `exec.backends`/);
  });

  it("keeps exec in a read-only set on the backends that only read", async () => {
    const ran: Array<{ backend?: string; output?: unknown }> = [];
    const workspace = makeWorkspace();
    (workspace.runtime as unknown as Record<string, unknown>).exec = async (
      _command: string,
      options: { backend?: string; output?: unknown },
    ) => {
      ran.push({ backend: options.backend, output: options.output });
      return { result: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
    };
    fakeBackends(workspace, [
      { id: "codemode-readonly", protocol: "module", callable: true, access: "read" },
      { id: "codemode", protocol: "module", callable: true, access: "read-write" },
      { id: "sh", protocol: "command", callable: false },
    ]);
    const names = (exec?: { backends: Record<string, object> }) =>
      createPiTools({ workspace, readonly: true, exec }).tools.map((tool) => tool.name);

    expect(names()).toEqual(["read", "ls", "find", "grep", "exec"]);
    const tools = createPiTools({ workspace, readonly: true });
    expect(declaration(tools, "exec").parameters.properties).not.toHaveProperty("backend");
    await tools.execute({ id: "1", name: "exec", arguments: { command: "export default 1" } });
    // The runtime would save long output from the host, past the
    // backend's guard, so a read-only set saves none.
    expect(ran).toEqual([{ backend: "codemode-readonly", output: false }]);
    expect(names({ backends: { "codemode-readonly": {} } })).toContain("exec");
    expect(names({ backends: { codemode: {}, sh: {} } })).not.toContain("exec");
  });

  it("keeps a read-only set's exec, without detach, when no backend it keeps can detach", () => {
    const workspace = makeWorkspace();
    (workspace.runtime as unknown as Record<string, unknown>).pending = async () => [];
    (workspace.runtime as unknown as Record<string, unknown>).detachExec = async () => true;
    fakeBackends(workspace, [
      { id: "codemode-readonly", protocol: "module", callable: true, access: "read" },
      { id: "codemode", protocol: "module", callable: true, detachable: true },
    ]);

    const tools = createPiTools({ workspace, readonly: true, exec: { detach: true } });

    expect(declaration(tools, "exec").description).not.toContain("comes back early");
  });

  it("doesn't count a backend it left out because of its name", () => {
    const workspace = makeWorkspace();
    (workspace.runtime as unknown as Record<string, unknown>).pending = async () => [];
    (workspace.runtime as unknown as Record<string, unknown>).detachExec = async () => true;
    fakeBackends(workspace, [
      { id: "codemode-readonly", protocol: "module", callable: true, access: "read" },
      { id: "constructor", protocol: "module", callable: true, detachable: true },
    ]);

    expect(() =>
      createPiTools({ workspace, readonly: true, exec: { detach: true } }),
    ).not.toThrow();
  });

  it("leaves exec out for `exec: { backends: {} }` and for a read-only set", () => {
    const workspace = makeWorkspace();
    fakeBackends(workspace, [{ id: "worker-shell", callable: false }]);

    expect(
      createPiTools({ workspace, exec: { backends: {} } }).tools.map((t) => t.name),
    ).not.toContain("exec");
    expect(createPiTools({ workspace, readonly: true }).tools.map((t) => t.name)).not.toContain(
      "exec",
    );
  });

  it("emits required fields without a $schema key and keeps defaults optional", () => {
    const tools = createPiTools({ workspace: makeWorkspace() });

    const write = declaration(tools, "write");
    expect(write.parameters.$schema).toBeUndefined();
    expect(write.parameters.required?.sort()).toEqual(["content", "path"]);

    // `find.path` carries a Zod default, so the model may omit it.
    const find = declaration(tools, "find");
    expect(find.parameters.required).toEqual(["pattern"]);
    const path = find.parameters.properties?.path as { default?: string } | undefined;
    expect(path?.default).toBe("/workspace");
  });
});

describe("createPiTools constrained sampling", () => {
  it("requests provider-side strict schemas for the fussy tools only", () => {
    const tools = createPiTools({ workspace: makeWorkspace() });

    // `edit` and `write` carry long verbatim strings a model can mangle.
    expect(declaration(tools, "edit").constrainedSampling).toEqual({
      type: "json_schema",
      strict: "prefer",
    });
    expect(declaration(tools, "write").constrainedSampling).toEqual({
      type: "json_schema",
      strict: "prefer",
    });
    // A plain listing has nothing worth constraining.
    expect(declaration(tools, "ls").constrainedSampling).toBeUndefined();
  });

  it("sends open schemas that pi validates and makes strict itself", () => {
    const tools = createPiTools({ workspace: makeWorkspace() });
    const read = declaration(tools, "read");
    const call = (args: Record<string, unknown>) => ({
      type: "toolCall" as const,
      id: "1",
      name: "read",
      arguments: args,
    });

    // A provider that falls back to ordinary tool calling may leave the
    // optional fields out; pi's own validator must accept that.
    expect(read.parameters.required).toEqual(["path"]);
    expect(validateToolCall(tools.tools as never, call({ path: "/w/a.txt" }))).toEqual({
      path: "/w/a.txt",
    });
    // Under strict sampling pi closes the schema and lets the optional
    // fields be null.
    const strict = makeStrictJsonSchema(read.parameters as never) as PiJSONSchema;
    expect(strict.additionalProperties).toBe(false);
    expect(strict.required?.sort()).toEqual(["byteOffset", "limit", "offset", "path"]);
  });

  it("escalates to require or opts out when asked", () => {
    const required = createPiTools({
      workspace: makeWorkspace(),
      constrainedSampling: "require",
    });
    expect(declaration(required, "edit").constrainedSampling).toEqual({
      type: "json_schema",
      strict: "require",
    });

    const off = createPiTools({ workspace: makeWorkspace(), constrainedSampling: false });
    expect(declaration(off, "edit").constrainedSampling).toBeUndefined();
    expect(declaration(off, "read").parameters.required).toEqual(["path"]);
  });

  it("accepts a strict-mode call that fills optional fields with null", async () => {
    const workspace = makeWorkspace();
    const tools = createPiTools({ workspace });

    await tools.execute({
      id: "1",
      name: "write",
      arguments: { path: "/w/a.txt", content: "hi\n" },
    });
    // A provider enforcing the closed schema sends every property.
    const result = await tools.execute({
      id: "2",
      name: "read",
      arguments: { path: "/w/a.txt", offset: null, byteOffset: null, limit: null },
    });

    expect(result.isError).toBe(false);
    expect(result.content).toEqual([{ type: "text", text: "hi" }]);
  });
});

describe("createPiTools execution", () => {
  it("runs a tool call and returns text content for a complete read", async () => {
    const workspace = makeWorkspace();
    const tools = createPiTools({ workspace });

    await tools.execute({
      id: "1",
      name: "write",
      arguments: { path: "/w/a.txt", content: "hi\n" },
    });
    const result = await tools.execute({ id: "2", name: "read", arguments: { path: "/w/a.txt" } });

    expect(result.isError).toBe(false);
    expect(result.content).toEqual([{ type: "text", text: "hi" }]);
  });

  it("returns structured results as JSON text", async () => {
    const workspace = makeWorkspace();
    const tools = createPiTools({ workspace });

    await tools.execute({ id: "1", name: "write", arguments: { path: "/w/a.txt", content: "x" } });
    const result = await tools.execute({ id: "2", name: "ls", arguments: { path: "/w" } });

    expect(result.isError).toBe(false);
    const parsed = JSON.parse((result.content[0] as { text: string }).text);
    expect(parsed.count).toBe(1);
    expect(parsed.entries[0].name).toBe("a.txt");
  });

  it("starts exec with the metadata the caller passes for the call", async () => {
    const workspace = makeWorkspace();
    const metadata: unknown[] = [];
    (workspace.runtime as unknown as Record<string, unknown>).exec = async (
      _command: string,
      options: { metadata?: unknown },
    ) => {
      metadata.push(options.metadata);
      return { result: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
    };
    fakeBackends(workspace, [{ id: "sh", protocol: "command", callable: false }]);
    const tools = createPiTools({
      workspace,
      exec: { backends: { sh: {} }, metadata: ({ toolCallId }) => ({ toolCall: toolCallId }) },
    });

    await tools.execute({ id: "1", name: "exec", arguments: { command: "true" } });
    await tools.execute(
      { id: "2", name: "exec", arguments: { command: "true" } },
      { metadata: { conversation: "c1" } },
    );

    expect(metadata).toEqual([{ toolCall: "1" }, { conversation: "c1" }]);
  });

  it("returns the tool's own output as details", async () => {
    const workspace = makeWorkspace();
    (workspace.runtime as unknown as Record<string, unknown>).exec = async () => ({
      result: async () => ({ exitCode: 2, stdout: "out", stderr: "err" }),
    });
    fakeBackends(workspace, [{ id: "sh", callable: false }]);
    const tools = createPiTools({ workspace, exec: { backends: { sh: {} } } });

    await tools.execute({ id: "1", name: "write", arguments: { path: "/w/a.txt", content: "x" } });
    const ls = await tools.execute({ id: "2", name: "ls", arguments: { path: "/w" } });
    const exec = await tools.execute({ id: "3", name: "exec", arguments: { command: "make" } });
    const missing = await tools.execute({
      id: "4",
      name: "read",
      arguments: { path: "/w/missing.txt" },
    });

    expect(ls.details).toEqual(JSON.parse((ls.content[0] as { text: string }).text));
    expect(exec.details).toEqual({
      command: "make",
      cwd: null,
      backend: "sh",
      exitCode: 2,
      stdout: "out",
      stderr: "err",
    });
    expect(missing).toMatchObject({ isError: true, details: { error: expect.any(String) } });
  });

  it("leaves details off a result that fails validation", async () => {
    const tools = createPiTools({ workspace: makeWorkspace() });

    const result = await tools.execute({ id: "1", name: "read", arguments: { path: 42 } });

    expect(result).not.toHaveProperty("details");
  });

  it("marks a missing file as an error result", async () => {
    const tools = createPiTools({ workspace: makeWorkspace() });

    const result = await tools.execute({
      id: "1",
      name: "read",
      arguments: { path: "/w/missing.txt" },
    });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("missing.txt");
  });

  it("rejects invalid arguments as a retryable error rather than throwing", async () => {
    const tools = createPiTools({ workspace: makeWorkspace() });

    const result = await tools.execute({ id: "1", name: "read", arguments: { path: 42 } });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("Invalid arguments for read");
  });

  it("reports an unknown tool name with the available names", async () => {
    const tools = createPiTools({ workspace: makeWorkspace() });

    const result = await tools.execute({ id: "1", name: "nope", arguments: {} });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('Unknown tool "nope"');
  });

  it("hands exec an input object, and treats a null input as absent", async () => {
    const seen: Array<{ input: unknown }> = [];
    const workspace = makeWorkspace();
    (workspace.runtime as unknown as Record<string, unknown>).exec = async (
      _command: string,
      options: { input?: unknown },
    ) => {
      seen.push({ input: options.input });
      return { result: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
    };
    fakeBackends(workspace, [{ id: "js", callable: true, description: "callable" }]);
    const tools = createPiTools({ workspace });

    const exec = declaration(tools, "exec");
    const input = exec.parameters.properties?.input as { type?: string } | undefined;
    expect(input?.type).toBe("object");
    await tools.execute({ id: "1", name: "exec", arguments: { command: "a", input: { n: [1] } } });
    await tools.execute({ id: "2", name: "exec", arguments: { command: "b", input: null } });
    const array = await tools.execute({
      id: "3",
      name: "exec",
      arguments: { command: "c", input: [1, 2] },
    });

    expect(seen).toEqual([{ input: { n: [1] } }, { input: undefined }]);
    expect(array.isError).toBe(true);
  });

  it("parses an input object sent as JSON text", async () => {
    const seen: unknown[] = [];
    const workspace = makeWorkspace();
    (workspace.runtime as unknown as Record<string, unknown>).exec = async (
      _command: string,
      options: { input?: unknown },
    ) => {
      seen.push(options.input);
      return { result: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
    };
    fakeBackends(workspace, [{ id: "js", callable: true, description: "callable" }]);
    const tools = createPiTools({ workspace });

    const text = await tools.execute({
      id: "1",
      name: "exec",
      arguments: { command: "a", input: ' {"dir": "/workspace"}' },
    });
    const array = await tools.execute({
      id: "2",
      name: "exec",
      arguments: { command: "b", input: "[1]" },
    });
    const broken = await tools.execute({
      id: "3",
      name: "exec",
      arguments: { command: "c", input: "{dir:" },
    });

    expect(text.isError).toBe(false);
    expect(seen).toEqual([{ dir: "/workspace" }]);
    expect(array.isError).toBe(true);
    expect(broken.isError).toBe(true);
  });

  it("cuts exec output by the limits `exec: { output }` sets", async () => {
    const seen: unknown[] = [];
    const workspace = makeWorkspace();
    (workspace.runtime as unknown as Record<string, unknown>).exec = async (
      _command: string,
      options: { output?: unknown },
    ) => {
      seen.push(options.output);
      return { result: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
    };
    fakeBackends(workspace, [{ id: "sh", callable: false }]);
    const tools = createPiTools({
      workspace,
      exec: { backends: { sh: {} }, output: { maxLines: 200, maxBytes: 4096 } },
    });

    expect(declaration(tools, "exec").description).toContain("last 200 lines or 4.0KB");
    await tools.execute({ id: "1", name: "exec", arguments: { command: "ls" } });
    expect(seen).toEqual([{ maxLines: 200, maxBytes: 4096 }]);
  });

  it("applies a schema default when the model omits the field", async () => {
    const workspace = makeWorkspace();
    const tools = createPiTools({ workspace });

    await tools.execute({
      id: "1",
      name: "write",
      arguments: { path: "/workspace/found.ts", content: "export {};" },
    });
    const result = await tools.execute({
      id: "2",
      name: "find",
      arguments: { pattern: "**/*.ts" },
    });

    const parsed = JSON.parse((result.content[0] as { text: string }).text);
    expect(parsed.path).toBe("/workspace");
    expect(parsed.entries.map((entry: { path: string }) => entry.path)).toContain(
      "/workspace/found.ts",
    );
  });

  it("reports a failed publish as an error result", async () => {
    const workspace = new Workspace({
      storage: new SQLiteTestStorage(),
      assets: {
        share: async () => {
          throw new Error("bucket unavailable");
        },
      } as never,
    });
    const tools = createPiTools({ workspace });

    const result = await tools.execute({
      id: "1",
      name: "publish",
      arguments: { path: "/workspace/out.png" },
    });

    expect(result).toMatchObject({
      content: [{ type: "text", text: "bucket unavailable" }],
      isError: true,
    });
  });

  it("returns an image read as a base64 image block", async () => {
    const workspace = makeWorkspace();
    const tools = createPiTools({ workspace });
    // A one-pixel PNG, written through the filesystem so the read tool
    // classifies it by extension and captures its bytes.
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52,
    ]);
    await workspace.fs.mkdir("/workspace", { recursive: true });
    await workspace.fs.writeFile("/workspace/pixel.png", png);

    const result = await tools.execute({
      id: "1",
      name: "read",
      arguments: { path: "/workspace/pixel.png" },
    });

    expect(result.isError).toBe(false);
    expect(result.content[0]).toMatchObject({ type: "text" });
    expect(result.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(result).not.toHaveProperty("details");
  });
});
