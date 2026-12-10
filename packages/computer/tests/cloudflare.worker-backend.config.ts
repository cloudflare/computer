// Test-only Worker for the WorkerShellBackend integration tests. Not
// deployed. Wires:
//
//   - HOST  — a host Durable Object that owns a Workspace whose
//     only backend is a WorkerShellBackend dialing through env.LOADER.
//   - LOADER — the Worker Loader binding the backend hands to
//     env.LOADER.get(...). Miniflare implements the loader; the
//     loaded Worker is the bundled ShellWorker the workspace
//     package ships at SHELL_MODULES (entry + code-split chunks).
//
// The default export is a thin WorkerEntrypoint that the test
// driver pokes through SELF.fetch — it owns no logic, it just
// routes by URL into the DO so each case can spin up a fresh
// workspace id without rebuilding the worker.
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "computer-worker-backend-tests",
    compatibilityDate: "2026-05-26",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./worker-backend-worker.ts",
    env: {
      HOST: bindings.durableObject({
        worker: "computer-worker-backend-tests",
        exportName: "HostDO",
      }),
      LOADER: bindings.workerLoader(),
    },
    exports: {
      HostDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
});
