---
"@cloudflare/remote-exec": minor
"@cloudflare/computer": minor
---

Commands started through remote-exec now run as the image's user unless they name one, and run as root only on an image that runs as root or sets `REMOTE_EXEC_ALLOW_ROOT=1`; see [Who commands run as](https://github.com/cloudflare/computer/blob/main/docs/20_remote_exec.md#who-commands-run-as).
