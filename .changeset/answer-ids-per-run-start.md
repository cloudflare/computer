---
"@cloudflare/computer": patch
---

The `callId` that `pending()`, `onWait` and `onPaused` give and `respond()` takes has a new shape that is unique to each start of a run, so an answer meant for an earlier run with the same run id is now refused with `ENOTWAITING`. Treat it as opaque: it no longer equals the `ctx.callId` a host module function gets, which hasn't changed. A run already waiting when you upgrade keeps its id.
