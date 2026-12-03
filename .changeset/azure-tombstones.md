---
'@cloudbitmaps/core': minor
'@cloudbitmaps/azure-blob': minor
'@cloudbitmaps/tools': patch
---

On Azure Blob, a purged registry row now stays as a `deleted: true` tombstone by default, so a create the client's retry sends late can no longer write a purged row, or a crypto-shredded wrapped key, back, and a first create whose own retry meets the tombstone of its own row is refused. `conditionalDelete` now means the storage half alone (deletes decided from a read of that object stay conditional); a new `removeRows` option (default `false`) decides whether the purge removes a row for good, and the registry reports `conditionalDelete` only when both are on. The cost of the default is about two requests per purged segment that had a retention policy in every later full sweep, or one on a sweep of its namespace. The retention sweep now judges a tombstone's grace by the storage service's clock in both modes, through the new optional `IRegistryDriver.rowAgeMs`, so a sweeper with a skewed clock cannot shorten it.
