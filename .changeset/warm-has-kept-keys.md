---
'@cloudbitmaps/core': patch
'@cloudbitmaps/roaring': patch
---

A warm `has()` keeps the chunk cache keys it spells instead of spelling and hashing the same long key on every call, which removes the extra cost an encrypted segment's longer version put on it.
