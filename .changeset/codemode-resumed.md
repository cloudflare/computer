---
"@cloudflare/computer": patch
---

Added an `onResumed` hook on `CodemodeBackend`. It fires when a paused run starts again after its waiting calls get answers. See [Waiting for an answer](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#waiting-for-an-answer).
