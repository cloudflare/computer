---
"@cloudflare/computer": patch
---

Add `codemodeError()`, which declares an error class that codemode modules export and code tests with `instanceof`, whichever host module threw it. See [Error classes](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#error-classes).
