---
"@cloudflare/computer": patch
---

Paused or killed codemode runs no longer keep their Durable Object pinned in memory for up to 15 minutes. See [Waiting for an answer](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#waiting-for-an-answer).
