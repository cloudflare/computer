---
"@cloudflare/computer": patch
---

`codemode:exec`'s `exec()` now gives up on starting a command when its call is aborted, such as while it waits for the workspace's lock.
