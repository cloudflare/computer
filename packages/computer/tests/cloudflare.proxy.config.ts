// Test-only Worker for the WorkspaceProxy unit tests. Not deployed.
// Mounts the real WorkspaceProxy entrypoint via ctx.exports and a
// TestStorageDO that answers /ws with a marker so we can verify
// routing landed.
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "computer-proxy-tests",
    compatibilityDate: "2026-05-26",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./proxy-worker.ts",
    env: {
      COMPUTERD: bindings.durableObject({
        worker: "computer-proxy-tests",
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
