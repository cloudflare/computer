# 10. Project Layout

> NOTE: This doc reflects the real monorepo layout. Packages marked
> **(planned)** are not yet implemented.

The workspace ships as a monorepo. Each published package lives under
`packages/`; runnable examples sit under `examples/`. The repo-root
`package.json` declares the workspaces glob:

```json
{
  "workspaces": ["packages/*", "examples/*"]
}
```

```
computer/
├── packages/
│   ├── computer/                       # @cloudflare/computer — DO-side wrapper, backends, proxy
│   ├── dofs/                           # @cloudflare/dofs — SQLite-backed VFS + sync
│   ├── rpc/                            # @cloudflare/computer-rpc — capnweb wire interface
│   ├── computerd/                      # @cloudflare/computerd — in-container daemon (binary)
│   ├── computer-computerd-linux-x64/   # private Docker image context for the linux-x64 binary
│   └── remote-exec/                    # @cloudflare/remote-exec — remote exec's in-container binary (Rust)
├── examples/                           # Runnable Worker examples (see below)
├── docs/                               # This documentation set
└── package.json                        # Workspace root (explicit package workspaces + examples/*)
```

### Folder rename history

Two renames have landed:

- `packages/workspace-rpc/` → `packages/rpc/` (folder only). The npm
  package is still `@cloudflare/computer-rpc`.
- `packages/workspace-fs/` → `packages/dofs/`, and the npm package
  was renamed `@cloudflare/computer-fs` → `@cloudflare/dofs`.

If you grep older history or other docs and find the old folder paths,
they refer to the same code under the new names.

## `packages/computer/` — `@cloudflare/computer`

The DO-side wrapper. Owns the `Workspace` class, re-exports
`WorkspaceFilesystem` from `@cloudflare/dofs`, exposes the public
`WorkspaceRuntime` surface, and routes execution across command and
module backends. It also ships the `WorkspaceProxy` used by clients
that talk to a workspace through an RPC stub.

```
packages/computer/
├── src/
│   ├── index.ts                     # Public entrypoint
│   ├── workspace.ts                 # Workspace wrapper
│   ├── runtime/                     # Public runtime router and capabilities
│   ├── shell.ts                     # Internal command-backend adapter
│   ├── backend.ts                   # Command backend interface
│   ├── backends/
│   │   ├── container/               # Cloudflare Container + computerd backend
│   │   ├── worker-shell/            # Dynamic Worker + just-bash shell backend
│   │   ├── codemode/                # Dynamic Worker ECMAScript module backend
│   │   └── test.ts                  # In-process test backend
│   ├── mounts/                      # Mount registry, indexer, R2Bucket and WorkerBundle
│   ├── remote-exec/                 # codemode:exec and ExecSandbox (@cloudflare/computer/remote-exec)
│   ├── vite/                        # computerBundle and remoteExec Vite plugins (@cloudflare/computer/vite)
│   ├── proxy.ts                     # WorkspaceProxy
│   ├── proxy-stub.ts                # Client-side stub plumbing
│   ├── stub.ts                      # DO stub helpers
│   ├── test-harness-worker.ts       # Worker entrypoint for the harness
│   └── test-harness/                # Integration test wiring
├── tests/                           # Workerd integration suites
├── test-harness/                    # Container and load harness
├── tsdown.config.ts                 # ESM and declaration build
├── tsconfig.json
├── tsconfig.build.json
└── package.json
```

The package builds ESM and declarations with tsdown. Public entrypoints include the root export, tools, Git, assets, artifacts, the Container, Worker shell, and codemode backends, and Cloudflare observability. The injected service is the separate `computerd` package, and shared wire types live in `@cloudflare/computer-rpc`.

## `packages/dofs/` — `@cloudflare/dofs`

SQLite-backed virtual filesystem. Holds the schema, sync primitives,
and the filesystem verbs that everything else builds on. See doc 04
for the surface, and docs 02–03 for sync semantics.

