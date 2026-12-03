// Test-only Worker for the workerd-backed test runs. Not deployed.
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "dofs-tests",
    compatibilityDate: "2026-05-26",
    entrypoint: "./worker.ts",
    env: {
      TestStorage: bindings.durableObject({
        worker: "dofs-tests",
        exportName: "TestStorage",
      }),
    },
    exports: {
      TestStorage: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
});
