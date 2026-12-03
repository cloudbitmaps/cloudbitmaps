---
'@cloudbitmaps/core': minor
'@cloudbitmaps/azure-blob': minor
'@cloudbitmaps/tools': patch
---

On Azure Blob, a purged registry row now stays as a `deleted: true` tombstone by default, so a create the client's retry sends late can no longer write a purged row, or a crypto-shredded wrapped key, back. `conditionalDelete` now means the storage half alone (object deletes stay conditional); a new `removeRows` option (default `false`) decides whether the purge removes a row for good, and the registry reports `conditionalDelete` only when both are on. The cost of the default is one request per tombstone in every later full sweep. Where removal is on, the retention sweep judges the tombstone's grace by the storage service's clock, through the new optional `IRegistryDriver.rowAgeMs` and `ObjectRegistryStore.ageMs`, so a sweeper with a skewed clock cannot shorten it.