```
packages/dofs/
├── src/
│   ├── index.ts                     # Public entrypoint (`.` export)
│   ├── provider.ts                  # VFS provider
│   ├── path.ts                      # Canonicalization, parsing
│   ├── rev.ts                       # Revision / version helpers
│   ├── errors.ts                    # Typed errors
│   ├── storage.ts                   # SQLite storage layer
│   ├── types.ts                     # Shared VFS types
│   ├── testing.ts                   # `./testing` export
│   ├── testing-recording.ts         # Recording test harness
│   ├── gc.ts                        # Garbage collection helper
│   ├── fs/                          # fs verbs: readFile, writeFile, ls,
│   │                                #   find, grep, stat, rm, mkdir,
│   │                                #   readdir, symlink, readlink,
│   │                                #   watch, resolve, filesystem
│   ├── schema/                      # core schema + sync schema
│   └── sync/                        # manifests, changes, push, fetch,
│                                    #   apply, watermarks, blobs,
│                                    #   coalesce, ignore, invariant
├── tsconfig.json
├── tsconfig.build.json
└── package.json                     # exports: `.`, `./testing`
```

Exports resolve to `dist/index.js` and `dist/testing.js`.

## `packages/rpc/` — `@cloudflare/computer-rpc`

The capnweb wire interface that joins DO-side and container-side
processes. `WorkspaceRPC` is the union of the sync and shell
interfaces. Client and server stubs are published as separate
subpath exports, and the sync driver wires the VFS to the wire.

```
packages/rpc/
├── src/
│   ├── interface.ts                 # WorkspaceRPC = sync + shell
│   ├── client.ts                    # Client stub (`./client`)
│   ├── server.ts                    # Server stub (`./server`)
│   ├── sync-driver.ts               # Sync driver (`./driver`)
│   ├── wire.test.ts                 # Wire round-trip tests
│   └── index.ts                     # `.` export
├── tsconfig.json
├── tsconfig.build.json
└── package.json                     # exports: `.`, `./server`, `./client`, `./driver`
```

## `packages/computerd/` — `@cloudflare/computerd`

The in-container daemon. Built as a single-file native binary named
`computerd` that runs inside the sandbox container. It owns the FUSE
mount, the exec runner, and dials back to the DO over WebSocket via
the `rpc` package. (Replaces the historical `ws.js` injected script;
see doc 07.)


```
packages/computerd/
├── src/
│   ├── cli/
│   │   └── computerd.ts                   # CLI entry
│   ├── fuse/
│   │   ├── driver.ts                # VFS op table and mountFuse
│   │   ├── binding-ops.ts           # adapts the op table to fuse-napi
│   │   ├── passthrough.ts           # local-only paths (MOUNT_IGNORE)
│   │   ├── ignore.ts                # MOUNT_IGNORE matcher
│   │   ├── ignore-config.ts         # startup config and /__computerd/info
│   │   ├── options.ts               # mount options and init config
│   │   ├── backend.ts
│   │   ├── vfs.ts
│   │   └── index.ts
│   └── exec/
│       ├── runner.ts
│       ├── schema.ts
│       ├── types.ts
│       ├── log.ts
│       └── index.ts
├── vendor/
│   └── fuse-napi/                   # patched libfuse 3 binding; see PATCHES.md
├── scripts/
│   ├── build-bin.mjs                # SEA driver
│   └── sea/
│       └── bundle.mjs               # esbuild → SEA bundle
├── artifacts/
│   └── computerd/
│       └── computerd-linux-x64
├── tsdown.config.ts                 # → dist/cli/computerd.js
├── tsconfig.json
└── package.json
```

Build pipeline: tsdown bundles `src/cli/computerd.ts` into `dist/cli/computerd.js`;
`scripts/build-bin.mjs` together with `scripts/sea/bundle.mjs`
produces the Node SEA single-file binary at
`artifacts/computerd/computerd-linux-x64`.

## `packages/remote-exec/` — `@cloudflare/remote-exec`

`remote-exec`, the binary inside the container for
[remote exec](./20_remote_exec.md). A private package: it isn't
published to npm. Releases ship it as the
`cloudflare/computer-remote-exec` image and attach it to the
`@cloudflare/computer` GitHub release.

