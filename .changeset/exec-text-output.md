---
"@cloudflare/computer": minor
---

`codemode:exec` now returns UTF-8 text from streams and `output()` by default and supports `await exec(argv).output()`. Pass `encoding: null` for [binary output](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#usage).
