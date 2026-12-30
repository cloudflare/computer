---
"@cloudflare/computer": patch
---

Accept `capnweb` 0.13 beside 0.12, so an app that uses 0.13, or `agents`, can share one copy with Computer. Replayable codemode runs still [refuse `Map`, `Set` and `RegExp`](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#values-a-run-can-pass), whichever version is installed.
