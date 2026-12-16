// Test-only Worker for the WorkspaceStub disposal soak. Not deployed.
//
// Exposes a single DO (ComputerdContainer) that holds a Workspace backed
// by an in-process fake backend, plus a TestDriver WorkerEntrypoint
// that the vitest harness reaches via SELF / cloudflareTest exports.
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "computer-stub-soak",
    compatibilityDate: "2026-05-26",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./stub-soak-worker.ts",
    env: {
      CAPNWEB_TRACK_STUBS: bindings.text("1"),
      COMPUTERD: bindings.durableObject({
        worker: "computer-stub-soak",
        exportName: "ComputerdContainer",
      }),
    },
    exports: {
      ComputerdContainer: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
});
