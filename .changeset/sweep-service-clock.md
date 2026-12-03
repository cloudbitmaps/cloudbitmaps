---
'@cloudbitmaps/s3': patch
'@cloudbitmaps/gcs': patch
---

On S3 and GCS, the retention sweep's purge now judges a row's grace by the storage service's clock, through `IRegistryDriver.rowAgeMs` (S3's `Last-Modified` from a `HeadObject`, GCS's `updated` time, each against the response's `Date`), so a sweeper whose clock runs ahead of the grace can no longer purge a row a publish's resend would then write back, wrapped key included. The cost is one request per purged segment once its local grace has passed; a response with a time missing leaves the row.
