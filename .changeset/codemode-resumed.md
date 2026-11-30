---
"@cloudflare/computer": patch
---

`CodemodeBackend` takes an experimental `onResumed`, called when a run waiting in `ctx.interrupt()` starts again because its last waiting call was answered; see [Waiting for an answer](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#waiting-for-an-answer).
