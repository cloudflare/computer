---
"@cloudflare/computer": patch
---

`CodemodeBackend`'s HTTP gateway can be a function that picks a `Fetcher` for each run from its `{ id, metadata }`; see [Network access](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#network-access).
