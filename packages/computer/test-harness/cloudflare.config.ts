// Test-only Worker for the docker harness. Not deployed.
// The Workspace facade runs inside this Worker; the computerd
// container is a sibling process the harness boots in
// globalSetup, addressable from the Worker via the URL the
// setup writes into a per-test binding. The DO gives each
// test a fresh ctx.storage to hand to Workspace as its local
// store.
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "computer-harness",
    compatibilityDate: "2025-05-01",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "../src/test-harness-worker.ts",
    env: {
      TEST_DO: bindings.durableObject({
        worker: "computer-harness",
        exportName: "TestStorageDO",
      }),
    },
    exports: {
      TestStorageDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
});
