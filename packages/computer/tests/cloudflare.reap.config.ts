// Test-only Worker for the reaping end-to-end tests. Not deployed.
//
// ReapHost holds a real Workspace; ReapPeer serves a dofs store through
// the rpc package's sync server. Both are SQLite-backed Durable Objects.
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "computer-reap",
    compatibilityDate: "2026-05-26",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./reap-worker.ts",
    env: {
      HOST: bindings.durableObject({
        worker: "computer-reap",
        exportName: "ReapHost",
      }),
      PEER: bindings.durableObject({
        worker: "computer-reap",
        exportName: "ReapPeer",
      }),
    },
    exports: {
      ReapHost: exports.durableObject({
        storage: "sqlite",
      }),
      ReapPeer: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
});
