---
"@cloudflare/computer": patch
---

A replayable codemode run's `fetch` streams `response.body`, so code can read a response larger than `maxCapabilityBytes`, and the new `maxFetchBufferBytes` bounds `text()`, `json()` and the other readers that buffer it. See [Limits](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#limits).
