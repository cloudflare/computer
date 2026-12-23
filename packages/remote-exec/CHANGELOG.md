# @cloudflare/remote-exec

## 0.12.0

### Minor Changes

- [#376](https://github.com/cloudflare/computer/pull/376) Commands started through remote-exec now run as the image's user unless they name one, and run as root only on an image that runs as root or sets `REMOTE_EXEC_ALLOW_ROOT=1`; see [Who commands run as](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#who-commands-run-as). ([`af627e1`](https://github.com/cloudflare/computer/commit/af627e1a6f6ffe77ff7664666e7733be6b115c61)) - Thanks [@scuffi](https://github.com/scuffi)

## 0.11.6

### Patch Changes

- [#363](https://github.com/cloudflare/computer/pull/363) Kept commands no longer leave a zombie process behind in containers whose PID 1 doesn't reap, such as `sleep infinity`; see [Surviving restarts](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#surviving-restarts). ([`e683cfd`](https://github.com/cloudflare/computer/commit/e683cfddf68b7f734059df3ea6b88dddae85072e)) - Thanks [@ben-reitz](https://github.com/ben-reitz)

## 0.11.5

### Upgrading

`remote-exec` moved from protocol 1 to protocol 2 so commands can survive Durable Object restarts. If your container image copies `remote-exec` from `ghcr.io/cloudflare/computer-remote-exec`, rebuild it with the `0.11.5` tag before deploying `@cloudflare/computer@0.11.5`, or the host will refuse the protocol 1 binary. Also make sure your container runs an init process such as `tini` or `docker-init` as PID 1 to reap exited keeper processes. See [Surviving restarts](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#surviving-restarts).

### Patch Changes

- [#355](https://github.com/cloudflare/computer/pull/355) Commands run with `createExecModule()` and `remoteExec()` now outlive a restart of the Durable Objects they run through; see [Surviving restarts](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#surviving-restarts). ([`b7d61b7`](https://github.com/cloudflare/computer/commit/b7d61b7a812715b817568b0060ea43dd2eb742f2)) - Thanks [@scuffi](https://github.com/scuffi)

## 0.11.4

## 0.11.3

## 0.11.2

## 0.11.1

## 0.11.0
