# Agent guidelines

## Read these first

- [`COLLABORATORS.md`](COLLABORATORS.md) — setup, checks, tests, and
  commit, pull request and changeset conventions. The canonical source
  for the day-to-day workflow.
- [`docs/08_capnweb_interface.md`](docs/08_capnweb_interface.md) —
  the RPC contract between the Durable Object and `computerd`. Required
  reading before touching `packages/rpc` or `packages/computer`.
- Each package's own `README.md` — implementation status and
  package-specific notes.

## Skills

In-repo skills live under [`.agents/skills/`](.agents/skills/). Load
the file directly when the trigger applies:

| Skill | Load when |
|---|---|
| [`prose`](.agents/skills/prose/SKILL.md) | Writing code comments, commit messages, READMEs, or documentation. |
| [`pull-requests`](.agents/skills/pull-requests/SKILL.md) | Writing or editing a pull request description. |
| [`test-driven-development`](.agents/skills/test-driven-development/SKILL.md) | Implementing logic, fixing a bug, or changing behavior. |
| [`capnweb`](.agents/skills/capnweb/SKILL.md) | Touching anything that crosses the RPC boundary: `packages/rpc`, `packages/computer`, the `computerd` client, or the Durable Object server. |
| [`cloudflare`](.agents/skills/cloudflare/SKILL.md) | Index of host-side Cloudflare skills — Workers, Durable Objects, wrangler, sandbox SDK, agents SDK. |

## Environment setup

A fresh container does not have everything the tests need. The traps
below cost real time if you discover them one failure at a time.

**Native build tools.** `packages/computerd` depends on a vendored copy
of `fuse-napi` at `packages/computerd/vendor/fuse-napi`, a native addon
compiled from source on install. Building it needs a C toolchain and the
libfuse 3 headers. On Debian or Ubuntu:

```bash
apt-get install build-essential pkg-config libfuse3-dev fuse3
```

Any libfuse 3 compiles. Kernel passthrough for local-only paths needs
3.17 or newer (Debian trixie); against an older one the addon builds
without it and those paths are served by `computerd` instead.

If the addon build fails, `npm install` aborts the whole install, not
just that one package. When you only need the rest of the workspace,
install with `npm install --ignore-scripts`. That also skips the root
`postinstall`, so run `npm run build:types` before building the
examples, and build the addon yourself when you need it:

```bash
cd packages/computerd/vendor/fuse-napi && npx node-gyp rebuild
```

**The binary build uses Docker.** `npm run build:bin` compiles the addon
for linux-x64 inside a `node:22-trixie-slim` container, so it works the
same from an arm64 machine (through emulation, which is slow the first
time; the result is cached under `packages/computerd/dist/sea`). Set
`COMPUTERD_FUSE_ADDON` to a prebuilt `fuse.node` to skip that step.

**remote-exec is Rust.** `packages/remote-exec` builds a static Linux
binary with Cargo, which needs Rust with both musl targets and `capnp`;
its tests and `@cloudflare/computer`'s `npm run test:remote-exec` need
Linux. Nothing else in the workspace needs Rust, and the npm package
doesn't ship the binary. `packages/remote-exec/dev/run.sh` runs any
command in a Linux container that has everything.

**Build before you test.** The test scripts don't build the sibling
packages first. Several suites need build output that is absent in
a clean checkout: `packages/computerd` imports the sibling `@cloudflare/dofs`
and `@cloudflare/computer-rpc` packages from their `dist/`
directories, `packages/computerd`'s `src/cli/computerd.test.ts` spawns the bundled
CLI at `dist/cli/computerd.js`, and `examples/think-compare-runtimes`
imports `@cloudflare/computer/backends/container-legacy`, which exists only
after the `computer` package is built. Run `npm run build` across the
npm workspace before `npm test` on a clean checkout.

**Real FUSE needs privilege.** `packages/computerd`'s `src/cli/computerd.test.ts`
runs its real-FUSE case only when `/dev/fuse` is reachable; otherwise
it resolves to the shim and skips. The guard is a bare existence check,
so a `mknod`'d `/dev/fuse` in an unprivileged container defeats the
skip and the mount then fails with `EPERM`, turning a clean skip into a
hard failure. Leave the device absent unless the container is
privileged (`--privileged`, or `CAP_SYS_ADMIN` with device access). The
`src/exec/runner.fuse.test.ts` and `src/fuse/passthrough.fuse.test.ts`
suites are separate: they skip unless both Docker and the prebuilt
`computerd` binary are available, and run `computerd` inside a privileged
container. See the
[`debugging-computerd-fuse`](.agents/skills/debugging-computerd-fuse/SKILL.md) skill
for the privileged Docker setup.

## Before you finish

`npm run format`, then `npm run check`, which must exit zero, then the
tests for the packages you touched. The commands are in
[`COLLABORATORS.md`](COLLABORATORS.md).

**Examples are real consumers.** `examples/think`,
`examples/container-legacy`, and `examples/worker-shell` exercise the
public surface. If you change a public API, update them in the same
change.

## Scripts

[`script/`](script/) holds harnesses for `computerd` and the sync loop,
for chasing behavior the unit tests don't cover: soak tests, the
filesystem conformance suite, benchmarks, and a shell with a real FUSE
mount. Each file starts with a description of what it does and how to
run it. Give a new script the same.
