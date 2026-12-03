---
'@cloudbitmaps/core': minor
'@cloudbitmaps/roaring': minor
'@cloudbitmaps/s3': minor
'@cloudbitmaps/azure-blob': minor
'@cloudbitmaps/gcs': minor
---

`IStorageDriver.list` now yields each object's `version` (the string `getTail` reports for it, read from the listing) and a storage driver that reports `conditionalDelete: true` must fill it; the conformance suite's `conditional delete` case fails one that does not. The generation collection a load runs, the retention sweep's collection under a tombstone and an erasure's collection on an active row take the versions from their one listing, before they re-prove the row, and delete each object under its version, so on a driver that applies the condition an object stored under a number after the listing is kept instead of deleted. The in-memory, S3, GCS and Azure Blob drivers report it.
