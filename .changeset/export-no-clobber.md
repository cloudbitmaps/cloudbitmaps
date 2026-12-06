---
'@cloudbitmaps/core': patch
'@cloudbitmaps/roaring': patch
---

The `export-segments` command never writes one segment's file over another's within a run: a second segment that maps to a file the run already wrote (a letter-case variant, a name Windows folds) is recorded in `failed` and the first file is left as it was.
