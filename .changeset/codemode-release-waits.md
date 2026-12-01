---
"@cloudflare/computer": patch
---

A codemode run that waits in `ctx.interrupt()` no longer keeps its Durable Object in memory for up to 15 minutes once it's released or killed: the stopped isolate's unanswered calls now end, and a released run still resumes with their answers; see [Waiting for an answer](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#waiting-for-an-answer).
