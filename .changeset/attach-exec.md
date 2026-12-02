---
"@cloudflare/computer": patch
---

Added `workspace.runtime.attachExec(id)` to reattach to a detached run. Also added `exec: { detach: { reattach: "same-call" } }` for hosts that reattach without exposing detaching to the model. For a same-call run, `detachExec(id, { keepUntilAttached: true })` keeps the run if it ends while the host is away, so repeating the call returns its result. See [Detaching](https://github.com/cloudflare/computer/blob/main/docs/05_runtime_interface.md#detaching).
