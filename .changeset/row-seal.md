---
'@cloudbitmaps/core': minor
'@cloudbitmaps/roaring': minor
'@cloudbitmaps/s3': minor
'@cloudbitmaps/azure-blob': minor
'@cloudbitmaps/gcs': minor
'@cloudbitmaps/tools': minor
---

The in-process keystore now binds a wrapped data key to its store id, namespace and segment, and an encrypted row is marked. `InProcessKeystore` takes a new `storeId` option (a logical store name, default `''`, never a bucket name; the default separates no stores) and seals each data key with associated data naming the key id, the store id, the namespace and the segment; a wrong store id, namespace or segment and a tampered wrapping are one `IntegrityError`. The registry row gains `sealVersion` (`1`), set only by the write that mints a segment's data key, stamped as row schema 6. An encrypted row an earlier release wrote (wrapped keys, no `sealVersion`) is refused with `UnsupportedError` naming the segment and the steps wherever a key is unwrapped or an encrypted object is opened, and still crypto-shreds, drops, sweeps and purges; `eraseId` on it is refused. Migrate by exporting with the release that wrote the data (the export writes encrypted segments in the clear), loading into a new prefix with this release, restoring retention and residency, and retiring the old prefix by crypto-shred.
