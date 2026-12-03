---
'@cloudbitmaps/s3': minor
'@cloudbitmaps/gcs': minor
'@cloudbitmaps/tools': patch
---

On S3 and GCS, the retention sweep's purge now judges a row's grace by the storage service's clock, through `IRegistryDriver.rowAgeMs` (S3's `Last-Modified` from a `HeadObject`, GCS's `updated` time, each against the response's `Date`), so a sweeper whose clock runs ahead of the grace can no longer purge a row a publish's resend would then write back, wrapped key included. The cost is one request per purged segment once its local grace has passed, which the cost model now counts (a purge is 5 reads with a conditional delete and 4 without); a response with a time missing or not well formed leaves the row and is counted in `purgeFaults`, so a host that omits `Date` or `Last-Modified` leaves every purge as a counted fault.
