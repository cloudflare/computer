---
"@cloudflare/computer": patch
---

A codemode object's `field()` can hold other objects from the same module, which code reads as objects of their own, such as `server.$.describe()`. See [Fields, promises and streams](https://github.com/cloudflare/computer/blob/main/docs/17_isolate_javascript.md#fields-promises-and-streams).
