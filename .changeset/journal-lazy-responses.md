---
"@cloudflare/computer": patch
---

Resuming a replayable codemode run no longer loads every journaled response into memory at once; each response is read when its call replays.
