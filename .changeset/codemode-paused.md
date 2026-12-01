---
"@cloudflare/computer": patch
---

`CodemodeBackend` takes an experimental `onPaused`, called once a run waiting in `ctx.interrupt()` has paused and released its isolate, and each call `runtime.pending()` lists says whether its run is `paused`; see [Waiting for an answer](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#waiting-for-an-answer).
