---
"@cloudflare/computer": patch
---

`CodemodeBackend` now fails a run waiting in `ctx.interrupt()` as soon as it connects after a deploy that leaves the run unable to resume, instead of listing it in `pending()` and accepting an answer that does nothing; `respond()` gives the reason for 30 days, and rolling the deploy back no longer recovers the run. [Which deploys do this](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#limits).
