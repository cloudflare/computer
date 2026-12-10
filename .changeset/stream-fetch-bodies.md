---
"@cloudflare/computer": patch
---

The codemode backend now supports streaming response bodies via fetch() removing the existing limit imposed by `maxCapabilityBytes`. See [Limits](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#limits).
