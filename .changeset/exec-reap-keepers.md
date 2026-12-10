---
"@cloudflare/computer": patch
"@cloudflare/remote-exec": patch
---

Kept commands no longer leave a zombie process behind in containers whose PID 1 doesn't reap, such as `sleep infinity`; see [Surviving restarts](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#surviving-restarts).
