// Example: a Vite-built Worker + Durable Object whose Workspace mounts
// a directory from the project, src/skills, through computerBundle()
// and WorkerBundle. The shell is just-bash in a Dynamic Worker, the
// same as examples/worker-shell.
//
// There is no find_additional_modules rule here: @cloudflare/vite-plugin
// ignores it. The files reach the Worker as code instead, through the
// `computer:bundle/src/skills` import in src/index.ts.
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "computer-vite-bundle-example",
    compatibilityDate: "2026-05-26",
    compatibilityFlags: ["nodejs_compat", "experimental"],
    entrypoint: "src/index.ts",
    env: {
      Agent: bindings.durableObject({
        worker: "computer-vite-bundle-example",
        exportName: "Agent",
      }),
      // Worker Loader binding. The WorkerShellBackend calls env.LOADER to
      // mint the Dynamic Worker that runs each shell command.
      LOADER: bindings.workerLoader(),
    },
    exports: {
      Agent: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
});
