---
"@cloudflare/computer": patch
"@cloudflare/remote-exec": patch
---

Commands run with `createExecModule()` and `remoteExec()` now outlive a restart of the Durable Objects they run through; see [Surviving restarts](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#surviving-restarts).
