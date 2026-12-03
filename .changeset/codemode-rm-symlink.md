---
"@cloudflare/computer": patch
---

Codemode's `node:fs` `rm` deletes a symbolic link, dangling or not, instead of failing with "cannot traverse symbolic link"; a link earlier in the path is still refused. See [Built-in filesystem](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#built-in-filesystem).
