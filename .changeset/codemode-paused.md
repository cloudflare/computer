---
"@cloudflare/computer": patch
---

Added an experimental `onPaused` hook to `CodemodeBackend` and a `paused` flag on `runtime.pending()` entries to report when a waiting run has finished releasing its isolate. See [Waiting for an answer](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#waiting-for-an-answer).
