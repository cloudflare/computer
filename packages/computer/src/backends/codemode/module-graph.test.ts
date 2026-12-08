import { describe, expect, it } from "vitest";

import type { WorkspaceRuntimeCapability } from "../../runtime/capability";
import { createCodemodeModule } from "../../runtime/codemode-module";
import { buildModuleGraph, parseModules } from "./module-graph";

// Only the entry's directory is looked up, since the entry imports nothing from the workspace.
const capability = {
  resolveConfined: async (path: string) => path,
} as unknown as WorkspaceRuntimeCapability;

async function hostModuleSource(options: {
  names: readonly string[];
  objects?: ReadonlyMap<string, readonly object[]>;
}) {
  const graph = await buildModuleGraph({
    source: "export default async () => null;",
    cwd: "/workspace",
    capability,
    configuredModules: {},
    hostModules: new Map([["codemode:x", options.names]]),
    ...(options.objects === undefined
      ? {}
      : { hostObjects: new Map([["codemode:x", options.objects]]) }),
    nodeModules: false,
    maxSourceBytes: 1024 * 1024,
    maxCapabilityBytes: 1024,
  });
  return (graph.modules["__modules__/codemode:x"] as { js: string }).js;
}

describe("parseModules", () => {
  it("names a codemode module's exported objects in its default description", () => {
    const tools = createCodemodeModule();
    const Server = tools.define("Server", () => ({ ping: async () => null }));
    const module = tools.module({ github: Server({}), help: async () => null });
    expect(parseModules({ "codemode:tools": module }).description).toContain(
      "- `codemode:tools`: exports `github` (an object), `help`.",
    );
  });
});

describe("buildModuleGraph host modules", () => {
  it("generates a module of functions exactly as before", async () => {
    expect(await hostModuleSource({ names: ["a", "delete"] })).toBe(
      `
    import { call } from "../workspace-capabilities.js";
    const fn0 = (...args) => call("host/codemode:x", "a", args);
const fn1 = (...args) => call("host/codemode:x", "delete", args);
    export { fn0 as a, fn1 as delete };
  `,
    );
  });

  it("builds each exported object from its descriptors, without a host call", async () => {
    const descriptors = [{ ref: "codemode:x#export-github:0", kind: "Server", fields: { n: 1 } }];
    const source = await hostModuleSource({
      names: ["help", "github"],
      objects: new Map([["github", descriptors]]),
    });
    expect(source).toContain('import { call, objectFrom } from "../workspace-capabilities.js";');
    expect(source).toContain(
      `const fn1 = objectFrom(JSON.parse(${JSON.stringify(JSON.stringify(descriptors))}));`,
    );
    expect(source).toContain("export { fn0 as help, fn1 as github };");
  });
});
