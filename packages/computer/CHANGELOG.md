# @cloudflare/computer

## 0.12.0

### Minor Changes

- [#376](https://github.com/cloudflare/computer/pull/376) Commands started through remote-exec now run as the image's user unless they name one, and run as root only on an image that runs as root or sets `REMOTE_EXEC_ALLOW_ROOT=1`; see [Who commands run as](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#who-commands-run-as). ([`af627e1`](https://github.com/cloudflare/computer/commit/af627e1a6f6ffe77ff7664666e7733be6b115c61)) - Thanks [@scuffi](https://github.com/scuffi)

### Patch Changes

- [#394](https://github.com/cloudflare/computer/pull/394) The `callId` that `pending()`, `onWait` and `onPaused` give and `respond()` takes has a new shape that is unique to each start of a run, so an answer meant for an earlier run with the same run id is now refused with `ENOTWAITING`. Treat it as opaque: it no longer equals the `ctx.callId` a host module function gets, which hasn't changed. A run already waiting when you upgrade keeps its id. ([`58c4853`](https://github.com/cloudflare/computer/commit/58c48538cd05d8142b07db41846c7c91b5baf8ba)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#395](https://github.com/cloudflare/computer/pull/395) Accept `capnweb` 0.13 beside 0.12, so an app that uses 0.13, or `agents`, can share one copy with Computer. Replayable codemode runs still [refuse `Map`, `Set` and `RegExp`](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#values-a-run-can-pass), whichever version is installed. ([`8d8e016`](https://github.com/cloudflare/computer/commit/8d8e0160da7ad7e51fd4569e1127f7a7ae196d82)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#394](https://github.com/cloudflare/computer/pull/394) `CodemodeBackend` connects faster when many interrupted runs fail at once: it applies retention once for all of them, not once per run. ([`58c4853`](https://github.com/cloudflare/computer/commit/58c48538cd05d8142b07db41846c7c91b5baf8ba)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#394](https://github.com/cloudflare/computer/pull/394) `CodemodeBackend` now fails a run waiting in `ctx.interrupt()` as soon as it connects after a deploy that leaves the run unable to resume, instead of listing it in `pending()` and accepting an answer that does nothing; `respond()` gives the reason for 30 days, and rolling the deploy back no longer recovers the run. [Which deploys do this](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#limits). ([`58c4853`](https://github.com/cloudflare/computer/commit/58c48538cd05d8142b07db41846c7c91b5baf8ba)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#383](https://github.com/cloudflare/computer/pull/383) Resuming a replayable codemode run no longer loads every journaled response into memory at once; each response is read when its call replays. ([`1038552`](https://github.com/cloudflare/computer/commit/1038552b9ccf98d75d3a8695f8dd639c82e910d8)) - Thanks [@github-actions](https://github.com/apps/github-actions)

## 0.11.6

### Patch Changes

- [#366](https://github.com/cloudflare/computer/pull/366) The README and the container and `WorkerBundle` error messages now describe `cloudflare.config.ts` and the cf CLI instead of `wrangler.jsonc`; see the [cf migration guide](https://developers.cloudflare.com/cf/wrangler/migrate/). ([`f28705e`](https://github.com/cloudflare/computer/commit/f28705e3bdb31636a5e65dba7af3677314cb90fa)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#372](https://github.com/cloudflare/computer/pull/372) `CodemodeBackend`'s HTTP gateway can be a function that picks a `Fetcher` for each run from its `{ id, metadata }`; see [Network access](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#network-access). ([`f965905`](https://github.com/cloudflare/computer/commit/f9659059050fdc1b371208e60341aabc2c8d5c11)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#363](https://github.com/cloudflare/computer/pull/363) Kept commands no longer leave a zombie process behind in containers whose PID 1 doesn't reap, such as `sleep infinity`; see [Surviving restarts](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#surviving-restarts). ([`e683cfd`](https://github.com/cloudflare/computer/commit/e683cfddf68b7f734059df3ea6b88dddae85072e)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#369](https://github.com/cloudflare/computer/pull/369) `codemode:exec` now returns UTF-8 text from streams and `output()` by default and supports `await exec(argv).output()`. Pass `encoding: null` for [binary output](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#usage). ([`a9d32ee`](https://github.com/cloudflare/computer/commit/a9d32ee789f387fddb1775ecec86887b09a44933)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#368](https://github.com/cloudflare/computer/pull/368) The codemode backend now supports streaming response bodies via fetch() removing the existing limit imposed by `maxCapabilityBytes`. See [Limits](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#limits). ([`164b246`](https://github.com/cloudflare/computer/commit/164b246ca5b4c7437ca34c5e95ec204659c1972e)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.11.5

This release focuses on **long-running codemode and remote-exec workloads**, plus richer codemode host modules. Waiting codemode runs can now detach and reattach cleanly, let their Durable Object leave memory while paused, and survive restarts when running container commands with `remote-exec`. Codemode modules can also export objects, dynamic fallbacks, callable namespaces, replayable iterators, error classes, and a root module named after your scheme.

### Highlights

- **Richer codemode modules:** `createCodemodeModule()` can now export objects directly alongside functions, nest objects inside `field()` values (such as `server.$.describe()`), answer runtime keys with `[fallback]`, define functions that also carry methods with `callable()` (such as `resources.list()` and `resources.list.all()`), and return replayable async iterators with `iterable()`. `codemodeError()` declares shared `Error` subclasses that code can import and test with `instanceof`, whichever host module threw them. `CodemodeBackend` can also serve a root host module named after its `scheme` (such as `import { help } from "agent"`), and source modules can pass `{ source, description }` so the model sees what they offer. Experimental. See [Codemode modules](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#codemode-modules) and [Root module](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#root-module).
- **Remote exec commands survive Durable Object restarts:** Commands started through `createExecModule()` and `remoteExec()` now run under a keeper process in the container and survive deploys or restarts of either the container's Durable Object or (for replayable runs) the Workspace's Durable Object. Output streams resume at the exact byte offset already read, and `ExecSandbox` waits for kept commands before snapshotting or re-routing egress. `unsafeToRepeat()` also now accepts a predicate so host functions can mark only specific calls unsafe to repeat. See [Surviving restarts](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#surviving-restarts).
- **Detaching and reattaching codemode runs:** `CodemodeBackend` takes an experimental `onDetachedExit` callback, paired with `workspace.runtime.detachExec()` and `workspace.runtime.attachExec()`, so an agent does not have to stay blocked on a run waiting for human approval. The `exec` tool accepts `detach: true` or `{ afterMs }` to return early once a waiting run pauses (or runs past `afterMs`), and `detach: { reattach: "same-call" }` for hosts that keep the model's tool call open and repeat it until the run finishes, keeping the full result and output until the call returns (`keepUntilAttached: true`). See [Detaching](https://github.com/cloudflare/computer/blob/main/docs/05_runtime_interface.md#detaching) and the [`exec` tool detaching guide](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#detaching).
- **Pause and resume lifecycle, plus Durable Object eviction:** Paused or killed codemode runs now close out pending isolate calls once released, so a waiting run no longer holds its Durable Object in memory for up to 15 minutes. `CodemodeBackend` adds `onPaused` and `onResumed` callbacks, and `runtime.pending()` entries now include a `paused` boolean so you know when it is safe to release resources serving host calls and when to wake them back up. See [Waiting for an answer](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#waiting-for-an-answer).
- **Fixes and polish:**
  - `codemode:exec`'s `output()` kills the command when its call is aborted, and `exec()` stops waiting on container startup, binary install, or workspace locks when aborted, so canceling a run no longer hangs on stuck commands.
  - Commands run through a routed `outbound` egress now receive the egress CA environment variables (such as `NODE_EXTRA_CA_CERTS`), so `npm`, `pnpm`, and Node scripts trust routed HTTPS instead of failing with `SELF_SIGNED_CERT_IN_CHAIN`.
  - Codemode's `node:fs` `rm` can delete a symbolic link (dangling or not) when it is the final path component, while still refusing symlinks earlier in the path.
  - The `exec` tool declares `input` as a plain object without a recursive `$ref` (which some model providers reject), while still validating finite JSON values at runtime.
  - `codemode:artifacts` tells code to strip the `?expires=` suffix and pass tokens in an `Authorization` header with `codemode:git` instead of saving tokens into `.git/config`, and `codemode:browser`'s screenshot example now uses JPEG so full-window screenshots stay under the 1 MiB host-call limit.

### Upgrading

1. **Rebuild container images that bake in `remote-exec` (protocol 2).** `remote-exec` moved from protocol 1 to protocol 2 so commands can survive Durable Object restarts.

   - If your Worker passes `binaries` (for example with `@cloudflare/computer/vite`'s `remoteExec()` or `bundledRemoteExec()`), the Worker carries the new binary and replaces the older one in the container automatically.
   - If your Dockerfile copies `remote-exec` into the image, rebuild the image from the matching `ghcr.io/cloudflare/computer-remote-exec` tag before deploying. Until then, `createExecModule()` and `remoteExec()` refuse the protocol 1 binary.

   ```diff
   - COPY --from=ghcr.io/cloudflare/computer-remote-exec:0.11.4 /remote-exec /usr/local/bin/remote-exec
   + COPY --from=ghcr.io/cloudflare/computer-remote-exec:0.11.5 /remote-exec /usr/local/bin/remote-exec
   ```

   While updating your container image, make sure PID 1 is an init process such as `tini` or `docker-init` so exited keeper processes are reaped instead of accumulating as zombies. If you use `ContainerExec` directly (instead of `ExecSandbox` or `executor()`) with a custom `agentPath` or `outbound` egress, pass `agentPath` and a `routeStore` so a restarted Durable Object can see kept commands and remember its egress route.

2. **Expect in-flight or waiting replayable `CodemodeBackend` runs from `0.11.4` to fail on deploy.** `REPLAY_VERSION` bumped from 2 to 3 because the isolate now sends stream byte counts and canceled stream names on `readable()` and `promised()` calls. Any `onInterrupt: "replay"` run that started on `0.11.4` or earlier and tries to resume after you deploy this release fails with `"Execution was interrupted and can't resume, because the JavaScript runtime changed since it started."` Let waiting runs finish before deploying if you need them to survive the rollout.

3. **Narrow `ExecToolOutput` by checking `"exitCode" in output`.** `ExecToolOutput` gained a third shape for detached runs (`{ executionId, status: "waiting" | "running" | "ended", stdout, stderr, waiting?, note }`), which has neither `error` nor `exitCode`. TypeScript code that checked `!("error" in output)` and then read `output.exitCode` will fail to compile.

   ```diff
   - if ("error" in output) return handleError(output);
   + if (!("exitCode" in output)) return handleNonFinal(output);
     console.log(output.exitCode);
   ```

4. **Add `paused` to hand-built `WorkspaceRuntimePendingCall` values.** `WorkspaceRuntimePendingCall` now has a required `paused: boolean` property. Update tests or custom backends that build pending-call objects or fake `runtime.pending()` responses by hand.

5. **Check stricter codemode module and object rules.**
   - Exporting a plain `Error` subclass (one not created with `codemodeError()`) from a host module now throws when constructing the module or backend. Declare shared error classes with `codemodeError()` instead.
   - Source modules passed as `{ source, description }` now throw if they include any other keys.
   - Codemode objects and their functions are now read-only in isolate code: setting, defining, or deleting a property throws a `TypeError`.
   - `getExec()` now rejects with `EEXEC_BUSY` immediately when a run is at `maxExecutionSubscribers`, rather than returning a stream that errors on its first read.

### Patch Changes

- [#346](https://github.com/cloudflare/computer/pull/346) `codemode:artifacts` tells code to clone and push with a token in a header, as [the docs](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#codemodeartifacts) do, rather than calling `share()`'s URL clone-ready: git saves a clone's URL, token and all, in `.git/config`. ([`5054981`](https://github.com/cloudflare/computer/commit/5054981b3e35d79379a19a8607f2ccef858ed653)) - Thanks [@scuffi](https://github.com/scuffi)

- [#354](https://github.com/cloudflare/computer/pull/354) Added `workspace.runtime.attachExec(id)` to reattach to a detached run. Also added `exec: { detach: { reattach: "same-call" } }` for hosts that reattach without exposing detaching to the model. For a same-call run, `detachExec(id, { keepUntilAttached: true })` keeps the run if it ends while the host is away, so repeating the call returns its result. See [Detaching](https://github.com/cloudflare/computer/blob/main/docs/05_runtime_interface.md#detaching). ([`748c037`](https://github.com/cloudflare/computer/commit/748c0378d55a5ee6d76425a2a2a18656264059d5)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#337](https://github.com/cloudflare/computer/pull/337) Show `codemode:browser`'s screenshot example as a JPEG, since a PNG of a whole window is often over the 1 MiB one call can return. ([`62f23d7`](https://github.com/cloudflare/computer/commit/62f23d7eb5678c29b40311dc579c72e5d8a57694)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#357](https://github.com/cloudflare/computer/pull/357) `callable()` makes a codemode object member that code calls as a function with methods of its own, such as `resources.list()` and `resources.list.all()`. See [Callable members](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#callable-members). ([`e29d265`](https://github.com/cloudflare/computer/commit/e29d265d0fae24d7028dd96ed95efb6ef3e50373)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#322](https://github.com/cloudflare/computer/pull/322) `CodemodeBackend` takes an experimental `onDetachedExit`, and `workspace.runtime.detachExec(id)` leaves an exec running with nothing waiting on it, so its exit goes to `onDetachedExit`, saved with the exit and delivered again after a restart or from `runtime.recover()`; see [Detaching](https://github.com/cloudflare/computer/blob/main/docs/05_runtime_interface.md#detaching). ([`018545e`](https://github.com/cloudflare/computer/commit/018545e5e800f7e3ba2b47308ec32a56404ebf4c)) - Thanks [@scuffi](https://github.com/scuffi)

- [#357](https://github.com/cloudflare/computer/pull/357) Add `codemodeError()`, which declares an error class that codemode modules export and code tests with `instanceof`, whichever host module threw it. See [Error classes](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#error-classes). ([`e29d265`](https://github.com/cloudflare/computer/commit/e29d265d0fae24d7028dd96ed95efb6ef3e50373)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#357](https://github.com/cloudflare/computer/pull/357) A codemode module can export objects beside its functions, and an object can answer any key with a `fallback`, such as a tool name only known at run time. See [Exported objects](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#exported-objects). ([`e29d265`](https://github.com/cloudflare/computer/commit/e29d265d0fae24d7028dd96ed95efb6ef3e50373)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#357](https://github.com/cloudflare/computer/pull/357) A codemode object's `field()` can hold other objects from the same module, which code reads as objects of their own, such as `server.$.describe()`. See [Fields, promises and streams](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#fields-promises-and-streams). ([`e29d265`](https://github.com/cloudflare/computer/commit/e29d265d0fae24d7028dd96ed95efb6ef3e50373)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#352](https://github.com/cloudflare/computer/pull/352) Added an `onPaused` hook on `CodemodeBackend` and a `paused` flag on `runtime.pending()` entries. They report when a waiting run finishes releasing its isolate. See [Waiting for an answer](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#waiting-for-an-answer). ([`20e5323`](https://github.com/cloudflare/computer/commit/20e5323a2bfc31fc1e865fab3f5c930fb96dbcef)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#351](https://github.com/cloudflare/computer/pull/351) Paused or killed codemode runs no longer hold their Durable Object in memory for up to 15 minutes. See [Waiting for an answer](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#waiting-for-an-answer). ([`0465362`](https://github.com/cloudflare/computer/commit/046536239cffad282e1b9fc603603f5eff8bee31)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#353](https://github.com/cloudflare/computer/pull/353) Added an `onResumed` hook on `CodemodeBackend`. It fires when a paused run starts again after its waiting calls get answers. See [Waiting for an answer](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#waiting-for-an-answer). ([`d6362c2`](https://github.com/cloudflare/computer/commit/d6362c2003cd33dc6853612dae60563118fa9770)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#356](https://github.com/cloudflare/computer/pull/356) Codemode's `node:fs` `rm` deletes a symbolic link, dangling or not, instead of failing with "cannot traverse symbolic link"; a link earlier in the path is still refused. See [Built-in filesystem](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#built-in-filesystem). ([`1bde75c`](https://github.com/cloudflare/computer/commit/1bde75c922e988f8a24287d1a2e5bfce8f64dfb9)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#357](https://github.com/cloudflare/computer/pull/357) After a rollback to an earlier version, a replayable run started on this one fails a call it makes to an exported object, a fallback, a callable member or an iterator with an error code can catch, `Unknown codemode object` or `Unknown Workspace host module call`, rather than diverging. See [How replay works](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#how-replay-works). ([`e29d265`](https://github.com/cloudflare/computer/commit/e29d265d0fae24d7028dd96ed95efb6ef3e50373)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#357](https://github.com/cloudflare/computer/pull/357) `CodemodeBackend` serves one host module named the scheme itself, such as `agent`, which code imports as `import { help } from "agent"`. See [Root module](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#root-module). ([`e29d265`](https://github.com/cloudflare/computer/commit/e29d265d0fae24d7028dd96ed95efb6ef3e50373)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#357](https://github.com/cloudflare/computer/pull/357) A `CodemodeBackend` source module can be `{ source, description }`, and the backend's description shows `description` for it. See [Source modules](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#source-modules). ([`e29d265`](https://github.com/cloudflare/computer/commit/e29d265d0fae24d7028dd96ed95efb6ef3e50373)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#357](https://github.com/cloudflare/computer/pull/357) `iterable()` makes a codemode object member that returns an async iterator of values, one journaled host call per `next()`, which a resumed run continues from its last journaled state. See [Value iterators](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#value-iterators). ([`e29d265`](https://github.com/cloudflare/computer/commit/e29d265d0fae24d7028dd96ed95efb6ef3e50373)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#354](https://github.com/cloudflare/computer/pull/354) The `exec` tool's `detach` now waits until a waiting run has paused. ([`748c037`](https://github.com/cloudflare/computer/commit/748c0378d55a5ee6d76425a2a2a18656264059d5)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#322](https://github.com/cloudflare/computer/pull/322) The `exec` tool takes an experimental `detach: true`, or `{ afterMs }`, that returns once a run waits for an answer, or has gone on that long, with its `executionId` and output so far, and leaves it running for its backend's `onDetachedExit`; see [Detaching](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#detaching). ([`018545e`](https://github.com/cloudflare/computer/commit/018545e5e800f7e3ba2b47308ec32a56404ebf4c)) - Thanks [@scuffi](https://github.com/scuffi)

- [#344](https://github.com/cloudflare/computer/pull/344) The `exec` tool declares `input` as a plain object, with no `$ref` into a definitions section, and still checks its values are JSON. ([`f27057b`](https://github.com/cloudflare/computer/commit/f27057b04a6481e4115072a072833e431d45487f)) - Thanks [@scuffi](https://github.com/scuffi)

- [#358](https://github.com/cloudflare/computer/pull/358) `codemode:exec`'s `output()` now kills the command when its call is aborted, so cancelling a run no longer waits for its commands to exit on their own. ([`cddfc32`](https://github.com/cloudflare/computer/commit/cddfc32060b4fde4b3d58de75e7e9e02de0cf6e5)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#355](https://github.com/cloudflare/computer/pull/355) Commands run with `createExecModule()` and `remoteExec()` now outlive a restart of the Durable Objects they run through; see [Surviving restarts](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#surviving-restarts). ([`b7d61b7`](https://github.com/cloudflare/computer/commit/b7d61b7a812715b817568b0060ea43dd2eb742f2)) - Thanks [@scuffi](https://github.com/scuffi)

- [#343](https://github.com/cloudflare/computer/pull/343) Commands run with an `outbound` now get the egress CA's environment variables, so npm, pnpm and Node scripts trust the routed container's HTTPS instead of failing with `SELF_SIGNED_CERT_IN_CHAIN`. ([`a45c49f`](https://github.com/cloudflare/computer/commit/a45c49f75c861877151af520340ea4de4dfff2c0)) - Thanks [@github-actions](https://github.com/apps/github-actions)

- [#358](https://github.com/cloudflare/computer/pull/358) `codemode:exec`'s `exec()` now gives up on starting a command when its call is aborted, such as while it waits for the workspace's lock. ([`cddfc32`](https://github.com/cloudflare/computer/commit/cddfc32060b4fde4b3d58de75e7e9e02de0cf6e5)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.11.4

### Patch Changes

- [#332](https://github.com/cloudflare/computer/pull/332) Let Codemode scripts read large files incrementally with `fs.open()` and read streams. ([`3636ffb`](https://github.com/cloudflare/computer/commit/3636ffb1555fc17a5898914f6e8698c716970bc7)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#336](https://github.com/cloudflare/computer/pull/336) Bound the `exec` tool's `result` for the model. A callable backend's return value past the output limit is saved to a file in the Workspace output directory, and `result` carries its path, size and a preview. ([`258ecaf`](https://github.com/cloudflare/computer/commit/258ecaf5ca4a25caac024163838e6362b604f92c)) - Thanks [@github-actions](https://github.com/apps/github-actions)

- [#333](https://github.com/cloudflare/computer/pull/333) Added passthrough mounts, which serve files straight from your own source without storing them in the workspace. See [Passthrough](https://github.com/cloudflare/computer/blob/main/docs/06_mount_interface.md#passthrough). ([`7792b12`](https://github.com/cloudflare/computer/commit/7792b12b2d4d2bcb6aba3a6ec29dafc720467122)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.11.3

### Patch Changes

- [#330](https://github.com/cloudflare/computer/pull/330) Overwriting or removing a file now frees the chunks and manifests nothing else uses, in the same write, so workspace storage no longer grows with every save. ([`965be1b`](https://github.com/cloudflare/computer/commit/965be1b266fd9070121992342faf957ec59bc471)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.11.2

### Patch Changes

- [#323](https://github.com/cloudflare/computer/pull/323) `CodemodeBackend` takes a `scheme`, such as `"agent"`, to serve host modules and the host's libraries as `agent:*` instead of `codemode:*`, and `createBrowserModule()` takes `specifier` and `toolsSpecifier` for the names its description gives. See [Module scheme](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#module-scheme). ([`de44ba6`](https://github.com/cloudflare/computer/commit/de44ba6f3bf5cce67e9c9ecb6e561fdbc6f682ee)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.11.1

### Patch Changes

- [#314](https://github.com/cloudflare/computer/pull/314) A codemode run no longer starts again when the Workspace is used while `close()` is still cancelling it. See [Isolation and lifecycle](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#isolation-and-lifecycle). ([`c314667`](https://github.com/cloudflare/computer/commit/c3146675db8b0e42df0a2f4b8f345884964016c9)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

- [#245](https://github.com/cloudflare/computer/pull/245) `createGitClient({ fetch })` sends every Git network request through a host `fetch`, so a wrapper can add credentials the model never sees. See [Host Fetch and authentication](https://github.com/cloudflare/computer/blob/main/docs/13_git_interface.md#host-fetch-and-authentication). ([`ff49ab7`](https://github.com/cloudflare/computer/commit/ff49ab713dc930a1957056f2eb7cc75871e4a683)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

- [#318](https://github.com/cloudflare/computer/pull/318) `codemode:git` exports `fetch`, `pull` and `push`, and `GitClient.cli()` takes `headers`, so code can authenticate with an `Authorization` header instead of a token in the URL. See [`codemode:git`](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#codemodegit). ([`181a0fa`](https://github.com/cloudflare/computer/commit/181a0fa1c21086e3933924d8942a585dd190ad16)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#308](https://github.com/cloudflare/computer/pull/308) Update `just-bash` to 3.6. The Worker shell keeps running `curl` on plain `fetch`, without `guarded-fetch`. See [Worker backend](https://github.com/cloudflare/computer/blob/main/docs/12_worker_backend.md). ([`fc8da84`](https://github.com/cloudflare/computer/commit/fc8da845cfcdf68dafa3fccfa47561b67494b9c8)) - Thanks [@dependabot](https://github.com/apps/dependabot)

- [#314](https://github.com/cloudflare/computer/pull/314) `pull()` rejects with `ESYNC_LOST` when a pending command sync's container was replaced, and doesn't report complete until every pending command's changes are pulled. See [Command synchronization](https://github.com/cloudflare/computer/blob/main/docs/05_runtime_interface.md#command-synchronization). ([`c314667`](https://github.com/cloudflare/computer/commit/c3146675db8b0e42df0a2f4b8f345884964016c9)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

- [#319](https://github.com/cloudflare/computer/pull/319) `createExecModule()` takes a `description` to replace or extend `EXEC_DESCRIPTION`. See [Remote exec](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md). ([`af5cd4c`](https://github.com/cloudflare/computer/commit/af5cd4c0b882c5795a68f259b86b5e86d9c81779)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#319](https://github.com/cloudflare/computer/pull/319) `codemode:exec` takes a string as `stdin`. See [Remote exec](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md). ([`af5cd4c`](https://github.com/cloudflare/computer/commit/af5cd4c0b882c5795a68f259b86b5e86d9c81779)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#316](https://github.com/cloudflare/computer/pull/316) Add `remoteExec()` to `@cloudflare/computer/vite`, which downloads the `remote-exec` build for a Worker to carry. See [Get remote-exec into the container](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#2-get-remote-exec-into-the-container). ([`12b8a34`](https://github.com/cloudflare/computer/commit/12b8a348bffccfdcc74ace08b4e4536c07104087)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.11.0

### Minor Changes

- [#310](https://github.com/cloudflare/computer/pull/310) Codemode module objects can have fields, promises and byte streams (`field()`, `promised()`, `readable()`, `writable()`), any run can pass an `AbortSignal` to a codemode module, and replayable runs can pass a `ReadableStream`; see [Fields, promises and streams](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#fields-promises-and-streams). ([`deb774f`](https://github.com/cloudflare/computer/commit/deb774ff962b9d070efc257b573b9ea2b4174036)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#310](https://github.com/cloudflare/computer/pull/310) Add `@cloudflare/computer/remote-exec`, an experimental `codemode:exec` module whose `exec()` runs a command in a container Durable Object, with Workspace files pushed in and pulled back, and returns a process shaped like `ctx.container.exec()`'s, and the `ghcr.io/cloudflare/computer-remote-exec` image with its `remote-exec` binary. See [Remote exec](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md). ([`deb774f`](https://github.com/cloudflare/computer/commit/deb774ff962b9d070efc257b573b9ea2b4174036)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.10.0

This release is all about **codemode**. It adds codemode modules, which let a host module return objects with methods and keep state for a run, and builds a `codemode:browser` module on them, so the model can drive an agents `Browser`. Runs can now carry metadata for host modules, and the JavaScript backend has been renamed to `CodemodeBackend`.

### Highlights

- **Codemode modules:** `createCodemodeModule()` builds host modules whose functions return objects with methods. Each method call is journaled like any other host call, and an object keeps working after a pause or a restart, because the backend rebuilds it from its saved state. `context()` adds values to `ctx`, made once per connection or once per scope of a run and disposed when the scope ends. Experimental. See [Codemode modules](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#codemode-modules).
- **A browser for code the model runs:** `createBrowserModule()` from `@cloudflare/computer/modules/browser` serves `codemode:browser`, with the same `browser.*` functions as agents' `browserTool`. A run opens one session in its browser scope, runs in the same scope take turns, a run waiting for a person keeps its scope, and notices such as a restarted browser go to the run's stderr when it ends. It needs a read-write backend. Experimental. See [`codemode:browser`](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#codemodebrowser).
- **Run metadata:** `runtime.exec()` takes `metadata`, a record of strings the run's code never sees, so host modules can tell which conversation or user a run is for. Host module calls read it, with the run's id, as `context.execution`, `runtime.pending()` lists it with each waiting call, and the `exec` tool can set it with `exec: { metadata }`. See [Run metadata](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#run-metadata).
- **Richer values in replayable runs:** codemode modules can take and return `Date`, `bigint`, byte and typed arrays, `Headers`, and errors with their name and properties, which the journal stores with Cap'n Web's encoding. In runs that don't replay, they can also take callbacks and return streams and live stubs.
- **Other changes:** a host module call can return more than 4,096 values, as long as the response fits the byte limits. The worker shell no longer double-encodes non-ASCII bytes from redirected `cat`, heredocs and `tee`. capnweb is now 0.12.

### Upgrading

1. **Rename `WorkerJavaScriptBackend` to `CodemodeBackend`.** There is no alias for the old names.

   ```diff
   - import { WorkerJavaScriptBackend } from "@cloudflare/computer/backends/worker-javascript";
   - new WorkerJavaScriptBackend({ loader: env.LOADER });
   + import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";
   + new CodemodeBackend({ loader: env.LOADER });
   ```

   `WorkerJavaScriptBackendOptions` is now `CodemodeBackendOptions`.

2. **Check the backend's id.** A backend without `id` now registers as `"codemode"` instead of `"worker-javascript"`, and the `exec` tool shows it to the model under that name. Its `type`, which traces record as `workspace.backend.type`, is now `"codemode"` whatever the id. A backend only sees runs saved under its own id, so runs saved under `"worker-javascript"` are ignored: they aren't resumed, listed by `pending()` or found by `getExec()`.

   - To keep those runs, including any waiting for a person when you deploy, pass `id: "worker-javascript"`.
   - Otherwise, change `backend: "worker-javascript"` and `exec.backends` keys to `"codemode"`. Old references throw an unknown-backend error.

3. **Move the tool sets' `exec` options under `exec`.** An old backend map or `exec: {}` now throws.

   ```diff
     createAITools({
       workspace,
   -   exec: { codemode: {} },
   -   execOutput: { maxBytes: 50_000 }
   +   exec: {
   +     backends: { codemode: {} },
   +     output: { maxBytes: 50_000 }
   +   }
     });
   ```

   For no `exec` tool, pass `exec: { backends: {} }` instead of `exec: {}`.

4. **Update code that builds host call contexts or pending calls by hand**, such as a test that calls a host module function directly or a fake `runtime.pending()`. `WorkspaceModuleCallContext` now has a required `execution: { id, metadata }`, and `WorkspaceRuntimePendingCall` has a required `metadata`.

5. **Coming from 0.8?** 0.9.0 renamed host and source modules from `ws:*` to `codemode:*`, such as `ws:git` to `codemode:git`.

### Minor Changes

- [#299](https://github.com/cloudflare/computer/pull/299) Add `createBrowserModule()`, the experimental `codemode:browser` host module, which drives an agents `Browser` from isolate JavaScript. See [`codemode:browser`](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#codemodebrowser). ([`536bb96`](https://github.com/cloudflare/computer/commit/536bb96f860fb946209db79f13fad2201d296b1e)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#305](https://github.com/cloudflare/computer/pull/305) Rename `WorkerJavaScriptBackend` to `CodemodeBackend`, imported from `@cloudflare/computer/backends/codemode`, and change its default id from `"worker-javascript"` to `"codemode"`. See the upgrade steps above. ([`f4aec31`](https://github.com/cloudflare/computer/commit/f4aec31912d0133b77ac5b3d3538fdc2e63b2f07)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#301](https://github.com/cloudflare/computer/pull/301) Add experimental `createCodemodeModule()` for host modules that return objects with methods and share context across a run. See [Codemode modules](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#codemode-modules). ([`af4b3dc`](https://github.com/cloudflare/computer/commit/af4b3dc6144ed9360545c3a826e018fd3e3cc67e)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#291](https://github.com/cloudflare/computer/pull/291) `runtime.exec()` takes `metadata` for host modules, which they read as `context.execution.metadata`. See [Host modules](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#host-modules). ([`1f8dfee`](https://github.com/cloudflare/computer/commit/1f8dfee5e33d8f24cd4cd478b87d326808dd3c05)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#292](https://github.com/cloudflare/computer/pull/292) The `exec` tool can start each run with `metadata`, set with `exec: { metadata }`. See [Run metadata](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#run-metadata). ([`feac0ff`](https://github.com/cloudflare/computer/commit/feac0ff48116e976902a1dac592c0353cdead589)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#300](https://github.com/cloudflare/computer/pull/300) The tool sets' `exec` option now takes `{ backends, output, metadata }`, replacing the backend map and `execOutput`. See the upgrade steps above. ([`3c3734c`](https://github.com/cloudflare/computer/commit/3c3734cb47a15f0c17082339b6a174b02269bcc0)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#290](https://github.com/cloudflare/computer/pull/290) Host module calls get `context.execution`, with the `id` of their run. See [Host modules](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#host-modules). ([`72421fc`](https://github.com/cloudflare/computer/commit/72421fc99be3f4bf8ff5acbc5abd5b8de06617fe)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

### Patch Changes

- [#301](https://github.com/cloudflare/computer/pull/301) Bump capnweb to 0.12. ([`af4b3dc`](https://github.com/cloudflare/computer/commit/af4b3dc6144ed9360545c3a826e018fd3e3cc67e)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#289](https://github.com/cloudflare/computer/pull/289) A host module call can now return more than 4,096 values, as long as the response fits the backend's byte limits. ([`1fbd37f`](https://github.com/cloudflare/computer/commit/1fbd37f5ea2b25a4205b08df459a55c66b0e7c6a)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

- [#287](https://github.com/cloudflare/computer/pull/287) The worker shell no longer double-encodes non-ASCII bytes written by redirected `cat`, heredocs, `tee` and other byte-oriented commands. ([`b995d86`](https://github.com/cloudflare/computer/commit/b995d86503eab22793ba1feb07c3c67818e6f6b9)) - Thanks [@github-actions](https://github.com/apps/github-actions)

## 0.9.0

### Minor Changes

- [#283](https://github.com/cloudflare/computer/pull/283) Host and source modules for `WorkerJavaScriptBackend` that used `ws:*` names now use the `codemode:` prefix instead of `ws:`. ([`058f871`](https://github.com/cloudflare/computer/commit/058f8714a87389c4260013207759f4b81545879d)) - Thanks [@aron-cf](https://github.com/aron-cf)

### Patch Changes

- [#281](https://github.com/cloudflare/computer/pull/281) `WorkerJavaScriptBackend` custom modules now support exporting objects as well as functions. ([`b681446`](https://github.com/cloudflare/computer/commit/b681446f0eaed8ad010bcd2f5e61b3680a6c02c4)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.8.0

## 0.7.1

### Patch Changes

- [#252](https://github.com/cloudflare/computer/pull/252) The Git entrypoint hashes with `node:crypto` instead of bundling `sha.js` and its Buffer polyfills, which trims about 120 KB from a Worker that uses it, and the worker-shell modules are minified, shrinking them by 28%. `@cloudflare/computer/tools` and its `ai-sdk`, `pi-ai` and `tanstack-ai` variants also no longer reference the bundled isomorphic-git, which unbundled loaders such as Node and Vite's dev server used to fetch for them. ([`56dd6ab`](https://github.com/cloudflare/computer/commit/56dd6ab6307a2761871f37626da2346840d5dd19)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

## 0.7.0

### Minor Changes

- [#238](https://github.com/cloudflare/computer/pull/238) Add experimental `onInterrupt: "restart" | "replay"` to `WorkerJavaScriptBackend`, so runs interrupted by a deploy or crash can resume. ([`22368fc`](https://github.com/cloudflare/computer/commit/22368fcde29759630561bf5cd439842f5b5f14ef)) - Thanks [@scuffi](https://github.com/scuffi)

- [#251](https://github.com/cloudflare/computer/pull/251) Add experimental `ctx.interrupt()` for host module functions, with `runtime.pending()` and `runtime.respond()`, so a replayable run can wait for an answer such as an approval. ([`5db8dd4`](https://github.com/cloudflare/computer/commit/5db8dd4897c08c4aaf5342bfde5e0aa735eb6122)) - Thanks [@scuffi](https://github.com/scuffi)

### Patch Changes

- [#263](https://github.com/cloudflare/computer/pull/263) `WorkspaceFileStore` and `WORKSPACE_ROOT` are exported from `@cloudflare/computer`, so code outside the tools can read and write workspace files without its own helper. ([`a730798`](https://github.com/cloudflare/computer/commit/a730798b4ab93e7c4314225a76fb3f0bd1e3cb74)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

## 0.6.0

### Minor Changes

- [#255](https://github.com/cloudflare/computer/pull/255) `getWorkspace()` now returns a lazy client immediately which resolves on the first call. `useThink` and the Think compatibility methods are removed; `@cloudflare/think` 0.21 and later take a `Workspace` as it is. ([`9cc3119`](https://github.com/cloudflare/computer/commit/9cc31197d82697bd036cc527292ab39d01d4ffdb)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

- [#237](https://github.com/cloudflare/computer/pull/237) `WorkerJavaScriptBackend` keeps its Durable Object alive while executions run, and adds a `maxCpuMs` option. ([`7415a44`](https://github.com/cloudflare/computer/commit/7415a446b394a733b462917cc6660f2ebb2fd027)) - Thanks [@scuffi](https://github.com/scuffi)

- [#239](https://github.com/cloudflare/computer/pull/239) `just-bash` is now an optional peer dependency and should be installed manually when using `@cloudflare/computer/backends/worker-shell`. ([`5980264`](https://github.com/cloudflare/computer/commit/5980264da104d310a2165b19b599804b589216ec)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

### Patch Changes

- [#257](https://github.com/cloudflare/computer/pull/257) `getWorkspace()` accepts any Durable Object stub whose class has `__getWorkspaceStub()`, without a cast. ([`777097a`](https://github.com/cloudflare/computer/commit/777097a5d2ffdc78d7570c92cea673a58c950e8a)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

- [#244](https://github.com/cloudflare/computer/pull/244) `WorkspaceProxy` and `WorkspaceServiceProxy` wake their host Durable Object by name, so `ctx.id.name` survives a wake caused by a container or Dynamic Worker callback. `WorkspaceRef`, `WorkspaceProxyProps` and `WorkspaceServiceProxyProps` accept an optional `name`, filled in from `ctx.id.name` when the backend runs in the host object itself. ([`b629117`](https://github.com/cloudflare/computer/commit/b629117572315710b22a80c2da2d07d334121b8a)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#241](https://github.com/cloudflare/computer/pull/241) `Workspace`, its filesystem, the worker-javascript backend, mounts, agent tools, Git, Assets, and Artifacts are now stable; `LegacyContainerBackend` is deprecated in favor of `ContainerBackend`; the container and worker-shell backends, `ws:container`, sync, and `computerd` stay experimental. ([`d950ffe`](https://github.com/cloudflare/computer/commit/d950ffee31788fa16c50960f58983a260a22f656)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.5.1

### Patch Changes

- [#229](https://github.com/cloudflare/computer/pull/229) Add `forAISDKTools()` in `@cloudflare/computer/tools/ai-sdk` to serve an AI SDK tool set to isolate JavaScript as `ws:tools`; see [`ws:tools` documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#wstools). ([`8e50de6`](https://github.com/cloudflare/computer/commit/8e50de6e3dd7385750578bb4406a54f9889c11a8)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

- [#214](https://github.com/cloudflare/computer/pull/214) The `edit` tool bounds its diff with `maxDiffLines` and `maxDiffBytes` and reports `diffTruncated`; see [`edit` tool documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#edit). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#216](https://github.com/cloudflare/computer/pull/216) Fix issue when creating a host module with no functions in the JavaScriptWorkerBackend; see [host module documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#host-modules). ([`c798c11`](https://github.com/cloudflare/computer/commit/c798c1121b7b57200a3ae10d441a5b7ea0d0c688)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) The `exec` tool's `input` is an object rather than any JSON value; see [`exec` tool documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#exec). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) The `exec` tool parses an `input` object sent as a string of JSON; see [`exec` tool documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#exec). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) Tool sets take `execOutput: { maxLines, maxBytes }` for the `exec` tool's output limits; see [tool option documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#options). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) Host module factories receive the Workspace's assets client as `host.assets`; see [host module documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#host-modules). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) `WorkerJavaScriptBackend` now lazily reads each host module's description; see [module documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#modules). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#215](https://github.com/cloudflare/computer/pull/215) Mounts can now declare a `version` to support schema migrations; see [mount version documentation](https://github.com/cloudflare/computer/blob/main/docs/06_mount_interface.md#versions). ([`50a80cc`](https://github.com/cloudflare/computer/commit/50a80cc3847f0b043df7750725d000a31de5147a)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) `createPiTools` results carry each tool's own output as `details`; see [pi documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#pi). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#216](https://github.com/cloudflare/computer/pull/216) Add `ws:tools` to provide the JavaScript worker backend programmatic access to tools; see [`ws:tools` documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#wstools). ([`c798c11`](https://github.com/cloudflare/computer/commit/c798c1121b7b57200a3ae10d441a5b7ea0d0c688)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) The `grep` tool's `include` and `exclude`, and the `find` tool's `exclude`, take one glob or a list; see [`grep` tool documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#grep). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) Add `@cloudflare/computer/tools/core`, which exports `defineExec` without an agent library; see [tool documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#what-ships). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) Tool sets take `root` to confine the file tools to one directory; see [root documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#root). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#215](https://github.com/cloudflare/computer/pull/215) Add `WorkerBundle`, a read-only mount that copies files from the deployed bundle or an imported file tree; see [mount documentation](https://github.com/cloudflare/computer/blob/main/docs/06_mount_interface.md#workerbundlesource-options). ([`50a80cc`](https://github.com/cloudflare/computer/commit/50a80cc3847f0b043df7750725d000a31de5147a)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#215](https://github.com/cloudflare/computer/pull/215) Add `@cloudflare/computer/vite` with a `computerBundle()` plugin that bundles a directory into a Vite-built worker for `WorkerBundle`; see [mount documentation](https://github.com/cloudflare/computer/blob/main/docs/06_mount_interface.md#shipping-the-files-with-vite). ([`50a80cc`](https://github.com/cloudflare/computer/commit/50a80cc3847f0b043df7750725d000a31de5147a)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) `ws:artifacts` adds `createToken` and `share` for minting git tokens and clone URLs; see [`ws:artifacts` documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#wsartifacts). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) Add `ws:assets` so isolate JavaScript can publish a Workspace file to a time-limited URL; see [`ws:assets` documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#wsassets). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) `createContainerModule({ maxOutputLines })` limits each `ws:container` stream by lines as well as bytes; see [`ws:container` documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#wscontainer). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) `createContainerModule({ prelude })` runs shell text such as `set -o pipefail` before each `ws:container` command; see [`ws:container` documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#wscontainer). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) `ws:container` now keeps the end of each stream for a Workspace with `output: false`; see [`ws:container` documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#wscontainer). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#214](https://github.com/cloudflare/computer/pull/214) `ws:tools` lists the tools code can import in its description; see [`ws:tools` documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#wstools). ([`f1ac4ce`](https://github.com/cloudflare/computer/commit/f1ac4ce9f244cefd81615dabb33a1ca728dba30d)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.5.0

### Minor Changes

- [#210](https://github.com/cloudflare/computer/pull/210) `createAITools` moves to `@cloudflare/computer/tools/ai-sdk`; see [tool wiring documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#wiring-up). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#210](https://github.com/cloudflare/computer/pull/210) The `exec` option (now `ExecBackendOptions`) has been refactored to use `runtime.backends()`; see [tool option documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#options). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#210](https://github.com/cloudflare/computer/pull/210) The `exec` tool shows the last `maxLines` (2000) lines or `maxBytes` of each stream with a pointer to the full output on disk; see [`exec` tool documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#exec). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#210](https://github.com/cloudflare/computer/pull/210) `ws:git` and `ws:artifacts` are no longer installed by default: add `createGitModule()` and `createArtifactsModule()`; see [`ws:git` documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#wsgit). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#172](https://github.com/cloudflare/computer/pull/172) Remove `WorkerJavaScriptBackend`'s `maxConcurrentExecutions` option, leaving the platform's own limit on concurrent Dynamic Workers; see [execution limit documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#execution-limits-and-retention). ([`0ecfff4`](https://github.com/cloudflare/computer/commit/0ecfff438c11cdb95b3e623813857fc9c15b729f)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

- [#210](https://github.com/cloudflare/computer/pull/210) Consolidate `trustedModules` with `modules` in `WorkerJavaScriptBackend`; see [module documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#host-modules). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#210](https://github.com/cloudflare/computer/pull/210) `runtime.exec` results keep only the last 2000 lines or 64 KiB of each stream and save the full output to a Workspace file, configured with `new Workspace({ output })` or turned off with `output: false`; see [long output documentation](https://github.com/cloudflare/computer/blob/main/docs/05_runtime_interface.md#long-output). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#210](https://github.com/cloudflare/computer/pull/210) Fix an issue in `JavaScriptWorkerBackend` where a source module could import a Workspace file; see [source module documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#source-modules). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

### Patch Changes

- [#210](https://github.com/cloudflare/computer/pull/210) JavaScriptWorkerBackend now supports absolute imports e.g. `/workspace/lib/util.js`; see [import documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#durable-imports). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#210](https://github.com/cloudflare/computer/pull/210) Improve `WorkerShellBackend` and `ContainerBackend` tool descriptions including egress information; see [`exec` tool documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#exec). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#210](https://github.com/cloudflare/computer/pull/210) Add `runtime.backends()` to `WorkspaceClient` allowing tools to be created from workspace stubs; see [tool wiring documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#wiring-up). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#213](https://github.com/cloudflare/computer/pull/213) The `exec` tool now tells the model to put module code in an `export default async function (input)` shape. ([`3249dce`](https://github.com/cloudflare/computer/commit/3249dce488e2d44727f16483e3fa86eb966b8dac)) - Thanks [@scuffi](https://github.com/scuffi)

- [#171](https://github.com/cloudflare/computer/pull/171) The `exec` tool only documents `backend` and `input` when needed; see [`exec` tool documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#exec). ([`c40642e`](https://github.com/cloudflare/computer/commit/c40642e55e1b14374a7d1cb692ea37b192714511)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

- [#210](https://github.com/cloudflare/computer/pull/210) A cyclic argument to a `node:fs` or host module call fails with a "must be acyclic" error; see [execution limit documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#execution-limits-and-retention). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#213](https://github.com/cloudflare/computer/pull/213) Isolate JavaScript modules now need a default export, and fail before running without one. ([`3249dce`](https://github.com/cloudflare/computer/commit/3249dce488e2d44727f16483e3fa86eb966b8dac)) - Thanks [@scuffi](https://github.com/scuffi)

- [#213](https://github.com/cloudflare/computer/pull/213) Isolate JavaScript code can now import Node.js built-ins such as `node:path`, `node:crypto`, and `node:zlib`. ([`3249dce`](https://github.com/cloudflare/computer/commit/3249dce488e2d44727f16483e3fa86eb966b8dac)) - Thanks [@scuffi](https://github.com/scuffi)

- [#213](https://github.com/cloudflare/computer/pull/213) The JavaScript backend now creates its root directory (`/workspace`) if the Workspace doesn't have one. ([`3249dce`](https://github.com/cloudflare/computer/commit/3249dce488e2d44727f16483e3fa86eb966b8dac)) - Thanks [@scuffi](https://github.com/scuffi)

- [#210](https://github.com/cloudflare/computer/pull/210) The JavaScriptWorkerBackend now strips non-serializable return values matching JSON.stringify(); see [isolate JavaScript documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#isolate-javascript-runtime). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#213](https://github.com/cloudflare/computer/pull/213) Isolate JavaScript runs now fail on I/O at module scope or an unhandled rejection, instead of completing silently, with no output. ([`3249dce`](https://github.com/cloudflare/computer/commit/3249dce488e2d44727f16483e3fa86eb966b8dac)) - Thanks [@scuffi](https://github.com/scuffi)

- [#172](https://github.com/cloudflare/computer/pull/172) `JavaScriptWorkerBackend` now uses native RPC for `modules` bindings; see [execution limit documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#execution-limits-and-retention). ([`0ecfff4`](https://github.com/cloudflare/computer/commit/0ecfff438c11cdb95b3e623813857fc9c15b729f)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

- [#210](https://github.com/cloudflare/computer/pull/210) Imports of `ws:*` and other configured modules work when `compatibilityFlags` includes `new_module_registry`; see [module documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#modules). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#172](https://github.com/cloudflare/computer/pull/172) Tools built from a remote `getWorkspace()` client of a Workspace without an assets publisher no longer offer a `publish` tool; see [tool wiring documentation](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md#wiring-up). ([`0ecfff4`](https://github.com/cloudflare/computer/commit/0ecfff438c11cdb95b3e623813857fc9c15b729f)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

- [#210](https://github.com/cloudflare/computer/pull/210) Add `workspace.runtime.backends()`, which lists each backend's id, protocol, whether it is callable, and its description for a model, including the modules a `WorkerJavaScriptBackend` can import; see [backend routing documentation](https://github.com/cloudflare/computer/blob/main/docs/05_runtime_interface.md#backend-routing). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#210](https://github.com/cloudflare/computer/pull/210) Each `JavaScriptWorkerBackend` now only stores each module once, so a large bundle counts once; see [module documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#modules). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#213](https://github.com/cloudflare/computer/pull/213) A DO's `ctx.storage` can now be passed to a Workspace without casting. ([`3249dce`](https://github.com/cloudflare/computer/commit/3249dce488e2d44727f16483e3fa86eb966b8dac)) - Thanks [@scuffi](https://github.com/scuffi)

- [#213](https://github.com/cloudflare/computer/pull/213) Workspace filesystem errors no longer repeat the path. ([`3249dce`](https://github.com/cloudflare/computer/commit/3249dce488e2d44727f16483e3fa86eb966b8dac)) - Thanks [@scuffi](https://github.com/scuffi)

- [#172](https://github.com/cloudflare/computer/pull/172) Add `ws:container` so isolate JavaScript can run shell commands in the Workspace's `ContainerBackend`; see [`ws:container` documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#wscontainer). ([`0ecfff4`](https://github.com/cloudflare/computer/commit/0ecfff438c11cdb95b3e623813857fc9c15b729f)) - Thanks [@mattzcarey](https://github.com/mattzcarey)

- [#210](https://github.com/cloudflare/computer/pull/210) `ws:git`'s `cli` accepts a leading `-C <path>` as its working directory; see [`ws:git` documentation](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#wsgit). ([`154ca10`](https://github.com/cloudflare/computer/commit/154ca10b8fa0d7e0e857280ae5e6bd693668d3c2)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.4.1

### Patch Changes

- [#192](https://github.com/cloudflare/computer/pull/192) Add `ignore` to `ContainerBackend`: glob patterns, such as `**/node_modules` and `!/vendor/node_modules`, for paths the container keeps on its own disk instead of syncing. ([`2f76387`](https://github.com/cloudflare/computer/commit/2f76387771c9e4a64dc08a7bbd82cbbcf9fadec1)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.4.0

### Minor Changes

- [#161](https://github.com/cloudflare/computer/pull/161) Rename the platform-scheduled container backend to `LegacyContainerBackend`; see [container backend documentation](https://github.com/cloudflare/computer/blob/main/docs/07_injected_service.md#cloudflare-containers-specifics). ([`736fcdd`](https://github.com/cloudflare/computer/commit/736fcdd9367dfabff8bfbec6ee51e47b108e0e1e)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#191](https://github.com/cloudflare/computer/pull/191) Add Workspace tool sets for pi (`createPiTools` from `@cloudflare/computer/tools/pi-ai`) and TanStack AI (`createTanStackTools` from `@cloudflare/computer/tools/tanstack-ai`); see [the tool interface docs](https://github.com/cloudflare/computer/blob/main/docs/09_tool_interface.md). ([`960d85b`](https://github.com/cloudflare/computer/commit/960d85bc94b28c64c001b1266a5388ff8e66dd44)) - Thanks [@aron-cf](https://github.com/aron-cf)

### Patch Changes

- [#187](https://github.com/cloudflare/computer/pull/187) Keep configured paths local to the container instead of syncing them with the Durable Object using `ContainerBackend.ignore`; see [local-only path documentation](https://github.com/cloudflare/computer/blob/main/docs/19_performance.md#local-only-paths-mount_ignore). ([`f15437c`](https://github.com/cloudflare/computer/commit/f15437c9b7ce0fecfd39c32951e58232db4c55b4)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#162](https://github.com/cloudflare/computer/pull/162) Add `ContainerBackend` for durable-object-scheduled containers; see [container backend documentation](https://github.com/cloudflare/computer/blob/main/docs/07_injected_service.md#cloudflare-containers-specifics). ([`390fd7b`](https://github.com/cloudflare/computer/commit/390fd7bfd788c69b8b8625c3939b8ef348682691)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#141](https://github.com/cloudflare/computer/pull/141) Expand `ws:git` with full-history clones by default and additional `cat-file`, `log`, and command-specific `help` options; see [Git interface documentation](https://github.com/cloudflare/computer/blob/main/docs/13_git_interface.md). ([`4bc1028`](https://github.com/cloudflare/computer/commit/4bc102804c7dd39ba8b3dc580438755767beddcf)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.3.2

### Patch Changes

- [#150](https://github.com/cloudflare/computer/pull/150) Add an `exclude` option to `fs.grep`, matching `fs.find`. ([`e5e28a7`](https://github.com/cloudflare/computer/commit/e5e28a79d74f1e173006193bf3eeb0d990c98930)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.3.1

### Patch Changes

- [#124](https://github.com/cloudflare/computer/pull/124) Document the symbolic-link filesystem surface under `docs/04_filesystem_interface.md`. ([`e6a92c5`](https://github.com/cloudflare/computer/commit/e6a92c50cb53997bd601bdce0563b96276d0f8fc)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#124](https://github.com/cloudflare/computer/pull/124) Extend `Workspace.fs` to include `rename(oldPath, newPath)`. ([`e6a92c5`](https://github.com/cloudflare/computer/commit/e6a92c50cb53997bd601bdce0563b96276d0f8fc)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#124](https://github.com/cloudflare/computer/pull/124) `find` now accepts `exclude` e.g. `ws.fs.find("/workspace", "**/*.ts", { exclude: ["node_modules/**"], })`. ([`e6a92c5`](https://github.com/cloudflare/computer/commit/e6a92c50cb53997bd601bdce0563b96276d0f8fc)) - Thanks [@aron-cf](https://github.com/aron-cf)

- [#145](https://github.com/cloudflare/computer/pull/145) Improve performance of git diff when given named paths. ([`a495760`](https://github.com/cloudflare/computer/commit/a495760138c163ac88d1b05632c90f3bcc4cd3f5)) - Thanks [@aron-cf](https://github.com/aron-cf)

## 0.3.0

### Minor Changes

- [#110](https://github.com/cloudflare/computer/pull/110) [`c85a255`](https://github.com/cloudflare/computer/commit/c85a25597ab9c28c8f50245f6ec24d76532794df) Thanks [@aron-cf](https://github.com/aron-cf)! - The container's HTTP surface now requires a bearer token. The host generates a secret, passes it to the container as RPC_CLIENT_SECRET at launch, and sends it on /connect. Readiness at /health stays open, and leaving the variable unset disables the checks. Before opening a session the host checks that the container refuses an unauthenticated request and fails the connect if it does not, so a container or image predating this has to be recycled. The container's dial-back to the host carries the same secret, and the host refuses an upgrade that does not present it.

- [#108](https://github.com/cloudflare/computer/pull/108) [`3074d90`](https://github.com/cloudflare/computer/commit/3074d9027b6fa1e1f3742cb715fd4914199c85b4) Thanks [@aron-cf](https://github.com/aron-cf)! - The /connect caller now provides both API & healthcheck endpoints. The container no longer builds either path itself, so a host is free to serve them wherever it likes.

- [#110](https://github.com/cloudflare/computer/pull/110) [`199fc17`](https://github.com/cloudflare/computer/commit/199fc1740b019cae0274b810d99861b093e2a3e4) Thanks [@aron-cf](https://github.com/aron-cf)! - `IWorkspaceContainerAPI.start()` and `restart()` now take a single `ContainerLaunchSpec` of `{ env, enableInternet }` instead of two arguments, and return which of `launched`, `adopted` or `relaunched` happened. Each launch records its spec, and a container found already running is relaunched unless it matches, because neither the environment nor the internet flag can be changed on a live container. A container started outside this API has no record and is relaunched rather than trusted. `setInactivityTimeout()` joins the interface so a caller that pre-starts containers, such as a warm pool, does not need to reach past it.

- [#110](https://github.com/cloudflare/computer/pull/110) [`c85a255`](https://github.com/cloudflare/computer/commit/c85a25597ab9c28c8f50245f6ec24d76532794df) Thanks [@aron-cf](https://github.com/aron-cf)! - A command run through the shell no longer inherits the container's whole environment. It receives PATH, HOME, TMPDIR, TZ, LANG, TERM, the LC* family, and any variable prefixed COMPUTER_VAR*, which arrives with the prefix stripped so COMPUTER_VAR_NODE_ENV becomes NODE_ENV. A workspace that relied on some other inherited variable needs the prefix.

- [#108](https://github.com/cloudflare/computer/pull/108) [`3074d90`](https://github.com/cloudflare/computer/commit/3074d9027b6fa1e1f3742cb715fd4914199c85b4) Thanks [@aron-cf](https://github.com/aron-cf)! - The UPSTREAM_URL environment variable has been removed along with the container's own sync loop. Syncing is driven by whichever peer holds the other end of the Cap'n Web session.

- [#108](https://github.com/cloudflare/computer/pull/108) [`3074d90`](https://github.com/cloudflare/computer/commit/3074d9027b6fa1e1f3742cb715fd4914199c85b4) Thanks [@aron-cf](https://github.com/aron-cf)! - The Cap'n Web /ws endpoint has been renamed to /api at both ends of the connection. A durable object that routes the container's outbound upgrade must match /api in its own fetch handler. Support for the Cap'n Web HTTP batch transport has been removed, so /api carries a websocket only.

- [#138](https://github.com/cloudflare/computer/pull/138) [`25c603a`](https://github.com/cloudflare/computer/commit/25c603ac47b32a9969ec2a9ac9260c9cd8440749) Thanks [@aron-cf](https://github.com/aron-cf)! - `Workspace.pull()` and `Workspace.push()` are now async iterables that commit one block of changes per iteration. This allows a caller to implement a deferred post-exec sync across several invocations. See [./docs/02_sync_protocol.md](./docs/02_sync_protocol.md) for details.

- [#109](https://github.com/cloudflare/computer/pull/109) [`e2dd6d8`](https://github.com/cloudflare/computer/commit/e2dd6d8f9a5d078024cad52fff179bbb33fc3597) Thanks [@aron-cf](https://github.com/aron-cf)! - Make the artifacts session id optional: `createArtifact(binding)` now returns a client over the whole namespace rather than requiring a session to scope by. See [./docs/15_artifacts_interface.md](./docs/15_artifacts_interface.md) for details.

### Patch Changes

- [#111](https://github.com/cloudflare/computer/pull/111) [`e9bbc50`](https://github.com/cloudflare/computer/commit/e9bbc50103c7eeea258b83faf3049d64830bc037) Thanks [@aron-cf](https://github.com/aron-cf)! - Create missing parent directories while applying sync entries.

- [#96](https://github.com/cloudflare/computer/pull/96) [`45fa716`](https://github.com/cloudflare/computer/commit/45fa7163563f3f5ddb8398aece6f6ed64be58ed9) Thanks [@agent-think](https://github.com/apps/agent-think)! - Fix issue where the edit tool would rewrite the whole file when oldText doesn't match exactly.

- [#113](https://github.com/cloudflare/computer/pull/113) [`f35f5df`](https://github.com/cloudflare/computer/commit/f35f5dfd06d57f801414a3a0583669267f092ed9) Thanks [@aron-cf](https://github.com/aron-cf)! - Sync `node_modules` by default so package manager installs persist across workspace runtimes.

## 0.2.1

### Patch Changes

- [#102](https://github.com/cloudflare/computer/pull/102) [`e09135b`](https://github.com/cloudflare/computer/commit/e09135bbdbff4a50a487afae47be4ad3c31d1a60) Thanks [@agent-think](https://github.com/apps/agent-think)! - Embed the configured byte limit directly in Worker JavaScript capability size errors.

- [#95](https://github.com/cloudflare/computer/pull/95) [`1e6c027`](https://github.com/cloudflare/computer/commit/1e6c02791b6825ccdc743be17c402a4798ed7084) Thanks [@agent-think](https://github.com/apps/agent-think)! - Add support for short revision ids in the git module.

- [#103](https://github.com/cloudflare/computer/pull/103) [`8afbb7c`](https://github.com/cloudflare/computer/commit/8afbb7c340fb4ab08626cca576dba15eb7e7ed72) Thanks [@aron-cf](https://github.com/aron-cf)! - `container-shell` operations now reconnect after computerd restarts when retrying is safe, and process-local execution handles return `EEXEC_LOST` after container replacement. See [container connection recovery](https://github.com/cloudflare/computer/blob/main/docs/05_runtime_interface.md#command-synchronization).

## 0.2.0

### Minor Changes

- [#88](https://github.com/cloudflare/computer/pull/88) [`9ecb912`](https://github.com/cloudflare/computer/commit/9ecb912bbf0cfc17e48e8963d4ae104d4b404be9) Thanks [@aron-cf](https://github.com/aron-cf)! - Consolidate egress configuration across the existing backends. See [./examples/egress](./examples/egress) for details.

- [`2bfce96`](https://github.com/cloudflare/computer/commit/2bfce96829dbb8045733d130016b7d60f60abe0e) Thanks [@aron-cf](https://github.com/aron-cf)! - Expose bounded workspace byte reads through RPC and return paginated directory listings with file metadata.

- [`19a65bc`](https://github.com/cloudflare/computer/commit/19a65bce35ac352a73ebbb19d9ee3b89851928eb) Thanks [@aron-cf](https://github.com/aron-cf)! - Extend the `read` tool to support image and data formats.

- [`f673226`](https://github.com/cloudflare/computer/commit/f6732261d639b34a07f836672e54a374afa34b89) Thanks [@aron-cf](https://github.com/aron-cf)! - Updated `find` and `grep` tools to support additional filtering parameters, a `delete` tool.

- [#41](https://github.com/cloudflare/computer/pull/41) [`a753db7`](https://github.com/cloudflare/computer/commit/a753db7ead38a3028939a87ee9dc087da38d9928) Thanks [@aron-cf](https://github.com/aron-cf)! - Reduced the size of bundles using worker-shell by making many commands opt-in. See the [documentation](/docs/12_worker_backend.md) for details.

### Patch Changes

- [#87](https://github.com/cloudflare/computer/pull/87) [`8758b51`](https://github.com/cloudflare/computer/commit/8758b51c8891c211dddd1903d2ee2d12a75ac7ff) Thanks [@aron-cf](https://github.com/aron-cf)! - Cut peak memory during a sync pull. Applying a file entry now links the chunks the sender already staged instead of reading them back and joining them into one whole-file buffer, which used to hold roughly twice the file size in the isolate at once.

- [#77](https://github.com/cloudflare/computer/pull/77) [`5062158`](https://github.com/cloudflare/computer/commit/50621582410c8933d313eddf8fb362596ffd9d29) Thanks [@aron-cf](https://github.com/aron-cf)! - Fix git diff/status/log edge cases, batch sync hash probes within Durable Object SQLite limits, and count tracked RPC targets by identity.
