---
"@cloudflare/computer": patch
---

`codemode:exec`'s `output()` now kills the command when its call is aborted, so cancelling a run no longer waits for its commands to exit on their own.
