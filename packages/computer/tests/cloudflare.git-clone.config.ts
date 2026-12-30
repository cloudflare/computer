// Test-only Worker for the large clone test. Not deployed.
//
// CloneHost holds a real Workspace with git configured, in a
// SQLite-backed Durable Object.
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "computer-git-clone",
    compatibilityDate: "2026-05-26",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./git-clone-worker.ts",
    env: {
      HOST: bindings.durableObject({
        worker: "computer-git-clone",
        exportName: "CloneHost",
      }),
    },
    exports: {
      CloneHost: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
});
