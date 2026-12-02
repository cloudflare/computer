---
"@cloudflare/computer": patch
---

Added an `onPaused` hook on `CodemodeBackend` and a `paused` flag on `runtime.pending()` entries. They report when a waiting run finishes releasing its isolate. See [Waiting for an answer](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#waiting-for-an-answer).
