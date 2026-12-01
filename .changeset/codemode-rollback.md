---
"@cloudflare/computer": patch
---

After a rollback to an earlier version, a replayable run started on this one fails a call it makes to an exported object, a fallback, a callable member or an iterator with an error code can catch, `Unknown codemode object` or `Unknown Workspace host module call`, rather than diverging. See [How replay works](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#how-replay-works).
