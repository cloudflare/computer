---
"@cloudflare/computer": patch
---

`CodemodeBackend` connects faster when many interrupted runs fail at once: it applies retention once for all of them, not once per run.
