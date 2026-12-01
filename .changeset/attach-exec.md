---
"@cloudflare/computer": patch
---

Added `workspace.runtime.attachExec(id)` to reattach to a detached run, and `exec: { detach: { reattach: "same-call" } }` for hosts that reattach without exposing detaching to the model. See [Detaching](https://github.com/cloudflare/computer/blob/main/docs/05_runtime_interface.md#detaching).
