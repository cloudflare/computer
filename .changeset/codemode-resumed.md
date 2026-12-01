---
"@cloudflare/computer": patch
---

Added an experimental `onResumed` hook to `CodemodeBackend` that fires when a paused run starts again after its waiting calls are answered. See [Waiting for an answer](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#waiting-for-an-answer).
