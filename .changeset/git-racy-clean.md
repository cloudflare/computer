---
"@cloudflare/computer": patch
---

Workspace git's `status`, `diff` and `add -A` now see a file rewritten with content of the same size in the same second it was staged, so the next commit no longer keeps the old content.
