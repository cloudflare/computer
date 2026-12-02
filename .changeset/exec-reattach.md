---
"@cloudflare/computer": patch
"@cloudflare/remote-exec": patch
---

`createExecModule()` and `remoteExec()` take an experimental `reattach`, which lets a command outlive a restart of the Durable Objects it runs through; see [Surviving restarts](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#surviving-restarts).
