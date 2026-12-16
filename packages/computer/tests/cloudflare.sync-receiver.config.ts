// Test-only Worker for the rpc push receiver in a Durable Object. Not
// deployed.
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "computer-sync-receiver",
    compatibilityDate: "2026-05-26",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./sync-receiver-worker.ts",
    env: {
      RECEIVER: bindings.durableObject({
        worker: "computer-sync-receiver",
        exportName: "Receiver",
      }),
    },
    exports: {
      Receiver: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
});
