---
"@cloudflare/computer": patch
---

`iterator()` makes a codemode object member that returns an async iterator of values, one journaled host call per `next()`, which a resumed run continues from its last journaled state. See [Value iterators](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#value-iterators).
