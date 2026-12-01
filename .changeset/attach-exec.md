---
"@cloudflare/computer": patch
---

`workspace.runtime.attachExec(id)` takes back an exec that `detachExec()` detached, so its exit goes to whoever reads it rather than to `onDetachedExit`, and the `exec` tool with `detach` takes back each run it reads; see [Detaching](https://github.com/cloudflare/computer/blob/main/docs/05_runtime_interface.md#detaching). A host that makes the same tool call again for every detached run, keeping the model's call open until the run ends, passes `exec: { detach: { reattach: "same-call" } }`: the tool then leaves detaching out of its description, since the model's call never comes back early.
