// Workerd-backed runner for the reaping end-to-end tests: a real
// Workspace in a SQLite-backed Durable Object, driven over RPC.

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: "./tests/cloudflare.reap.config.ts",
    }),
  ],
  test: {
    globals: true,
    include: ["tests/reap.test.ts"],
    testTimeout: 120_000,
  },
});