```
packages/remote-exec/
├── src/                             # the session, run, push and pull, process supervision
├── schema/exec.capnp                # the protocol; packages/computer/src/remote-exec/capnp is generated from it
├── tests/                           # .gitignore fixtures and golden messages shared with the TypeScript tests
├── build.sh                         # static musl builds → artifacts/remote-exec/
├── Dockerfile                       # the image, from those builds
├── dev/                             # a Linux container with Rust and capnp (dev/run.sh)
└── Cargo.toml
```

## Tools

Agent tools (`read`, `write`, `edit`, `ls`, `exec`, and optional
`publish`) ship from the package rather than a separate one, with one
entry point per agent library: `createAITools()` from
`@cloudflare/computer/tools/ai-sdk`, `createPiTools()` from
`@cloudflare/computer/tools/pi-ai`, and `createTanStackTools()` from
`@cloudflare/computer/tools/tanstack-ai`. The individual AI SDK
`create*Tool` functions come from `@cloudflare/computer/tools`. They live under
[`packages/computer/src/tools/`](../packages/computer/src/tools/):
`common/` holds each tool's schema, description, and executor with no
agent library in it, and `ai-sdk/`, `pi-ai/`, and `tanstack-ai/` wrap
those in each library's tool shape. See
[09. Tool Interface (Agents)](./09_tool_interface.md).

## Git

Git access ships through `workspace.git` on the main
`@cloudflare/computer` package rather than a separate package.
Both a typed JavaScript API and an argv-driven entry point are
available; the worker backend's shell isolate also exposes a
built-in `git` command that forwards to the same dispatcher.
See
[13. Git interface](./13_git_interface.md).

## Examples

Runnable examples live at the repo root, not inside any package:

```
examples/
├── container/                # computerd inside a Cloudflare Container
├── worker-shell/             # WorkerShellBackend (just-bash) example
├── codemode/                 # CodemodeBackend example
├── remote-exec/              # codemode:exec running commands in a container
├── think/                    # @cloudflare/think chat integration
├── think-compare-runtimes/   # container vs worker runtime comparison UI
├── tutorial/                 # step-by-step pandoc PDF agent
├── artifacts/                # publish a workspace to Cloudflare Artifacts
└── assets/                   # Workers AI image → shareable R2 link
```

The root `package.json` includes `examples/*` in its workspaces glob
so each example can declare its own dependencies and scripts.

## Testing

- **Unit tests live next to source.** Packages follow the `foo.ts` + `foo.test.ts` convention.
- **Workerd integration tests** for WorkerShellBackend, Workspace RPC, and `workspace.runtime` live in `packages/computer/tests/`, each with its own Vitest configuration and `cloudflare.<name>.config.ts`.
- **Container and load harness tests** live in `packages/computer/test-harness/`:
  - `end-to-end.test.ts` — DO ↔ container round-trip
  - `shell.test.ts` — shell surface against a real backend
  - `load.bench.ts` — load / soak benchmark
  - `run-harness.sh` — driver script
  - `vitest.config.harness.ts` — bespoke vitest config for the harness

## Tooling

- **TypeScript.** Each package has its own `tsconfig.json` — there
  is no shared root config. Per-package `tsconfig.build.json` files
  extend `./tsconfig.json` to configure the build output.
- **oxlint.** Lints JS and TypeScript, configured in `.oxlintrc.json`
  at the repo root. Rules are listed one by one: the Biome
  recommended set the repo used before, plus every other oxlint
  correctness, suspicious and perf rule the tree passes. Warnings
  fail the run. Some rules are type-aware and run through
  `oxlint-tsgolint`, so run `npm run build` first for accurate
  results across packages.
- **oxfmt.** Formats JS, TypeScript and JSON, configured in
  `.oxfmtrc.json` at the repo root. Markdown, YAML, HTML and CSS are
  left alone. No ESLint, no Prettier.
- **tsdown.** Builds every package: the Workspace package's ESM entrypoints and declarations, `@cloudflare/dofs` and `@cloudflare/computer-rpc`, and the `computerd` CLI. Relative imports resolve under `moduleResolution: "bundler"`.
- **esbuild.** Used by `packages/computerd/scripts/sea/bundle.mjs` to produce the single-file `computerd` SEA bundle.
- **vitest.** Drives unit tests in every package. `computerd` additionally
  uses `node --experimental-strip-types --test` for some scripts
  given its native-binary nature.
