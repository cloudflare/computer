// Test-only Worker for the codemode script runner tests. Not deployed.
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "workspace-script-runner-tests",
    compatibilityDate: "2026-06-23",
    compatibilityFlags: ["nodejs_compat", "experimental"],
    entrypoint: "./script-runner-worker.ts",
    env: {
      HOST: bindings.durableObject({
        worker: "workspace-script-runner-tests",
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
