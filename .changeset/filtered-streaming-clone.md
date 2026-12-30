---
"@cloudflare/computer": minor
---

Use protocol-v2 object filtering and streaming pack reads for depth-1 clones in `@cloudflare/computer/git` (default per-file limits: 26 MiB compressed / 64 MiB inflated, configurable via `maxBlobBytes`, `maxInflatedBlobBytes`, `onOversize`, and `discardBlobPacks`).
