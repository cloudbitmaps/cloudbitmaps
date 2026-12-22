---
'@cloudbitmaps/core': patch
'@cloudbitmaps/roaring': patch
---

The `export-segments` command leaves no `.part` temp file when closing a segment's file fails, keeps refusing a namespace whose folder is another's after an earlier segment of that namespace was discarded, and says in its refusals that only letter case makes two names one file (it already escapes a space, a `:`, a device name and a trailing dot).
