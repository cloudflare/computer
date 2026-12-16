// Workerd-backed runner for the WorkspaceStub disposal soak.
//
// Mirrors vitest.config.proxy.ts but points at the stub-soak
// Worker config + test files. Runs separately from the default node
// vitest project (which can't construct WorkerEntrypoints).

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: "./tests/cloudflare.stub-soak.config.ts",
    }),
  ],
  test: {
    globals: true,
    include: ["tests/stub-soak.test.ts"],
  },
});
