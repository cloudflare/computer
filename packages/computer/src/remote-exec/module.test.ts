import { describe, expect, it } from "vitest";

import { codemodeModuleDefinition } from "../runtime/codemode-module";
import type { WorkspaceModuleCallContext, WorkspaceRuntimeValue } from "../runtime/types";
import type { SyncFs } from "./fs";
import { createExecModule } from "./module";

describe("codemode:exec", () => {
  it("gives up on a start still waiting for its container when its call is aborted", async () => {
    const definition = codemodeModuleDefinition(
      createExecModule({
        // A container that never comes up, such as one stuck starting.
        target: () => new Promise(() => undefined),
        fs: () => ({}) as SyncFs,
      }),
    );
    if (definition === undefined) throw new Error("not a codemode module");
    const controller = new AbortController();
    const context = {
      signal: controller.signal,
      deadline: Date.now() + 60_000,
      access: "read-write",
      callId: "run:1",
      resolvePath: async (path: string) => path,
      interrupt: async () => Promise.reject(new Error("no")),
    } as unknown as WorkspaceModuleCallContext;
    const exec = definition.functions.exec as (
      args: WorkspaceRuntimeValue[],
      context: WorkspaceModuleCallContext,
    ) => Promise<unknown>;

    const starting = exec([["true"], null], context);
    setTimeout(() => controller.abort(new Error("cancelled")), 50);
    await expect(starting).rejects.toMatchObject({ name: "AbortError" });
  });
});
