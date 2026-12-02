---
'@cloudbitmaps/core': minor
'@cloudbitmaps/roaring': minor
'@cloudbitmaps/s3': minor
'@cloudbitmaps/azure-blob': minor
'@cloudbitmaps/gcs': minor
'@cloudbitmaps/tools': minor
---

A reader now refuses an object of a newer format with a request to upgrade (`.crbm format 1.<m> needs a newer reader; this build reads 1.0: upgrade @cloudbitmaps/core`), and refuses a `versionMinor` that is not the one its content needs. The version and flag gate runs before the reserved-byte and geometry checks and before any decryption, on every open and on the footer-only reads, so a newer object says "upgrade" where it used to report a damaged footer. The registry row reader is now a table of schemas, with one entry, and a row stamped with a newer schema is refused with the same request. No stored byte changes: every object and golden file written before still reads. A tool that writes `.crbm` bytes itself stamps `versionMinor` 0 in the preamble and the footer.
