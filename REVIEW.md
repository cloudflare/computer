# Reviewing computer

`@cloudflare/computer` keeps an agent's workspace in a Durable Object and syncs it to a container running `computerd`, where commands run. It is pre-1.0 and publishes under the `unreleased` npm dist-tag, so public APIs change without a deprecation period. Flag a breaking change so a person decides on it, but don't block on it.

## How to report

- Give evidence: the file and line, and the order of events that makes it fail. "This could race" without a sequence is not a finding.
- Skip what CI already checks: formatting, lint, types, `sherif`, and the tests it runs.
- Report every defect you can show, listed below or not. The lists say where to look hardest; they are not the whole job. A serious bug, such as a plain logic error, data loss by a new route or a security hole, is never minor and never capped. Report at most five minor findings, and leave out style preferences.
- Don't hold code to the design in [`docs/`](docs/README.md), which looks ahead and differs from `main` on purpose. The exception is the RPC contract in [`docs/08_capnweb_interface.md`](docs/08_capnweb_interface.md): flag it, like a README, when it says something false about the code.

## Where this project has failed before

Each of these has shipped as a bug and been fixed. Look hardest for them.

**Files lost, or deleted files coming back, between the container and the Durable Object.** The Durable Object holds the authoritative copy. A change that drops an edit, a delete or a rename on either side is the worst bug this repository can have, and it is usually silent: sync reports `complete` and the two sides disagree. Past causes: comparing revisions from two peers' separate counters ([#167](https://github.com/cloudflare/computer/issues/167)), files pulled from the container treated as unsaved host edits and pushed back after the container deleted them ([#230](https://github.com/cloudflare/computer/pull/230)), sync apply swallowing an error and counting the entry applied ([#330](https://github.com/cloudflare/computer/pull/330)), a pending sync finished against a replacement container and reported complete with nothing pulled ([#314](https://github.com/cloudflare/computer/pull/314)), and a write through a symbolic link landing on the link itself ([#55](https://github.com/cloudflare/computer/issues/55)). Remember that a rename arrives as a delete followed by a new file.

**Sync that does not converge.** Sync must reach the same state whatever order entries arrive in and however often a block is retried. Past causes: a child arriving before its parent directory failed the block on every retry ([#107](https://github.com/cloudflare/computer/issues/107)), and planning that scanned the whole pending change set hit the Durable Object CPU limit every time ([#225](https://github.com/cloudflare/computer/issues/225)). Flag work that grows with workspace size or backlog inside one request.

**Content reclaimed while something still needs it.** Unreferenced chunks and manifests are reaped. Code that holds a hash across an `await`, or stages content in one call and links it in another, must pin it or recheck it ([#330](https://github.com/cloudflare/computer/pull/330)). A new caller of `stageBlob` or `hasObjects` has to be listed, with how it copes, in `packages/dofs/src/fs/refs.source.test.ts`.

**Code that passes under Node and fails on a Durable Object.** Most tests use `node:sqlite`. Durable Object storage rejects `SAVEPOINT` statements ([#328](https://github.com/cloudflare/computer/pull/328)), caps bound parameters per statement ([#73](https://github.com/cloudflare/computer/issues/73)) and has a CPU limit per request. Storage changes need a case in a workerd suite (the `vitest.config.*.ts` files that use `cloudflareTest`).

**RPC stubs that are never disposed.** The capnweb session between the Durable Object and `computerd` lives as long as the workspace, so every undisposed stub leaks on both ends for that whole time. The caller disposes every stub and result it receives, even a result that doesn't seem to hold a stub. See the [`capnweb`](.agents/skills/capnweb/SKILL.md) skill.

**Commands that outlive, or die with, their owner.** `computerd` is the container's main process, so an uncaught exception in it stops every command in the container ([#260](https://github.com/cloudflare/computer/pull/260)). Past causes: a kill or timeout signaled the shell but left its children running ([#311](https://github.com/cloudflare/computer/issues/311)), cancelling a run waited forever for a stuck command ([#358](https://github.com/cloudflare/computer/pull/358)), and a Durable Object restart killed commands that should have kept running ([#355](https://github.com/cloudflare/computer/pull/355)). Output must stay bounded on its way to memory and to the model ([#311](https://github.com/cloudflare/computer/issues/311), [#335](https://github.com/cloudflare/computer/issues/335)).

**Bytes treated as text.** File content is bytes. Decoding and re-encoding it double-encoded non-ASCII files ([#286](https://github.com/cloudflare/computer/issues/286)).

**A host and a container that disagree.** `@cloudflare/computer`, the `computerd` image and the `remote-exec` binary ship together. Flag a wire or protocol change that an older peer would misread without an error ([#62](https://github.com/cloudflare/computer/issues/62)), and a runtime file missing from the published package ([#106](https://github.com/cloudflare/computer/issues/106)).

## Security

Look hard for these too:

- A path from agent code or a container escaping its workspace, backend or mount root, including by symbolic link, `..` or `git -C`.
- A write bypassing a read-only backend or mount, such as through sync, pull or a link.
- Secrets leaking into command environments ([#110](https://github.com/cloudflare/computer/pull/110)), `.git/config` ([#346](https://github.com/cloudflare/computer/pull/346)), model context, workspace files or logs.
- Callers gaining unearned authority, like network access or root ([#376](https://github.com/cloudflare/computer/pull/376)).
- One session reaching another's data.

## Also worth flagging

- Tests that don't test what they claim, including suites that skip silently when the FUSE device, Docker or a binary is missing.
- A behavior change without a test, or a bug fix without a test that failed before it.
- A change to a published package without a changeset.
