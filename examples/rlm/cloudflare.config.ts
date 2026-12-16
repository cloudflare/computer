import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "computer-rlm-example",
    compatibilityDate: "2026-06-04",
    compatibilityFlags: ["nodejs_compat", "experimental"],
    entrypoint: "worker/index.ts",
    observability: { enabled: true },
    assets: { notFoundHandling: "single-page-application" },
    env: {
      DirectAgent: bindings.durableObject({
        worker: "computer-rlm-example",
        exportName: "DirectAgent",
      }),
      ExecutorAgent: bindings.durableObject({
        worker: "computer-rlm-example",
        exportName: "ExecutorAgent",
      }),
      RlmAgent: bindings.durableObject({
        worker: "computer-rlm-example",
        exportName: "RlmAgent",
      }),
      AI: bindings.ai({}),
      LOADER: bindings.workerLoader(),
    },
    exports: {
      DirectAgent: exports.durableObject({ storage: "sqlite" }),
      ExecutorAgent: exports.durableObject({ storage: "sqlite" }),
      RlmAgent: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
