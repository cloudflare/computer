---
"@cloudflare/computer": patch
---

Added `workspace.runtime.attachExec(id)` to reattach to a detached run, and `exec: { detach: { reattach: "same-call" } }` for hosts that reattach without exposing detaching to the model. A same-call run that ends while the host is away is kept, through `detachExec(id, { keepUntilAttached: true })`, so the call made again gets its result. See [Detaching](https://github.com/cloudflare/computer/blob/main/docs/05_runtime_interface.md#detaching).
