// Workerd-backed runner for the large clone test: a real Workspace in a
// SQLite-backed Durable Object clones a repository holding a 256 MiB
// file from a Git server running in Node, as the Worker's outbound
// service.
//
// Local workerd enforces no memory limit, so the test measures instead:
// the outbound service also reports the workerd process's peak resident
// memory, read from /proc, and the test bounds how much the clone grew
// it. The measurement needs Linux.

import { resolve } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

import { largeGitServer } from "./tests/utilities/large-git-server";

export default defineConfig({
  resolve: {
    alias: {
      // Match the package build: isomorphic-git's pako and sha.js
      // imports are replaced with the node:zlib and node:crypto shims.
      pako: resolve(__dirname, "src/git/pako-zlib-shim.ts"),
      "sha.js/sha1.js": resolve(__dirname, "src/git/sha1-crypto-shim.ts"),
    },
  },
  plugins: [
    cloudflareTest({
      config: "./tests/cloudflare.git-clone.config.ts",
      miniflare: {
        outboundService: { node: largeGitServer },
      },
    }),
  ],
  test: {
    globals: true,
    include: ["tests/git-clone.test.ts"],
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
