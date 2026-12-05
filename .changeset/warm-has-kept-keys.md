---
'@cloudbitmaps/core': patch
'@cloudbitmaps/roaring': patch
---

A warm read on any segment keeps the chunk cache keys it spells instead of spelling and hashing the same key on every call (cleartext 777.3 to 536.4 ns, encrypted 781.6 to 528.4 ns per warm `has()`); an intersect or an iterate over a warm cache keeps its keys too.
