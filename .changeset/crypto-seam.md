---
'@cloudbitmaps/core': minor
'@cloudbitmaps/roaring': minor
'@cloudbitmaps/s3': minor
'@cloudbitmaps/azure-blob': minor
'@cloudbitmaps/gcs': minor
'@cloudbitmaps/tools': minor
---

A keystore now receives the segment a key is for, and an encrypted object's associated data is built in one place. `IKeystore.createDek(ctx)` and `openDek(wrapped, ctx)` take a `KeyContext`, `{ namespace?, segment }`; `Aead` gains `derive(info)` and `newWriteId()`; `CrbmCrypto` is plain data, `{ aead, ref, generation }`, and the `aadFor` export is removed. An encrypted object whose index does not open under the segment's key raises `SealMismatchError` (core's main entry), an `IntegrityError` with `reason: 'index-tag'` whose `name` and `errorKind` are `'IntegrityError'`, and an erasure deletes an object it cannot search only on that error. No stored byte changes: every object and golden file written before still reads and is written identically. A custom keystore adds the context parameter (and keys any cache on it); a custom `Aead` implements `derive` and `newWriteId`; a caller that reads an encrypted archive builds `CrbmCrypto` from the key, the segment and the generation.
