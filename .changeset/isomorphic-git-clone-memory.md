---
"@cloudflare/computer": patch
---

Pin the bundled isomorphic-git to 1.40.8 and patch it so clones and checkouts of large repositories hold less memory: pack indexing skips redundant inflates and copies, and checkout plans and writes the working tree one entry at a time.
