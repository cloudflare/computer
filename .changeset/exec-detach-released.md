---
"@cloudflare/computer": patch
---

The `exec` tool's `detach` now waits until a waiting run is released, so its other calls in flight finish first, and stops reading the run's events as soon as it detaches, rather than holding one of the run's readers until the run next prints or ends.
