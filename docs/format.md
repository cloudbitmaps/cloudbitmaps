# The `.crbm` format

This page is the reference for what a CloudBitmaps generation looks like in storage: every byte of the object, the
registry row that points at it, and the rules a reader follows to stay safe when it meets bytes it does not
understand. It is for someone writing a reader or a port in another language, and for anyone reasoning about what a
version change means.

> **The compatibility promise is decided and takes effect with the library's 1.0 release.** Until then this page
> describes this release, and the object layout and the registry row can still change in a minor release; a store moves
> to such a release by exporting its segments and loading them again. [Versioning and
> compatibility](#11-versioning-and-compatibility) says what readers do and what the promise covers.

## Contents

1. [What a generation is](#1-what-a-generation-is)
2. [The preamble](#2-the-preamble)
3. [The chunk payload region](#3-the-chunk-payload-region)
4. [The extension block](#4-the-extension-block)
5. [The index](#5-the-index)
6. [The footer](#6-the-footer)
7. [Checksums](#7-checksums)
8. [Encryption at rest](#8-encryption-at-rest)
9. [Identity: fingerprint, pins and the known-generations ledger](#9-identity-fingerprint-pins-and-the-known-generations-ledger)
10. [The registry row, schemas 5 and 6](#10-the-registry-row-schemas-5-and-6)
11. [Versioning and compatibility](#11-versioning-and-compatibility)
12. [Reserved fields and the questions they wait on](#12-reserved-fields-and-the-questions-they-wait-on)
13. [The golden corpus](#13-the-golden-corpus)

## How to read this page

Every statement here is read from the code in `packages/core/src` (the `.crbm` codec in
[`core/crbm/`](../packages/core/src/core/crbm/format.ts), the registry codec in
[`drivers/_shared/registry.ts`](../packages/core/src/drivers/_shared/registry.ts)), and every file in
[`tests/golden/`](../tests/golden) decodes as this page describes. Two labels separate what a port may
rely on from what this release happens to do:

- **Layout** is the format itself: the byte positions, widths and meanings a port reads and writes.
- **Writer today** and **Reader today** are the behaviour of this release's code: what it writes, and what it checks
  or refuses. A later minor release can write other values where the layout allows them, and a reader of your own
  should accept what the layout allows, not only what the writer happens to write. Where a reader today is stricter
  than the layout needs, the text says so.

Notation. `u8`, `u16`, `u32` and `u64` are unsigned integers, **little-endian** throughout. `a ‖ b` is the bytes of
`a` followed by the bytes of `b`. A **varint** is an unsigned LEB128 integer of at most 5 bytes whose value fits in 32
bits: seven bits per byte, low bits first, the high bit of a byte set when another byte follows. Offsets are from the
start of the object, and the first byte is offset 0. A writer writes the shortest varint, and a reader refuses a
longer encoding of the same value (a last byte of zero after a continuation byte, `80 00` for 0).

## 1. What a generation is

A **segment** is a named set of 32-bit ids. Its data lives in **generations**: each is one immutable object holding
the whole set as it was at one load. A load writes a new generation and then moves the segment's pointer (a field of
its registry row, [section 10](#10-the-registry-row-schemas-5-and-6)) to it with a compare-and-swap. The library never
changes an object after it is complete: an erasure or a later load writes another generation.

**Object key.** Layout of the key on an object store (S3, GCS, Azure Blob):

```
<prefix><namespace>/segments/<segment>.<generation>.crbm
```

- `<prefix>` is the caller's key prefix with no leading or trailing slash, followed by `/`, or nothing when there is
  none.
- `<namespace>` and `<segment>` are the caller's names, each encoded with the object-key name codec: every character
  outside `A-Z a-z 0-9 . _ : -` is written as `%XX` for each of its UTF-8 bytes (uppercase hex), `%` itself is written
  `%25`, and a **leading** `_` is written `%5F`. A name that is exactly `.` or `..` has every dot written `%2E`, so a
  key never holds a path component that a file tool or a hierarchical store would resolve. An absent namespace is the
  literal `_default`; the leading-underscore rule is what keeps a caller's own `_default` (written `%5Fdefault`) from
  reaching it. A name is at most 256 characters, measured on the longer of its key encoding and its path encoding.
- `<generation>` is a non-negative integer in canonical decimal: no sign, no leading zeros. A key whose middle is not
  canonical, or that names another segment sharing the prefix, is not a generation of this segment.

The local-filesystem driver stores the same object at `<root>/<namespace>/segments/<segment>.<generation>.crbm`, with
a path-safe variant of the codec (it also escapes `:`, a Windows device-name stem and a trailing dot); the `.` and
`..` rule applies to both.

**Layout.**

```
offset 0                                                             size-104         size
 │                                                                       │               │
 ▼                                                                       ▼               ▼
 ┌──────────┬────────────────────────────┬──────────────┬─────────────┬────────────────┐
 │ preamble │ chunk payloads             │ extension    │ index       │ footer         │
 │ 8 bytes  │ one per non-empty chunk,   │ block        │ one entry   │ 104 bytes,     │
 │ §2       │ ascending by chunk key     │ (optional)   │ per chunk   │ fixed          │
 │          │ §3                         │ §4           │ §5          │ §6             │
 └──────────┴────────────────────────────┴──────────────┴─────────────┴────────────────┘
            ▲                            ▲              ▲
            offset 8                     payloads end   footer.indexOffset
                                         here (the block's start when
                                         there is a block)
```

A reader opens an object from its **tail**: it reads the last bytes of the object (the library asks for 256 KiB by
default, which holds the footer, the index and any extension block for nearly every object) and finds everything else
from the footer. The footer says where the index is; the extension block, when the footer's flag says there is one,
ends exactly where the index begins; payloads are read later, one range each, from offsets the index gives. This is
why the index and the footer sit at the end: their offsets are not known until every payload has been written, so a
writer streams payloads with constant memory and writes the index last.

**The chunk model.** A 32-bit id is split in two: its top 16 bits are the **chunk key** (0 to 65,535) and its low 16
bits are the **remainder**. A generation stores one payload per chunk that holds at least one id; an empty chunk is
never written. A generation with no chunks at all is valid: its object is the 8-byte preamble, an empty index and the
footer, 112 bytes.

**Size of an object.** The smallest object is 112 bytes (preamble plus footer). Offsets and lengths are `u64`, so an
object can pass 4 GiB. Fields that hold a size are read as JavaScript safe integers (up to 2^53 − 1); a reader in
another language should refuse a value past what it can represent exactly.

## 2. The preamble

The first 8 bytes of the object.

| Offset | Width | Field | Meaning |
|---:|---:|---|---|
| 0 | 4 | `magic` | the ASCII bytes `CRBM`: `43 52 42 4D` |
| 4 | 1 | `versionMajor` | the format's major version; 1 |
| 5 | 1 | `versionMinor` | the format's minor version, the minimum a reader needs ([section 11](#11-versioning-and-compatibility)); 0 |
| 6 | 2 | `reserved` | written as zero |

- **Layout.** The footer repeats `magic`, `versionMajor` and `versionMinor`, and the footer is the authority: a reader
  needs the preamble only to recognise a file from its first bytes. Chunk payloads start at offset 8.
- **Writer today.** Writes `CRBM`, 1, the object's stamp (0) and two zero bytes.
- **Reader today.** Compares the first six bytes with the footer, and refuses a disagreement with an `IntegrityError`;
  refuses a non-zero byte 6 or 7 with an `IntegrityError`. Both checks run only when its first read happens to cover
  offset 0 (an object that fits in the tail read); a larger object is opened without looking at the preamble, and the
  reader makes no request to check it, so its bytes 6 and 7 stay unread (documented, not checked). The preamble is
  covered by no checksum and no AEAD: it constrains nothing, and no fingerprint depends on it. A port that reads the
  front of an object must refuse the same bytes.

## 3. The chunk payload region

The chunk payloads sit between the preamble and the extension block (or the index, when there is no block). Each is a
byte range that the index describes by offset and length ([section 5](#5-the-index)); nothing in the region says where
one payload ends.

- **Writer today.** Payloads follow one another with no gap, in ascending chunk-key order, starting at offset 8. The
  region ends at `indexOffset` or, with an extension block, at the block's first byte.
- **Reader today.** Takes each payload's position from the index, and requires the payloads to be adjacent: the first
  starts at offset 8, each starts where the previous ended (every index `gap` is 0, [section 5](#5-the-index)), and the
  last ends exactly where the region does, at the extension block's first byte or, with no block, at `indexOffset`. An
  object with no chunks has an empty region, so its index starts at offset 8 or, with a block, the block does. An object
  with a gap, or with bytes between the last payload and the region's end, is refused with an `IntegrityError`: bytes the
  index does not name are bytes nothing authenticates, and a footer that covers them is free input to an object's
  fingerprint ([section 9](#9-identity-fingerprint-pins-and-the-known-generations-ledger)). A port must refuse the
  same layouts.

**What a payload is.** The footer's `payloadCodecId` ([section 6](#6-the-footer)) says which codec wrote the payloads.
The only id defined is **1, Roaring portable**. A payload under codec 1, cleartext, is the standard **portable
serialization of a 32-bit Roaring bitmap**, as the
[Roaring format specification](https://github.com/RoaringBitmap/RoaringFormatSpec) defines it, holding the chunk's
**remainders** (values 0 to 65,535). Any Roaring library reads it with its ordinary portable deserializer; the id is
`(chunkKey << 16) + value` for each value in the bitmap.

Because every value is below 65,536, a payload holds exactly one container, under container key 0. In the portable
format that gives three shapes:

| Container | When | Bytes of the payload |
|---|---|---|
| array | up to 4,096 values, unless a run is smaller | `3A 30 00 00` ‖ `01 00 00 00` ‖ `00 00` ‖ `u16(card−1)` ‖ `10 00 00 00` ‖ the values as ascending `u16` |
| bitset | more than 4,096 values, unless a run is smaller | the same 16-byte header ‖ 8,192 bytes (65,536 bits) |
| run | when its body is strictly smaller than the array's (up to 4,096 values) or the bitset's (more than 4,096), below | `3B 30 00 00` ‖ `01` ‖ `00 00` ‖ `u16(card−1)` ‖ `u16(runs)` ‖ for each run `u16(start)` ‖ `u16(length−1)` |

**Reading the table (the layout, for writer and reader).** Every integer is little-endian. A **run** is a maximal
sequence of consecutive values, so two runs never touch, and the runs are written in ascending order; `runs` counts
them. In a bitset, value `v` is bit `v mod 8` of byte `v div 8` of the body, counting from the least significant bit; a
bitset body is always all 8,192 bytes. The array and bitset headers are 16 bytes and the run header is 11 bytes before
its run list, so a payload is `16 + 2 · cardinality`, 8,208 or `11 + 4 · runs` bytes long.

**Writer rules (writer today).** The writer never writes touching or overlapping runs. A payload is never empty: a chunk
with no ids is not written, and a writer of your own must not write a zero-length payload.

**Reader rules (reader today).** A reader of this library refuses touching and overlapping runs in a payload it is
given. The store's layout check reads a zero-length payload as the empty bitmap, so one that arrives is not refused
here; a writer of your own should not rely on that.

**Which shape the writer picks (writer today).** The choice is Roaring's, made on the size of the container *body*, not
of the whole payload: a run body is `2 + 4 · runs` bytes, an array body `2 · cardinality`, a bitset body 8,192. A
container with at most 4,096 values is an array unless `2 + 4 · runs` is strictly smaller than `2 · cardinality`; a
container with more than 4,096 values is a bitset unless `2 + 4 · runs` is strictly smaller than 8,192. Either way it
is a run only when the run body is strictly smaller: where the run and the array are equal (`cardinality = 2 · runs + 1`:
three consecutive values, or five in two runs) the array stays, and a run body (`2 + 4 · runs`, never a multiple of 4)
cannot equal a bitset body. So the golden file's key 7, all 65,536 values in one run, is a 15-byte run payload. The run payload has no 4-byte offset header, so a run payload
is 7 bytes smaller than an array payload with the same body size; a port that compares whole payloads would pick the
run at those ties and write other bytes than the golden file. The writer also removes any run form a bitmap arrived in
before it chooses, so the bytes depend on the set alone. A reader accepts all three shapes whichever a writer chose.

The array and bitset headers are the cookie `12346` (`0x303A`), a container count of 1, the container's key (0) and
`cardinality − 1`, then the offset to the body (16). The run form is the cookie `12347` (`0x303B`, whose upper half
holds `count − 1 = 0`), one byte of run flags (bit 0 set), the key and `cardinality − 1`; with fewer than four
containers the portable format has no offset header. The golden file `v1.0-load.crbm`
([section 13](#13-the-golden-corpus)) holds all three: a 4-value array is 24 bytes, a 4,097-value bitset is 8,208, and
1,000 consecutive values as one run is 15; its chunks of 3 consecutive values and of 5 values in two runs sit at the
ties and are stored as arrays (22 and 26 bytes).

- **Element width.** The footer's `elementWidth` is 32: ids are 32-bit and split 16/16 as above. 64 is reserved for a
  future major version ([section 12](#12-reserved-fields-and-the-questions-they-wait-on)).
- **Container codec.** The footer's `containerCodec` is 0, *none*: the payload is the codec's bytes as they are, with
  no further transform. Any other value is refused.
- **Cardinality.** The index records each chunk's cardinality, between 1 and 65,536 ([section 5](#5-the-index)). The
  codec's own count is not compared with it when a payload is decoded: a payload whose bits disagree with its entry
  decodes to what it holds, and `count()` still answers the entry's number. A writer of your own must write them equal.
- **Decoding limits.** A reader of this library refuses a payload longer than 1 MiB, and checks a payload's structure
  before it hands the bytes to a decoder, because a decoder that checks only that it does not read past the buffer (CRoaring's, for one) accepts shapes that are not a bitmap.
  **Reader today, refused:** containers out of ascending key order; array values not strictly ascending; runs that are
  not ascending, that overlap or touch, or that leave their container; a run container with no runs; a bitset whose
  popcount is not its stated cardinality; a run container whose stated cardinality is not what its runs cover; an entry
  in an offset header that is not where its container starts; and any value above 65,535, which means any container key
  other than 0. **Reader today, refused:** bytes after the end of the bitmap inside a stored payload (a stored chunk is
  decoded under "the bytes are exactly one bitmap", one length comparison per decode; an encrypted payload is checked
  after it opens). **Reader today, accepted:** a payload whose count disagrees with its index entry (above). A port
  that accepts bytes after a bitmap reads objects this library refuses.
- **Encrypted.** An encrypted payload is `nonce ‖ ciphertext ‖ tag` in place of the bytes above
  ([section 8](#8-encryption-at-rest)): 28 bytes longer than the cleartext payload.

The codec is a field of the container, not of the format: `.crbm` is a shared container, and only the payload bytes
belong to a codec. The intent is that an id is never reused for another codec, and none is reserved for a codec that
does not exist; a later minor may add one, which raises the stamp so an older reader refuses it
([section 11](#11-versioning-and-compatibility)).

## 4. The extension block

An optional block between the last payload and the index. It holds typed sections the object may carry; today the one
section type is a generation's metadata.

**Layout.**

```
                  ┌── sections: 0 or more, strictly ascending by type ──┐┌──────── trailer, 12 bytes ────────┐
 ... payloads ... │ type u8 │ length u32 │ body │ type u8 │ length u32 │ ... ││ sectionsLength u32 │ crc u32 │ "CRBX" │ index ...
                  └──────────────────────────────────────────────────────┘└────────────────────────────────────┘
                  ▲ extStart = indexOffset − 12 − sectionsLength            ▲ indexOffset − 12                   ▲ indexOffset
```

| Part | Width | Meaning |
|---|---:|---|
| section `type` | 1 | the section's type; 0 is not a type |
| section `length` | 4 | the byte length of the body |
| section body | `length` | the section's bytes |
| trailer `sectionsLength` | 4 | the total length of all the sections, headers included, not counting the trailer |
| trailer `crc` | 4 | CRC32C ([section 7](#7-checksums)) of the sections ‖ `sectionsLength` (the bytes `[extStart, indexOffset − 8)`) |
| trailer `magic` | 4 | the ASCII bytes `CRBX`: `43 52 42 58` |

- **Presence.** The block is present exactly when the footer's `FLAG_EXTENSION` flag (bit 3, `0x08`) is set. A reader
  finds it from `indexOffset` alone: the trailer is the 12 bytes before the index, and `extStart` follows from
  `sectionsLength`. Chunk payloads end at `extStart`. A writer sets the flag only when there is something to put in the
  block, so an object with no metadata is the same bytes as an object written without the mechanism, under the same write
  identity ([section 6](#6-the-footer)).
- **Size cap.** `sectionsLength` is at most **4,096** bytes (4 KiB), the sections only. A reader refuses a larger block
  from the trailer alone. A 1.x writer stays within the cap
  (question 12 of [section 11](#11-versioning-and-compatibility)).
- **Sections.** The sections fill the region `[extStart, indexOffset − 12)` exactly. Types are in strictly ascending
  order: type 0, a repeated type and a type out of order are all refused. A section may not run past the region. **A
  reader skips the body of a section type it does not know** (after checking its header, its order and its length), so
  a section must be safe to ignore. A meaning every reader has to understand needs a footer flag bit of its own, which
  an older reader refuses ([section 6](#6-the-footer)).
- **Reader today.** When the flag is set, the block must be wholly valid, and a reader raises an `IntegrityError` for a
  flag with no room for a block, a trailer without `CRBX`, a block over the cap or out of bounds, a bad CRC, a section
  header that is cut off, a section out of order or running past the block, and metadata that breaks its rules. A reader
  reads the block together with the index, from the tail read or from the same range read, and makes one more request
  only when the tail ends inside the block.
- **What the block does not carry.** In a cleartext object the footer's CRC does not cover the block's bytes
  ([section 7](#7-checksums)), and on a cleartext object nothing stops whoever can write the object from removing the
  block and clearing the flag: the object then reads as one with no metadata. Removing the block changes the object's size
  and footer, so its fingerprint changes too, and a row's summary records the generation's metadata, so a row with a
  usable summary refuses the edited object. An encrypted object cannot be edited so: its sealed-metadata flag is in the
  authenticated header ([section 8](#8-encryption-at-rest)).

**Section type 1: the generation's metadata.** A flat record of string and finite-number values, at most 1 KiB, stored
as its **canonical JSON** in UTF-8.

- The canonical form is RFC 8785 (the JSON Canonicalization Scheme) for one flat object of string and finite-number
  values: keys sorted by UTF-16 code unit, strings escaped as ECMAScript's `JSON.stringify` escapes them, numbers
  written as ECMAScript's `Number.prototype.toString` writes them (`-0` is `0`, `1e21` is `1e+21`, `5e-7` stays
  `5e-7`), and no whitespace. A language's ordinary JSON writer differs in places (Python writes `1e-07`; Go and Rust
  sort keys by code point), so [`tests/golden/metadata-canonical.json`](../tests/golden/metadata-canonical.json) holds
  vectors to check a port against.
- A reader accepts the bytes only if they are **exactly** the canonical form of a non-empty record: whitespace, a key
  out of order or listed twice, or a number or escape spelled another way is refused. A generation with empty metadata
  carries no block at all.
- The rules: at most 1,024 bytes of canonical JSON, braces and quotes included; keys non-empty, well-formed UTF-16, at
  most 128 UTF-8 bytes each, and not `__proto__`; values strings (well-formed UTF-16) or finite numbers; no nesting.
- Encrypted, the body is `nonce(12) ‖ ciphertext ‖ tag(16)` under the segment's key with the metadata scope of the
  associated data ([section 8](#8-encryption-at-rest)): between 35 and 1,052 bytes (a reader's framing check admits
  29 and up, and the canonical-form check refuses the rest once the body is opened).

## 5. The index

The index is a run of entries, one per chunk, in ascending chunk-key order. It is found from the footer's `indexOffset`
and `indexLength` and fills its region exactly.

**Entry layout.** An entry is four varints and a fixed `u32`:

| Field | Encoding | Meaning |
|---|---|---|
| `keyDelta` | varint | this chunk's key minus the previous entry's key; for the first entry the previous key is 0, so the first entry's delta is its key |
| `gap` | varint | the number of bytes between the end of the previous payload and the start of this one; for the first entry the previous end is 8, the end of the preamble |
| `length` | varint | the length of the stored payload in bytes |
| `cardinality` | varint | the number of ids in the chunk, 1 to 65,536 |
| `crc32c` | `u32` | CRC32C of the stored payload bytes ([section 7](#7-checksums)) |

A decoder keeps two running values, `key = 0` and `end = 8`, and for each entry computes:

```
key    = key + keyDelta
offset = end + gap
end    = offset + length
```

so the payload is the bytes `[offset, offset + length)`. The CRC is fixed-width because a CRC is high-entropy and does
not shrink as a varint; the cardinality is a varint because 65,536 does not fit a `u16`.

- **Size.** An entry is 8 to 24 bytes: four varints of 1 to 5 bytes each, plus 4. The index of a generation of `n`
  chunks is the sum of its entries; there is no header, count or terminator, so the decoder reads until it has consumed
  `indexLength` bytes exactly, and a partial trailing entry is an error.
- **Ordering.** Keys strictly ascend: after the first entry a `keyDelta` of 0 is a duplicate and is refused; a key past
  65,535 is refused. A generation has at most 65,536 entries.
- **Writer today.** `gap` is always 0, so each payload starts where the previous one ended.
- **Reader today.** Refuses an entry whose `gap` is not 0, and an index whose last payload does not end where the
  payload region does ([section 3](#3-the-chunk-payload-region)). Refuses a varint written longer than it needs to be.
  Refuses an entry whose `length` is 0 (cleartext) or under 28 (encrypted, the
  nonce and tag), or over the payload cap (1 MiB, plus 28 on an encrypted object); whose `cardinality` is outside 1 to
  65,536; or whose payload would end past the payload region. Payloads are adjacent, so they ascend and cannot overlap. A reader refuses an index region over 8 MiB, and sizes its tables from the region's length, never from a
  count the bytes claim.
- **Where the reader finds it.** From the footer: the index is `[indexOffset, indexOffset + indexLength)`. It must start
  at or after offset 8 and end exactly at `size − 104`, where the footer begins: bytes between the index's end and the
  footer, which the writer does not write, are refused with an `IntegrityError`.
- **Encrypted.** The stored index is the AES-256-GCM ciphertext of the entries above, the same length as the
  plaintext, with the nonce and tag in the footer ([section 8](#8-encryption-at-rest)). The index CRC is over the stored
  (encrypted) bytes. Each entry's `crc32c` covers the stored payload, the nonce and tag included.

## 6. The footer

The last 104 bytes of the object. Its position is fixed, so a reader finds it from the object's size alone.

| Offset | Width | Field | Type | Meaning |
|---:|---:|---|---|---|
| 0 | 8 | `indexOffset` | `u64` | where the index begins |
| 8 | 8 | `indexLength` | `u64` | the byte length of the index region as stored |
| 16 | 4 | `indexCrc32c` | `u32` | CRC32C of the stored index bytes |
| 20 | 4 | `flags` | `u32` | feature bits, below |
| 24 | 2 | `payloadCodecId` | `u16` | which codec wrote the chunk payloads; 1 is Roaring portable |
| 26 | 1 | `elementWidth` | `u8` | bits per id; 32 |
| 27 | 1 | `containerCodec` | `u8` | a transform over each payload; 0 is none |
| 28 | 1 | `versionMajor` | `u8` | the format's major version; 1 |
| 29 | 1 | `versionMinor` | `u8` | the minimum minor a reader needs ([section 11](#11-versioning-and-compatibility)); 0 today |
| 30 | 2 | `reserved2` | `u16` | reserved; written as zero, and refused when not |
| 32 | 8 | `generation` | `u64` | the generation number the object was written as |
| 40 | 12 | `indexNonce` | bytes | the index's AEAD nonce when encrypted; on a cleartext object, the write's identity: 12 bytes its writer drew once for the object |
| 52 | 16 | `indexTag` | bytes | the index's AEAD tag when encrypted; on a cleartext object, written zero, and refused when not |
| 68 | 16 | `writeId` | bytes | an encrypted object's write id (16 random bytes, never zero); zero on a cleartext object, and a reader refuses the other case |
| 84 | 4 | `chunkCount` | `u32` | the number of index entries; zero when encrypted |
| 88 | 8 | `totalCardinality` | `u64` | the sum of every entry's cardinality; zero when encrypted |
| 96 | 4 | `footerCrc32c` | `u32` | CRC32C of footer bytes `[0, 96)` |
| 100 | 4 | `endMagic` | bytes | the ASCII bytes `CRBM` |

**Flags.** `flags` is a `u32` of independent bits:

| Bit | Mask | Name | Meaning |
|---:|---:|---|---|
| 0 | `0x01` | `FLAG_ENCRYPTED` | the payloads, the index and any metadata section are sealed ([section 8](#8-encryption-at-rest)) |
| 1 | `0x02` | reserved | no meaning; a writer leaves it clear. No release has set it, so a later minor may assign it, like bits 4 to 31 |
| 2 | `0x04` | `FLAG_LITTLE_ENDIAN` | integers are little-endian; set by every writer, and a reader refuses an object without it |
| 3 | `0x08` | `FLAG_EXTENSION` | an extension block sits before the index ([section 4](#4-the-extension-block)) |
| 4 | `0x10` | `FLAG_SEALED_METADATA` | an encrypted object's extension block holds its sealed metadata section: set by the writer exactly when it writes that section, never on a cleartext object (a reader refuses it there). It is in the header the index's authentication covers, so an encrypted object has the section if and only if this bit is set, and a reader refuses either mismatch with an `IntegrityError` |
| 5 to 31 | | reserved | no meaning; a writer leaves them clear |

**The rule for an unknown bit.** A reader refuses an object that sets a bit it does not know, with an
`UnsupportedError`, rather than read past what it cannot see. This holds for the reserved bits 1 and 5 to 31 today. A
bit added later therefore means "a reader that does not understand this must stop", which is the mechanism for a change
that cannot be ignored. (A change that can be ignored is a new extension section type.)

**Field rules.**

- **`indexOffset`, `indexLength`.** Together they bound the index ([section 5](#5-the-index)). A reader refuses a value
  past 2^53 − 1.
- **`payloadCodecId`.** A reader accepts the ids it can decode (today only 1) and refuses any other with an
  `UnsupportedError` that names the id, so a reader built for one codec fails closed on another's generation.
- **`elementWidth`.** A reader refuses any value but 32 with an `UnsupportedError`. A 64-bit generation is a future
  major version, not a silent minor one.
- **`containerCodec`.** A reader refuses any value but 0.
- **`versionMajor`.** A reader refuses any value but its own major version, 1, with an `UnsupportedError` ([section
  11](#11-versioning-and-compatibility)).
- **`versionMinor`.** The minimum reader version of the object's content, 0 today. A reader refuses a value above the highest
  minor it reads with an `UnsupportedError`, and one that is not the minimum its content implies with an `IntegrityError`
  ([section 11](#11-versioning-and-compatibility)).
- **`reserved2`.** Written as zero; a reader refuses a non-zero value with an `IntegrityError`, and so must a port.
- **`generation`.** The number in the object's key; a generation is self-describing. A reader opening an object under a
  key refuses it with an `IntegrityError` when the footer names another generation. A value past 2^53 − 1 is refused.
- **`indexNonce`, `indexTag`.** Encrypted: the index's nonce and tag ([section 8](#8-encryption-at-rest)). Cleartext:
  `indexNonce` is the write's identity, 12 bytes the writer draws once for the object from its entropy source (random
  by default, injectable) and does not
  derive from the object's content, so two writes of the same ids at the same number carry different ones; `indexTag`
  is written zero. A reader does not interpret `indexNonce` on a cleartext object: it accepts any value, an
  all-zero one included (every object written before the identity existed has one, and so does one written with zero
  entropy), so a port must not refuse a value there. It refuses a non-zero `indexTag` on a cleartext object with an
  `IntegrityError`. A writer that cannot draw the 12 bytes writes nothing.
- **`writeId`.** An encrypted object's write id: 16 bytes, never all zero, drawn from the `Aead`'s own CSPRNG
  exclusive-or'd with 16 bytes of the injected entropy. It is a part of the object's fingerprint, derives the object's
  key and is in every associated data (below). A cleartext object's slot is all zero bytes; a reader refuses a zero write
  id on an encrypted object and a non-zero one on a cleartext object with an `IntegrityError`, and so must a port. The
  wrapped keys live in the registry row, not in the object.
- **`chunkCount`, `totalCardinality`.** Cleartext: the number of index entries and the sum of their cardinalities, and a
  reader checks both against the index (a mismatch is an `IntegrityError`); the library's `count()` answers from the row's
  summary or from the index's sum. Encrypted: both are zero, so neither number is stored, and a reader refuses an
  encrypted footer whose values are not zero; the reader derives both from the decrypted index. Zero is not secrecy: see
  what a reader without the key can read ([section 8](#8-encryption-at-rest)).
- **`footerCrc32c`.** Covers footer bytes `[0, 96)`: every field above, the CRC of the index (and through it every
  entry's CRC), the flags, the generation, the nonce (a cleartext object's write identity included) and the tag. It **does not cover** the CRC field itself, the
  `endMagic`, the preamble, or the extension block. A reader checks `endMagic` and then this CRC before it trusts any
  other footer field.

**What the footer CRC leaves free.** The CRC is linear, so a field a reader ignored would let four chosen bytes make it
equal any value, and the CRC, with the object's size, is the object's fingerprint ([section 9](#9-identity-fingerprint-pins-and-the-known-generations-ledger)).
The reader therefore refuses the ignorable bytes no writer writes: `reserved2`, a zero `writeId` on an encrypted object and a non-zero one on a cleartext object, a cleartext `indexTag`, an index that
does not end at the footer, and, in the object, the preamble's bytes 6 and 7 (when the first read covers them), a payload
gap and bytes after a bitmap. Two different readings follow, by what the reader does with the footer.

- **At an open.** On an encrypted object nothing in the footer is free after those checks: the interpretation header and the write id are authenticated, the nonce and tag are the index's AEAD inputs, `chunkCount` and `totalCardinality` must be zero, the CRC of the index is the ciphertext's, `indexOffset` and `indexLength` are fixed by the object's size, and `generation` must equal the key's. An open does not authenticate the bodies of extension sections of types 2 to 255; adding or changing one changes the object's size, and so its fingerprint. A cleartext object also leaves its 12-byte `indexNonce` free, by design, since it is the write's identity.
- **Footer only.** A comparison that reads only the footer (a fingerprint compare) runs the same footer checks as the
  open's first steps, and no more: the version and flag gate, then `reserved2`, the `writeId` rule, a cleartext `indexTag` and the index geometry (the index
  region ends where the footer begins), after the end magic and the CRC. It reads no
  index and no body, so on an encrypted object the extension bit of `flags`, `elementWidth`, `payloadCodecId`, `containerCodec`,
  `chunkCount`, `totalCardinality`, `indexNonce`, `indexTag` and `indexCrc32c` are free CRC input. So is `generation`, on either kind of object: a read that names a generation (`readFooter`) refuses a footer whose `generation` differs, but a fingerprint compare does not parse it and binds it only through the footer's CRC, which covers those bytes. An encrypted object's `writeId` is part of what a fingerprint compares. A footer-only comparison
  identifies the footer and proves nothing about the body, and a chosen match is a calculation. A port that does a
  footer-only comparison must refuse the same fields and geometry, and must use the result only to decide whether to keep, skip,
  delete or move onto an object, never to serve a member from it.

**Check order today.** The object's size and at least 112 bytes, then `endMagic`, then `footerCrc32c`, then the version and flag gate ([section 11](#11-versioning-and-compatibility)): `versionMajor`, `versionMinor` against
the highest minor the reader reads, the little-endian flag, unknown flag bits; then `reserved2`, the `writeId` rule, a cleartext
`indexTag`, `indexOffset` and `indexLength` each as a safe integer, and that the index ends where the footer begins (a
footer-only read stops here; `readFooter` then compares `generation` with the number asked for, which a fingerprint compare does not); then (a missing key on an encrypted object is a `ValidationError`), `elementWidth`,
`payloadCodecId` and `containerCodec`, the other two `u64` fields (`totalCardinality`, `generation`) each as a safe
integer, (a key given for an object that is not encrypted is an `IntegrityError`), the index start and cap, the preamble
against the footer and its bytes 6 and 7 (when the first read covers offset 0), the index CRC, the index's decryption,
the extension block, then `versionMinor` against `minimumMinor`.

## 7. Checksums

Every checksum in the object is **CRC-32C** (Castagnoli): polynomial `0x1EDC6F41` (reflected `0x82F63B78`), initial
value `0xFFFFFFFF`, input and output reflected, final XOR `0xFFFFFFFF`. It is the checksum SSE 4.2, iSCSI and Btrfs use.
The check value is `CRC32C("123456789") = 0xE3069283`. A stored CRC is a little-endian `u32`; a fingerprint writes it
in decimal. The library's implementation is a table-driven one in plain TypeScript (slicing by 8); the output is the
standard algorithm's.

| Checksum | Stored at | Covers | Checked |
|---|---|---|---|
| per-chunk CRC | the index entry's last 4 bytes | the payload exactly as stored: for an encrypted object, `nonce ‖ ciphertext ‖ tag` | before a payload is decrypted or deserialized |
| index CRC | footer offset 16 | the index region exactly as stored (ciphertext when encrypted) | when an object is opened |
| extension CRC | the block's trailer, bytes 4 to 7 | the sections ‖ `sectionsLength` | when an object with the flag is opened |
| footer CRC | footer offset 96 | footer bytes `[0, 96)` | first, when an object is opened |

The chain of commitment: the footer CRC covers the index CRC, the index CRC covers every entry, and each entry holds
its payload's CRC. So the footer CRC commits, as far as a CRC can, to every id and to the object's shape. A CRC detects
damage; it does not authenticate. Whoever can write the object can write a consistent set of CRCs, and the AEAD of an
encrypted object ([section 8](#8-encryption-at-rest)) is what authenticates there, but only what it seals: the payloads,
the index and the metadata. The footer's fields, the presence of the extension block and its framing are not
authenticated.

## 8. Encryption at rest

An object is encrypted or it is not, as a whole: the footer's `FLAG_ENCRYPTED` bit says which, and a segment's
objects are all one or all the other (a historical exception: an earlier release's cleartext publish that raced a
segment's first keyed load can leave a cleartext object beside encrypted ones, and a reader refuses it). A reader opening an encrypted object needs the segment's data key; one that is
given a key for an object that is not encrypted refuses the object with an `IntegrityError`, and one that is not given
a key for an encrypted object raises a `ValidationError`.

**The cipher.** AES-256-GCM with a 12-byte nonce and a 16-byte tag. A segment has a 32-byte data key
(DEK), shared by every generation, but the DEK seals nothing: it is a key-derivation key. Each object is sealed under a
key derived for that one write (below), which seals no more than that object's chunks, its index and its metadata, and a
summary key seals one summary per publish, so no key comes near the count at which random nonces stop being safe.
The nonce is the sealer's: the library's own sealer draws it at random for each seal; the sealer is injectable, and the
golden file uses a counter so its bytes repeat. A custom `Aead` whose `derive` ignores its input gives that guarantee
back, and its keys keep the 2^32-message guidance ([the encryption guide](guide/encryption.md)).

**What is sealed**, each as its own AEAD message:

| Part | Stored form | Nonce and tag |
|---|---|---|
| each chunk payload | `nonce(12) ‖ ciphertext ‖ tag(16)` in place of the payload | inline, at the ends of the payload |
| the index | the ciphertext alone, in the index region | the footer's `indexNonce` and `indexTag` |
| the metadata section | `nonce(12) ‖ ciphertext ‖ tag(16)` as the section body | inline |
| the registry summary | base64 of `nonce(12) ‖ ciphertext ‖ tag(16)` ([section 10](#10-the-registry-row-schemas-5-and-6)) | inline |

**Associated data.** Every message is bound to where it lives by authenticated, unstored associated data, so a message
moved to another segment, generation, chunk or scope fails to open. The bytes:

```
0x02 ‖ u16 len(namespace) ‖ namespace ‖ u16 len(segment) ‖ segment ‖ u64 generation ‖ header12 ‖ writeId(16) ‖ u8 scope ‖ u32 chunkKey
```

The integers are little-endian, like every integer on this page, and `len` is the length in UTF-8 bytes. For the index
(scope 1) of `v1.1-metadata-encrypted.crbm`, namespace `golden`, segment `metadata`, generation 7, the 60 bytes are
`02 0600 676f6c64656e 0800 6d65746164617461 0700000000000000 1d0000000100200001010000 e0e1e2e3e4e5e6e7e8e9eaebecedeeef 01 00000000`: the version, the
framed names, the generation, the footer's `header12` (flags `1d000000`: encrypted, little-endian, extension and sealed
metadata; codec `0100`, width `20`, container `00`, stamp `0101`, reserved `0000`), the write id, scope 1 and chunk key 0.

- `namespace` and `segment` are the caller's names as raw UTF-8 (not the key-encoded form), and an absent namespace is
  the empty string.
- `generation` is the generation number.
- `scope` is 0 for a chunk payload, 1 for the index, 2 for the metadata section and 3 for a registry summary.
- `chunkKey` is the chunk's key for scope 0 and 0 for every other scope.

A summary's `generation` is its own generation; the other scopes use the object's.

**What the associated data binds, and what it does not.** It binds the generation number, the whole interpretation header
(`header12`, the footer's bytes 20 to 32 exactly as stored: the flags, the codec ids, the element width, the version stamp
and the reserved bytes) and the write id, so no chunk, index or metadata section moves between writes, and the header cannot be changed by someone who repairs the footer's CRC. An earlier object put back under a number taken again is a genuine write and opens under its own key: a read refuses it by the write id the row's summary or `knownGens` records for the generation ([section 9](#9-identity-fingerprint-pins-and-the-known-generations-ledger)), and a row that records neither does not refuse it. The wrapped key is bound separately (below). What stays outside it: the preamble (its version bytes are compared with the footer's when the first read covers them); the footer's `indexNonce` and `indexTag` (the index's own AEAD inputs); its `generation` field (the associated data carries the generation the object is opened as, and a footer that says another is refused once the index opens); the zero or derived fields (`chunkCount`, `totalCardinality`, the index offset, length and checksum, the footer checksum); and the bodies of extension sections of types 2 to 255, which a reader skips and no key covers. An encrypted header may set the extension flag without the sealed-metadata flag only when its block holds no metadata section; no 1.1 writer writes that, and it is the shape a later minor's optional section takes on an object without metadata. Someone who can write both the row and the bucket can still put back an old row (summary
and ledger) together with its old object, because both are genuine: the row's own history is not authenticated.

**Wrapping the key.** The row's `wrappedDeks` ([section 10](#10-the-registry-row-schemas-5-and-6)) holds the data key wrapped
under one or more key-encryption keys (KEKs): a list of `{ keyId, wrapped }`, one entry per KEK, where `wrapped` is
an opaque blob (base64) of the keystore that wrote it. A keystore is pluggable, and only the envelope (`keyId`,
`wrapped`, both strings) belongs to the row. The library's in-process keystore writes `wrapped` as base64 of
`nonce(12) ‖ ciphertext ‖ tag(16)`, the AES-256-GCM seal of the 32-byte data key under the KEK, with these associated
data (little-endian, UTF-8, an absent namespace the empty string):

```
"cb-wrap" 0x02 ‖ u16 len(keyId) ‖ keyId ‖ u16 len(storeId) ‖ storeId ‖ u16 len(namespace) ‖ namespace ‖ u16 len(segment) ‖ segment
```

so a wrapping cannot be relabelled to another KEK, moved to another segment's row, or opened in a store with another
store id. `storeId` is the keystore's option of that name (the empty string by default, which separates nothing); it is in
this associated data only, in no key derivation and in no object's associated data. A wrong store id, namespace, segment
or key and a tampered wrapping are one authentication failure. Another keystore (a KMS adapter, say) writes its own bytes
there and may ignore the context, and then its wrappings are not bound. Only the envelope is format; the inside of
the blob belongs to the keystore that made it (question 14 of [section 11](#11-versioning-and-compatibility)). Discarding every copy of the list, the row's retained
versions included, leaves the segment's bytes unreadable; a
crypto-shred discards it from the current row.
An object is sealed under its own key, never under the data key:

```
K_w   = HMAC-SHA-256(dataKey, "cb-object-key" 0x02 | u16 len ns | ns | u16 len seg | seg | u64 generation | writeId | 0x01)
K_sum = HMAC-SHA-256(dataKey, "cb-summary"    0x02 | u16 len ns | ns | u16 len seg | seg | 0x01)
```

That is HKDF-Expand with SHA-256 for one 32-byte block: no extract step and no salt, the data key as the HMAC key, and a
final byte `0x01`. `K_w` seals the object's chunks, index and metadata, and `K_sum` the row's summary. The associated
data of every seal is `0x02 | u16 len ns | ns | u16 len seg | seg | u64 generation | header12 | writeId | u8 scope | u32
chunkKey`, with `header12` the footer's bytes 20 to 32 as stored, so the flags, the codec ids, the element width and the
version stamp are all authenticated; a summary's `header12` and `writeId` are zero bytes, because it is opened before any
footer is read. An encrypted object's fingerprint is `<size>:<footer checksum>:<writeId as 32 lower-case hex digits>`, and
a row's `knownGens` entry for it records `writeId` beside `footerCrc`.

**Known answers**, for a port to check its derivation and its associated data against: the data key is the 32 bytes
`00 01 02 … 1f`, the namespace `golden`, the segment `metadata`, the generation 7, the write id `e0 e1 … ef` and the
footer header `1d000000 0100 20 00 01 01 0000`. Every value is hexadecimal; the chunk line is for chunk key 256, and the
summary line has `header12` and the write id zero.

```
K_w            5cd53afdd62974cd14c0abb4ed5984bda02c467c2b685f4c920ba0b7061d941a
K_sum          32f5b4da5275a68733d2f9fb8a80557a63638a7e17fdf6885c8411c045cfcf90
aad chunk 256  020600676f6c64656e08006d6574616461746107000000000000001d0000000100200001010000e0e1e2e3e4e5e6e7e8e9eaebecedeeef0000010000
aad index      020600676f6c64656e08006d6574616461746107000000000000001d0000000100200001010000e0e1e2e3e4e5e6e7e8e9eaebecedeeef0100000000
aad metadata   020600676f6c64656e08006d6574616461746107000000000000001d0000000100200001010000e0e1e2e3e4e5e6e7e8e9eaebecedeeef0200000000
aad summary    020600676f6c64656e08006d657461646174610700000000000000000000000000000000000000000000000000000000000000000000000300000000
```


**What a reader without the key can still read.** The preamble, and every field of the footer, in the clear: the flags,
the generation, the object's size and the index's length and CRC, so it can check the footer CRC and the index CRC and
compute the object's fingerprint ([section 9](#9-identity-fingerprint-pins-and-the-known-generations-ledger)). It
cannot read the index's contents (the chunks' keys, sizes and cardinalities), the payloads, or the metadata. The
extension block's framing (its trailer and its section types and lengths) stays visible, so the presence of a metadata
section and its length are visible; its contents are not. The footer's `chunkCount` and `totalCardinality` are zero, so
neither number is stored. Nothing is padded, though, and sizes leak: the footer's `indexLength` bounds the number of
chunks (an entry is 8 to 24 bytes, and 8 to 13 as the writer writes them today), and the payload region, which is the
object's size less the preamble, the block, the index and the footer, is the sum of the sealed payloads, each its
cleartext plus 28 bytes, so it bounds the set's size. The object's key also names the segment and the generation.

## 9. Identity: fingerprint, pins and the known-generations ledger

**The fingerprint** names one object by its bytes:

```
<size>:<footerCrc>                          a cleartext object
<size>:<footerCrc>:<writeId>                an encrypted object
```

`size` is the object's length in bytes and `footerCrc` is the footer's `footerCrc32c`, each in canonical decimal (no sign,
no leading zeros); `writeId` is the footer's 16-byte write id as 32 lower-case hexadecimal digits. The golden file
`v1.0-basic.crbm` is `145:3558123930`. A fingerprint is valid when the size is a safe integer of at least 112, the CRC fits in 32
bits and, when there is a write id, it is not all zero; a three-part fingerprint in a clear summary, or a two-part one in a
sealed summary, is refused. An encrypted object is held to its write id wherever its identity is compared, because two
encrypted writes of the same ids at one number can differ only in the write id. Because the footer's checksum covers the write identity
(`indexNonce`, [section 6](#6-the-footer)), a fingerprint names one write, not just a set of ids: two cleartext writes of
the same ids and metadata at the same number have different fingerprints, except for a chance of about 2^-32 (the
checksum's 32 bits; the size adds nothing when the two objects are the same size). Two objects with the same fingerprint
are one write as far as a CRC can tell. That holds when the writers drew their identities from a random source: two
objects whose identity is all zero, or a repeated one, match when their other bytes match. On a cleartext object the
identity stays a free field and a documented limit: a reader accepts any value there, and the checksum that covers it is
linear, so a fingerprint names a write only against honest writers ([SECURITY](../SECURITY.md#what-is-not-authenticated-by-design)).
No keyed identity is planned for cleartext objects; if not everyone who can write your bucket is trusted, encrypt.
Because the footer is stored in the clear, a reader computes the fingerprint of an encrypted object with no key, from
one read of a footer's worth of bytes. Compare fingerprints for equality; do not interpret them. A fingerprint read from a footer alone identifies the footer
and proves nothing about the body ([section 6](#6-the-footer)): decide from it only whether to keep or skip an object,
and open the object (the index's authentication, the generation against the key's) before serving anything from it.

**Why a generation is never identified by its number alone.** A generation number is a counter a segment's loads
advance, and it is not unique over time:

- a segment whose row is purged and whose bucket is emptied starts again at 0, so a re-created name serves different data
  at a number the old one used;
- a number is taken again once its object is deleted, for example after a purge, and within one row's life after a refused load's
  reclaim of its own object, an erasure's delete above the pointer, or the delete of an object a rollback left above the
  pointer. A load takes `currentGen + 1` when no object holds that number, and otherwise numbers above every object it
  lists within 1,024 of the highest number its row names (pointer, ledger, leases), past any contiguous run that touches those,
  so the objects a rollback leaves above the pointer are not reused while they exist. An object listed further above
  is a stray: a load never takes, deletes or overwrites it, and reports it when it lists.

So `(segment, generation)` can name two different objects at different times. Everything that has to know *which
object* carries the fingerprint, or the footer CRC that is half of it, beside the number:

```
 the object      "<size>:<footerCrc>[:<writeId>]"   ← what names the bytes
      ▲
      │ compared against, on every open of that number
      │
 ┌────┴───────────────────────┬───────────────────────────────┬──────────────────────────────┐
 │ row summary                │ known-generations entry       │ pin                          │
 │ { generation, fingerprint, │ { generation, footerCrc,      │ { generation, version,       │
 │   ... }                    │   writeId? }                  │   fingerprint }              │
 │ vouches for the current    │ vouches for a generation the  │ reopens the object a read    │
 │ generation's object        │ row made current              │ held, and refuses another    │
 └────────────────────────────┴───────────────────────────────┴──────────────────────────────┘
```

- **The summary** ([section 10](#10-the-registry-row-schemas-5-and-6)) records the current generation's fingerprint. A reader
  checks every object it opens for the row's generation against it and refuses one that is another object under the
  number.
- **The `knownGens` entry** records `{ generation, footerCrc }` and, for an encrypted object, its `writeId`: the footer
  checksum half and the write id, because the size is not needed to tell two objects under one number apart once the
  ledger knows the number. A seeded entry's checksum and write id are read from a footer alone; it vouches for the footer
  only. A rollback, a pin's replaced check and an erasure's receipt compare the checksum and the write id together. A live open
  of a row whose summary is missing or unusable is held to the ledger entry of the current generation, from the footer, and
  refuses an object whose checksum or write id differs; with neither a usable summary nor an entry, it is held to nothing. Every read opens the object before it serves a member, and a rollback opens the target only when it holds the segment's key. A rollback onto a
  generation the row knows moves only when the object's footer checksum is the recorded one; an object with another
  checksum is another object under that number. A rollback moves onto a generation the row does not know only with
  `allowUnknown`, or when the target is below the pointer and either the row has no usable ledger or the target is
  numbered below a full ledger's bound (a ledger of 128 entries or more; its bound is its least recently current entry
  that no lease names).
- **A pin** records the generation, the driver's version of the object and the fingerprint. A pinned read checks the
  object against the fingerprint with one footer-sized read of the object (its size, its footer's CRC and, when encrypted,
  its write id): another size is another object, and at the same size the footer CRC and the write id decide.
- **`pointerId`** ([section 10](#10-the-registry-row-schemas-5-and-6)) is the identity of the row's *resolution*: the token of
  the last write that changed what a read resolves through. A reader keys what it caches on a generation with it, so a
  lease or policy write leaves a warm cache standing while any write that changes the resolution never does.

## 10. The registry row, schemas 5 and 6

A segment's **registry row** is the authoritative record of where the segment's current generation is. There is exactly
one row per segment. The generation's object stays the truth about its own contents; the row's summary and ledger are
copies and caches of it.

**Where a row is stored.** One JSON document per segment, the **envelope**:

```json
{ "schemaVersion": 5, "deleted": false, "record": { ... } }
```

| Envelope field | Type | Meaning |
|---|---|---|
| `schemaVersion` | integer | the row's schema: 6 for a row that carries `sealVersion`, 5 for any other. A write always stamps it, with the lowest schema that holds the row |
| `deleted` | boolean | `true` marks an envelope tombstone (not to be confused with a record's `status: "destroyed"`, the mark a crypto-shred, a cleartext destroy or a drop leaves): the object is kept with its counter advanced, so a re-create continues the counter; a reader treats a tombstone as absent. Its record holds only `segment`, `namespace`, `currentGen`, `status`, `createdAt`, `updatedAt`, the new `token` and a `pointerId` equal to it: no `wrappedDeks`, `keyId`, `retention`, `residency`, `summary`, `knownGens` or `leases` of the deleted row. On a store whose conditional delete the backend honours, a delete removes the object instead and nothing is left |
| `record` | object | the row, below |

An envelope with another field is refused with an `IntegrityError`.

| Driver | Where the envelope lives |
|---|---|
| S3 | an object `<prefix>registry/<namespace>/<segment>.reg`; create with `If-None-Match: *`, swap with `If-Match: <etag>`; the delete is conditional on `If-Match: <etag>` when the driver's conditional delete is on (by default, on an AWS S3 host) |
| GCS | the same key; create with `ifGenerationMatch: 0`, swap with `ifGenerationMatch: <generation>`; the delete carries `ifGenerationMatch: <generation>` only when the driver's conditional delete is turned on, which is off by default |
| Azure Blob | the same key; create with `If-None-Match: *`, swap with `If-Match: <etag>`; a purge leaves a `deleted: true` envelope unless both `removeRows` and `conditionalDelete` are on (`removeRows` is off by default); only then is the row deleted, under `If-Match: <etag>`; each write also tags the blob's metadata `cbwid` (outside the body) |
| local filesystem | a file `<root>/<namespace>/registry/<segment>.reg`, written to a temporary file, synced, atomically renamed, and the directory synced. Swaps are fenced by an in-process lock only: a root is for one process, and two processes on one root are not fenced. A delete unlinks the file and never leaves a tombstone |
| in-memory | not persisted, and holds the same record in memory |

The three object stores set `Content-Type: application/json`, and a create over a tombstone is conditioned on the
tombstone's version.

The three object stores share one codec and one key layout: `registry/` first, then the encoded namespace (`_default`
for none), then the encoded segment, then `.reg`, with the name codec of [section 1](#1-what-a-generation-is). A listing
of `<prefix>registry/` finds every segment, and `<prefix>registry/<namespace>/` one namespace. It also finds the retention
sweep's **due-index rows**, which are not segments: full rows (schema 5, as they carry no `sealVersion`) with `currentGen: null`, in namespaces named
`cbm.due.<bucket>` (the bucket is an expiry's day number, epoch milliseconds divided by 86,400,000, rounded down), each
named `<n>.<namespace><segment>`, where `n` is the namespace's length in characters. An application's namespace may not
start with `cbm.due.`. A tool that enumerates segments must skip those namespaces, and a port that writes names must
refuse the prefix. A row is read with a
1 MiB ceiling. The conditional write is what makes the pointer swap atomic: a store that accepts the precondition and
ignores it turns the swap into last-write-wins.

**The record, field by field.**

| Field | Type | Meaning |
|---|---|---|
| `namespace` | string, optional | the caller's namespace; absent for none. The row must name the segment it is stored under |
| `segment` | string | the segment's name; at most 256 characters once encoded |
| `currentGen` | integer or `null` | the pointer: the generation reads resolve to, a non-negative safe integer. `null` says the segment exists and has no generation yet; a row can exist before the first load |
| `status` | `"active"` or `"destroyed"` | `destroyed` is the tombstone a crypto-shred, a cleartext destroy or a drop leaves: no generation resolves through it, and the segment reads as empty |
| `wrappedDeks` | array, optional | the wrapped data keys of an encrypted segment ([section 8](#8-encryption-at-rest)): 1 to 8 entries `{ keyId, wrapped }`, both non-empty strings, `wrapped` an opaque keystore blob of at most 4,096 characters. A writer writes exactly those two fields; a reader accepts an entry with extra fields and ignores them. Absent means the segment is cleartext |
| `sealVersion` | integer, optional | the marker of an encrypted row whose wrapped keys are bound to their store, namespace and segment ([section 8](#8-encryption-at-rest)): the integer `1`, and no other value. Only the write that mints the wrappings (the segment's first encrypted publish) sets it; every later write carries it unchanged, and no write adds it to a row that lacks it, so a row with `wrappedDeks` and no `sealVersion` is one an earlier release wrote and stays so. A registry refuses a patch that adds it to a row without it other than with the new `wrappedDeks` it marks, one that changes it, and one that replaces `wrappedDeks` a row holds; a crypto-shred clears `wrappedDeks` and leaves it. It is a field of schema 6: a row stamped 5 that carries it is refused with an `IntegrityError`, as is any value but 1, and a row that carries it is stamped 6, so an older build, which reads schema 5 only, refuses it as a newer schema with `UnsupportedError` ("registry row schemaVersion 6 is newer than this build reads (v5)"), before it reads any field. A build that meets a row with `wrappedDeks` and no `sealVersion` refuses, with `UnsupportedError` naming the segment and the steps to export and reload, wherever it unwraps a key or opens an encrypted object, and not when it reads the row: a crypto-shred, a drop, a retention sweep and the purge of a tombstone need no key and work on it. It refuses an erasure of one id from such a row, which unwraps the key |
| `keyId` | string, optional | reserved: an external key reference for a future key-management adapter; unused today |
| `summary` | object, optional | a cached description of the current generation, below |
| `knownGens` | array, optional | the generations the row knows it made current, below |
| `leases` | array, optional | the leases that keep a generation out of collection, below |
| `retention` | object, optional | a governance policy: a plain JSON object of at most 64 KiB (65,536 UTF-16 units of its JSON text, checked when a row is written, not when it is read). Two keys are the library's. `expiresAt` is an integer of at least 1,000,000,000,000, in epoch milliseconds; once it has passed, a retention sweep may retire the segment, and a smaller value or one that is not an integer reads as an invalid policy, not as a date. `retiredBySweepAt` is the sweep's own mark on a tombstone it wrote, which lets a later sweep purge the row: only the sweep's tombstone write sets it, every other tombstone write removes it, and a caller must not use the name. Every other key is the caller's and is kept |
| `residency` | object, optional | the same shape and size cap as `retention`; stored and returned, with no meaning attached |
| `createdAt` | integer | epoch milliseconds the row was created; a reader checks only that it is a number |
| `updatedAt` | integer | epoch milliseconds of the last write; a reader checks only that it is a number |
| `token` | string | the row's version for compare-and-swap, below |
| `pointerId` | string | the token of the last write that named a field a read resolves through, below |

A record with a field not in this list is refused with an `IntegrityError`; a field with no value is omitted from the
JSON.

**`token`.** Opaque to a caller, compared by equality. A shipped registry writes it as
`<incarnation>.<counter>.<write>`: 32 lowercase hex digits drawn when the row is created (its **incarnation**), a decimal
counter that every write advances by one and that carries on across a tombstone, and 16 lowercase hex digits drawn for
every write. The incarnation tells a re-created name from its earlier incarnations even when their rows are gone; the
write part tells a row restored from a backup from the tokens it had before. A token in another form is an
`IntegrityError` on read.

**`pointerId`.** The same form. A read resolves a segment through five fields: `currentGen`, `status`, `wrappedDeks`,
`keyId` and `summary`. `pointerId` is the token of the row's create or of the latest compare-and-swap whose patch named
any of the five, at any value, the one it already had included. A write that names only `leases`, `retention`,
`residency` or `knownGens` leaves it. A stored `pointerId` of another incarnation than the token, or with a higher
counter than the token's, is refused.

**`summary`.** A copy, written by the same write that moves the pointer, naming the generation it describes and used
only for that generation, on an active row. It takes one of two shapes, which the row's keys decide: clear on a row with
no `wrappedDeks`, sealed on a row with them. A summary of the wrong shape for its row is ignored by a reader.

| Shape | Fields |
|---|---|
| clear | `generation`; `cardinality` (0 to 2^32); `fingerprint` ([section 9](#9-identity-fingerprint-pins-and-the-known-generations-ledger)); `tailBytes`; `metadata` (the generation's metadata, omitted when it has none, never empty) |
| sealed | `generation`; `sealed`, padded standard base64 of `nonce(12) ‖ ciphertext ‖ tag(16)` |

`tailBytes` is the number of bytes from the end of the last chunk payload to the end of the object: the extension block
if there is one, the index and the footer. A cold open reads that many bytes from the object's end to open the
generation in one request. It is an integer from 104 to the object's size less 8, and at most 8,392,820 (an 8 MiB index
cap, a 4 KiB block, the 12-byte trailer and the 104-byte footer). For the golden file `v1.0-basic.crbm` it is 130:
145 − 15.

A sealed summary's plaintext is, in order: the cardinality as a `u64`, the object's size as a `u64`, its footer CRC as a
`u32`, `tailBytes` as a `u32`, the object's write id as 16 bytes (40 fixed bytes in all), then the metadata's canonical JSON
if there is any. Every number is fixed-width, so the ciphertext's length reveals only the metadata's size. It is sealed
under the summary key `K_sum` of [section 8](#8-encryption-at-rest), with the summary scope (3) and the summary's own
generation as the associated data. The write id in the plaintext is what lets a read compare the object with the row
before the index opens, with no extra request. The base64 is canonical: its padding bits are
zero.

**`knownGens`.** The ledger of generations the row made current: an array of `{ generation, footerCrc }` entries, each with
a `writeId` (32 lower-case hex digits, not all zero) if its object is encrypted and none if it is not, the
generation a non-negative safe integer and unique, `footerCrc` an integer from 0 to 2^32 − 1 (the second half of that
object's fingerprint). Order is the order the generations were made current, oldest first, **the current one last**; a
generation appears once, at its most recent time current. The entries before the last are the kept window, the
generations a live lease holds, and what a rollback left; those numbered above `currentGen` are what a rollback left.
It is in the clear on every row, an encrypted one included: a footer checksum and a write id say nothing about an encrypted
object's content, and both can be read from its footer with no key. A writer writes at most 192 entries and a reader accepts 384; a writer
refuses a list whose last entry is not `currentGen`, or whose last entry's checksum disagrees with a clear summary's
fingerprint; a stored list that disagrees with its row is read and not used. A patch that moves `currentGen` without
naming the ledger drops it, as it drops the summary, so a writer that forgets the ledger leaves a row that lists the
bucket and never one that vouches for a generation it should not.

**`leases`.** An array of exactly `{ holder, generation, until }`: `holder` is 16 lowercase hex digits, unique in the
list; `generation` a non-negative safe integer; `until` an epoch-millisecond number the lease runs to on the holder's
clock. A collector holds a leased generation until the lease ends, plus a margin for clock skew. `until` is a non-negative safe integer. A writer writes at
most 64 entries (it may leave more when it shrinks a longer list) and a reader accepts 256; a writer writes none on a row
with no pointer, though a reader accepts such a row. A write that moves `currentGen` leaves the list as it was.

**An example,** a cleartext row whose summary describes `v1.0-load.crbm` ([section 13](#13-the-golden-corpus)): that object's
generation number is 0, its cardinality, fingerprint and `tailBytes` are the ones below, and its footer checksum is the
ledger's entry. The other fields are made up, and the object carries no metadata, so the summary has none.

```json
{
  "schemaVersion": 5,
  "deleted": false,
  "record": {
    "namespace": "acme",
    "segment": "shoppers",
    "currentGen": 0,
    "status": "active",
    "retention": { "expiresAt": 1893456000000 },
    "summary": {
      "generation": 0,
      "cardinality": 70647,
      "fingerprint": "8505:4208818",
      "tailBytes": 167
    },
    "knownGens": [{ "generation": 0, "footerCrc": 4208818 }],
    "createdAt": 1790000000000,
    "updatedAt": 1790000100000,
    "token": "00112233445566778899aabbccddeeff.1.0123456789abcdef",
    "pointerId": "00112233445566778899aabbccddeeff.1.0123456789abcdef"
  }
}
```

An encrypted row has `wrappedDeks` and `sealVersion: 1` and is stamped `schemaVersion` 6, and its `summary` is `{ "generation": 3, "sealed": "<base64>" }`; the row above has neither field and is stamped 5.

**An unknown schema version.** A reader refuses a row it does not read, and the whole listing that reaches it:

| The stamp | What a reader does |
|---|---|
| absent | `IntegrityError`: the row has no `schemaVersion` |
| not an integer of at least 1 | `IntegrityError`: the stamp is malformed |
| below 5 | `UnsupportedError`: "registry row schemaVersion N is one this build does not read: it reads schema 5, 6 only. Export the segments with the release that wrote the row and load them with this one into a new prefix", naming the row's key and the changelog entry that gives the steps |
| above 6 | `UnsupportedError`: "registry row schemaVersion N is newer than this build reads (v6)", naming the row's key |

A listing that reaches a row it refuses stops with the row's error, naming its key: skipping the row would hide a
segment from the sweeps that decide which objects are still referenced.

## 11. Versioning and compatibility

**Two numbers.** An object carries `versionMajor` and `versionMinor`, in the preamble and the footer (1.0 for a cleartext object and 1.1 for an encrypted one). A
registry row carries `schemaVersion` (5 and 6 today; a row is written as 6 only when it carries `sealVersion`). They move independently.

**Major.** A change an old reader cannot be made to handle safely is a new major: the position, width or meaning of any
byte of the preamble, footer or index entry; the checksum or its coverage; the cipher, the key derivation, the wrapping or
the associated-data construction; the fingerprint; the element width; removing a defined value. A reader refuses a major
it does not read with an `UnsupportedError` naming the version found, the versions it reads and the upgrade. A new major
keeps the end magic, the footer checksum and `versionMajor` at their offsets, so an old reader reaches the version check.

**Minor is the minimum reader version.** `versionMinor` is the lowest minor a reader needs to read this object, computed by
one function, `minimumMinor`, from what the writer wrote: the footer's interpretation header (bytes 20 to 31, verbatim) and
the extension section types present. A writer stamps exactly that, in the preamble and the footer. A reader that reads
minors up to *m* refuses an object stamped above *m* with an `UnsupportedError` naming both versions and the upgrade, and
refuses an object whose stamp is not what its content implies with an `IntegrityError`, so the byte is never free. A minor
adds and never redefines. Each feature the format has, and the lowest minor that reads it:

| Feature | What it is | Minor |
|---|---|---|
| `flag:encrypted` | footer flag bit 0: the write id, the per-write key and the version 2 associated data | 1 |
| `flag:little-endian` | footer flag bit 2 | 0 |
| `flag:sealed-metadata` | footer flag bit 4, an encrypted object's metadata section is present | 1 |
| `flag:extension` | footer flag bit 3, the extension block | 0 |
| `payload-codec:1` | `payloadCodecId` 1, portable Roaring | 0 |
| `element-width:32` | `elementWidth` 32 | 0 |
| `container-codec:0` | `containerCodec` 0, none | 0 |
| `section:1` | extension section type 1, the generation's metadata | 0 |

The stamp is the greatest minor in the rows an object uses. A `section:` row is always minor 0: an optional section never
raises the stamp. A test holds this table equal to the code's.

**Optional and required additions.** An addition an old reader may ignore is an extension section (type 1 to 255) that does
not raise the stamp: a reader skips an unknown section after checking its header, order and length. Its body is free bytes,
at most 4 KiB in all, and no check constrains them. An addition that must be understood sets a new flag bit or a new
codec id and raises the stamp; an unknown flag bit, codec id or container codec is refused as unsupported. There is no
critical section range. Reserved bytes are zero and refused when not, so a later minor may give them a meaning and every
earlier reader refuses it. No field is added to the 104-byte footer: additions go in sections.

**Order of checks.** A reader checks the magic, the footer checksum, then the major, the minor and the flag bits, and only
then the reserved bytes and the geometry, so a newer object reports "upgrade" and never "tampering". The version and flag
gate precedes any decryption call. The stamp is compared with the content after the extension block is read, because the
section types are known only then.

```
 magic -> footer CRC -> major -> minor -> flags -> reserved2, write id, cleartext index_tag, geometry -> decrypt -> sections -> stamp == minimumMinor
          IntegrityError   \______ UnsupportedError ______/   \______________ IntegrityError ______________/
```

Before this order, the reserved-byte and geometry checks ran first, so a newer object that also set a reserved byte reported
"tampering".

**The associated data.** The construction that binds the footer's interpretation header takes its 12 bytes (footer bytes
20 to 31) verbatim, never re-serialised from parsed fields, and the version gate runs before any AEAD call. The
associated data of an encrypted object binds the header ([section 8](#8-encryption-at-rest)); a cleartext object has none.

**Every footer byte is exactly one of:** checked against a closed set or a derived value; authenticated; or free, with its reason in [section 6](#6-the-footer): at an open, the cleartext write identity and the extension flag
(its only effect is a padded block); on a footer-only read, every field that read does not check, since it only decides
whether to keep, skip, delete or move onto an object. An addition may not introduce a fourth kind.

**Writers** never write a major or minor they were not built to read back, and stamp the lowest minor (and the lowest
`schemaVersion`) sufficient for what they wrote.

**Rows.** A build reads every row schema it has a reader for (a table of readers, each reading its schema into the current
shape in memory; on its next change a row is written as the lowest schema that carries it unchanged). A build refuses a newer schema with an
`UnsupportedError`, and a field its schema does not declare with an `IntegrityError`. This release has two readers, for
schemas 5 and 6.

**What a reader does today.**

| It meets | It does | Error |
|---|---|---|
| a footer whose `versionMajor` is not its own (1) | refuses; a newer major says to upgrade, an older says no release writes that version | `UnsupportedError` |
| a `versionMinor` above the highest it reads | refuses, naming the version found, the version it reads and the upgrade | `UnsupportedError` |
| a `versionMinor` that is not the minimum its content implies | refuses | `IntegrityError` |
| an encrypted object of minor 0, opened directly | refuses: "encrypted format 1.0; this build reads encrypted 1.1: export with the release that wrote it and load into a new prefix" | `UnsupportedError` |
| an encrypted object of minor 0, met through a store under a row that carries `sealVersion` | refuses as an object that is not the row's: no release wrote one there; an erasure deletes it unsearched | `IntegrityError`, a `SealMismatchError` with reason `old-format` |
| a footer flag bit it does not know (including the reserved ones), or without the little-endian bit | refuses | `UnsupportedError` |
| an `elementWidth`, `payloadCodecId` or `containerCodec` it does not know | refuses, naming the value | `UnsupportedError` |
| an extension section type it does not know | skips the body, after checking its header, order and length | none |
| an extension block that is malformed, or a flag with no valid block | refuses | `IntegrityError` |
| a footer, index, block or payload whose CRC or bounds fail | refuses; the message ends "re-load from source or roll back" | `IntegrityError` |
| a registry row whose `schemaVersion` is newer than its table | refuses ([section 10](#10-the-registry-row-schemas-5-and-6)) | `UnsupportedError` |
| a registry row whose `schemaVersion` is not in its table, below the newest | refuses, with the steps to export and reload | `UnsupportedError`, or `IntegrityError` when the stamp is absent or malformed |
| a registry record or envelope with a field it does not declare | refuses | `IntegrityError` |

The texts a user sees for a newer object:

- `.crbm format 1.<m> needs a newer reader; this build reads 1.<max>: upgrade @cloudbitmaps/core`
- `.crbm major version <M> not supported; this build reads major version 1: upgrade @cloudbitmaps/core`
- `.crbm has unknown flag bits set: 0x<flags>; upgrade @cloudbitmaps/core`

**Before 1.0.** The format and the row can change in a minor release. A change that makes the stored bytes of one
release unreadable by the next is listed under **Breaking** in the [changelog](../CHANGELOG.md), and a store moves by
**exporting its segments with the release that wrote them and loading them with the new one into a new prefix**: there
is no upgrade in place and no downgrade, and the rows of one prefix are all of one release. The changelog's Breaking
entries on registry schemas 4 and 5 and on the encrypted format give the steps and say what stays behind.

**What the 1.0 promise covers.** The compatibility promise is decided and takes effect with the library's 1.0 release;
until then this page describes this release and a change that breaks a reader may land in any minor release. The policy
above gates how a version moves (a new codec, row schemas, what a major is, how an incompatible change is marked,
extension points, reserved bytes and the minor), and the encrypted format of this release is the baseline. These are the
decisions behind the promise, by the number the rest of this page cites.

1. **Which number is "1.0".** The cleartext object format keeps 1.0 and the encrypted object format is 1.1,
   the same major with the first encrypted minor: the baseline this release writes and every later reader reads, called
   format 1, encrypted revision 1. The promise attaches to the library's 1.0 release, a different number.
2. **What is in scope.** Everything a reader needs: the object layout of sections 2 to 6, the codec ids, the object-key
   layout and name codec of section 1, the CRC32C and its coverage of section 7, the cipher, framing, associated-data
   bytes and scope numbers of section 8, and the plaintext of the sealed summary of section 10.
3. **Identity.** The fingerprint's spelling and the meaning of `summary`, `knownGens` and `pointerId` are format.
   Rollback, pin and cache behaviour are the API's, and change under its semantic versioning, not the format's.
9. **The cleartext `indexNonce`.** Answered. Reserved bytes are answered above: the bytes a reader refuses when non-zero
   are preamble bytes 6 and 7, the footer's `reserved2`, a zero write id on an encrypted object and a non-zero one on a cleartext object, and the cleartext `indexTag`. The cleartext
   `indexNonce` holds a write identity and is accepted with any value: it stays a free field and a documented limit, and
   no keyed identity is planned for cleartext objects; if not everyone who can write your bucket is trusted, encrypt.
11. **Reader leniencies.** Answered, refused today: an index `gap` above 0; bytes between the last payload and the
    payload region's end; bytes between the index and the footer; bytes after a payload's bitmap. Answered, accepted: the bytes of a cleartext
    object's `indexNonce` (an all-zero value included), a free field and a documented limit (question 9), and an unknown
    extension section's body, which the policy above keeps free. Also refused: an overlong varint, one written with more
    bytes than its minimal form. Accepted on purpose: a chunk's cardinality is not compared with its payload. The
    index's count is what `count()` reads without decoding a payload; a mismatch can come only from a writer of the
    object, the checksum catches corruption, and an encrypted index is authenticated.
12. **Caps a writer promises to stay within.** A 1.x writer stays within every limit a 1.0 reader enforces: an extension
    block of 4 KiB, an index of 8 MiB, a chunk payload of 1 MiB, a registry row of 1 MiB, a wrapped key of 4 KiB and at
    most 8 wrapped keys, governance objects of 64 Ki characters of JSON, metadata of 1 KiB, and `tailBytes` of at most 8,392,820. It writes
    a ledger of at most 192 entries and holds at most 64 live leases, below the 384 and 256 a reader accepts.
13. **The associated data.** Answered. It binds the generation number, the footer's whole interpretation header and a per-write value, the write id ([section 8](#8-encryption-at-rest)).
14. **The wrapped key.** Only the envelope of `wrappedDeks` (`keyId` and `wrapped`, their types and caps) is format. The
    inside of `wrapped` belongs to the keystore that made it, because a keystore is pluggable.

## 12. Reserved fields and the questions they wait on

What each reserved or open field holds, and how a reader treats it today. The numbers refer to the questions of
[section 11](#11-versioning-and-compatibility).

| Where | What it holds today | What a reader does today | Question |
|---|---|---|---|
| footer `flags` bit 1 and bits 5 to 31 | written clear | refuses an object that sets one, with an `UnsupportedError` | none: answered in section 11 |
| footer `reserved2` (offset 30) | written zero | refuses a non-zero value | 9 |
| preamble bytes 6 and 7 | written zero | refuses a non-zero byte, when its first read covers the front of the object | 9 |
| footer `writeId` (offset 68, 16 bytes) | an encrypted object's write id, never zero; zero on a cleartext object; authenticated (in the associated data and the key's derivation) | refuses a zero write id on an encrypted object and a non-zero one on a cleartext object | 9 |
| footer `indexNonce` on a cleartext object | the write's identity, 12 bytes drawn once per object; all zero in an object written by an earlier release, and when the writer was given zero entropy | does not interpret it: accepts any value, all-zero included | 9, 11 |
| footer `indexTag` on a cleartext object | written zero | refuses a non-zero byte | 9 |
| footer `versionMinor` | written as the minimum minor its content needs: 0 on a cleartext object, 1 on an encrypted one | refuses a value above the highest minor it reads (`UnsupportedError`), and a value that is not the minimum its content implies (`IntegrityError`) | none: answered in section 11 |
| `elementWidth` other than 32 | not written | refuses it | none: answered in section 11 |
| `payloadCodecId` other than 1 | not written | refuses it, naming the id | none: answered in section 11 |
| `containerCodec` other than 0 | not written | refuses it | none: answered in section 11 |
| extension section types 2 to 255 | not written; type 0 is never a section | skips the body after checking its header, order and length | none: answered in section 11 |
| row `keyId` | optional string, unused | stored and returned | none yet: an external key reference for a future key-management adapter |
| row `residency` | optional object | stored and returned, with no meaning | none yet |
| index `gap` above 0 | written 0 | refuses it | 11 |
| bytes between the last payload and the payload region's end | none written | refuses them | 11 |
| bytes between the index and the footer | none written | refuses them | 11 |
| a varint longer than the shortest | not written | refuses it | 11 |
| bytes after a payload's bitmap | none written | refuses them | 11 |
| an entry's cardinality against its payload | written equal | does not compare them, on purpose | 11 |

A reader must not refuse a value in the fields it still ignores today: the cleartext `indexNonce` and the body of an
unknown extension section. Question 9 records that the cleartext `indexNonce` stays so.

## 13. The golden corpus

[`tests/golden/`](../tests/golden) holds the objects any other implementation should decode, and reproduce, to show it
reads this format. Each is checked in this repository both ways: the writer must produce the file's bytes exactly from
its inputs, and the library's reader must decode it back to those inputs (for `v1.0-load.crbm`, to the 70,647 ids). The corpus's objects and test vectors do not change after a release (a file's description text may be corrected): if a check
fails after a code change, the format changed, which needs a new format version, not a regenerated file.

| File | Size | Generation | Fingerprint | Contents |
|---|---:|---:|---|---|
| `v1.0-basic.crbm` | 145 | 7 | `145:3558123930` | three chunks, keys 0, 256 and 4096, of cardinalities 3, 1 and 2 (6 in all); payloads are the opaque bytes `de ad be ef`, `01 02` and `ff`, which pin the container, not a codec; no metadata, cleartext |
| `v1.0-metadata.crbm` | 220 | 7 | `220:3739725468` | the same chunks and an extension block holding the canonical JSON `{"def":"v41","landedAt":1790000000000,"owner":"campaigns"}`; the footer sets `FLAG_EXTENSION` |
| `v1.1-metadata-encrypted.crbm` | 332 | 7 | `332:2656185855:e0e1e2e3e4e5e6e7e8e9eaebecedeeef` | the same, encrypted (format 1.1): payloads, index and metadata sealed with AES-256-GCM, each under the key derived for this write from the data key bytes `00 01 02 … 1f`, namespace `golden`, segment `metadata`, write id `e0 e1 … ef`; written under a counter nonce so the bytes repeat |
| `v1.0-load.crbm` | 8,505 | 0 | `8505:4208818` | what `store.load()` wrote from a fixed set of ids: seven real Roaring payloads (keys 0, 1, 2, 3, 4, 7 and 65,535) of 4, 4,097, 1,000, 3, 5, 65,536 and 2 ids, 70,647 in all, covering an array, a bitset, a run, two run-versus-array ties, a full chunk and the top of the id space; cleartext |
| `v1.0-basic-write-identity.crbm` | 145 | 7 | `145:4278738239` | `v1.0-basic.crbm` with the write identity `c0 c1 c2 … cb` (twelve distinct bytes) at footer offset 40, and so another `footerCrc32c`; every other byte is the original's |
| `v1.0-metadata-write-identity.crbm` | 220 | 7 | `220:4126890553` | `v1.0-metadata.crbm` with the same identity, the same way |
| `v1.0-load-write-identity.crbm` | 8,505 | 0 | `8505:727501847` | `v1.0-load.crbm` with the same identity, the same way |
| `v1.0-unknown-section.crbm` | 178 | 7 | `178:1235034564` | `v1.0-basic.crbm` with an extension block holding one section of type 200 and a 16-byte body (`10 11 … 1f`), a type no reader of this release knows: it is skipped, the object reads as the basic one, and its stamp stays 0; the footer sets `FLAG_EXTENSION`. No writer of this library produces it: the block was spliced in, the index offset moved and the footer checksum recomputed |
| `metadata-canonical.json` | | | | the canonical-JSON vectors for the metadata section: each input, the canonical text it must become and that text's UTF-8 bytes |

`tests/golden/earlier-format/v1.0-metadata-encrypted.crbm` is an encrypted object stamped 1.0 (its key id slot zero, every object sealed under the one data key). It is not part of the corpus a port decodes: the reader refuses it, with the export steps, and the test that holds the refusal reads it. The encrypted golden above is the one corpus file regenerated for the encrypted revision; the cleartext files are byte for byte what they were.

`v1.0-unknown-section.crbm` is checked one way only: the reader must decode it (skipping the section), since no writer of
this library writes a section type it does not know.

The three `basic`/`metadata` files use payload bytes that are not a Roaring bitmap on purpose: they pin the container
(preamble, index, footer, block, sealing), and `v1.0-load.crbm` pins the payload codec.

**The write identity in the corpus.** The three original cleartext files are unchanged since before the write identity
existed: their footer `indexNonce` is 12 zero bytes, which this release's writer reproduces byte for byte when its random
source returns zeros. A reader accepts them like any other object. The three `-write-identity` files show the field as
a writer draws it: each is its original with the 12 bytes at footer offset 40 set to `c0 c1 c2 c3 c4 c5 c6 c7 c8 c9 ca cb`
and the 4 bytes of `footerCrc32c` (footer offset 96) recomputed over footer bytes `[0, 96)`, so the size and every
other byte are the original's and only the fingerprint differs. The encrypted file has no such twin: its `indexNonce`
is already the index's AEAD nonce.

**Decoding `v1.0-basic.crbm` by hand.** The whole object, 145 bytes (`xxd` of the file):

```
00000000: 4352 424d 0100 0000 dead beef 0102 ff00  CRBM............
00000010: 0004 038e 77dc f180 0200 0201 529f f803  ....w.......R...
00000020: 801e 0001 0200 0000 ff0f 0000 0000 0000  ................
00000030: 001a 0000 0000 0000 0062 899d 5804 0000  .........b..X...
00000040: 0001 0020 0001 0000 0007 0000 0000 0000  ... ............
00000050: 0000 0000 0000 0000 0000 0000 0000 0000  ................
00000060: 0000 0000 0000 0000 0000 0000 0000 0000  ................
00000070: 0000 0000 0000 0000 0000 0000 0003 0000  ................
00000080: 0006 0000 0000 0000 009a a914 d443 5242  .............CRB
00000090: 4d                                       M
```

1. **Footer.** The last 104 bytes are offsets 41 to 144. They end in `43 52 42 4d` (`CRBM`). `footerCrc32c` is at footer
   offset 96, offset 137: `9a a9 14 d4`, so `0xD414A99A` = 3,558,123,930; CRC32C of footer bytes 0 to 95 is that
   value, and with the size the fingerprint is `145:3558123930`.
2. **Read the fields.** `indexOffset` (footer 0) = 15, `indexLength` (8) = 26, `flags` (20) = `04`: little-endian only,
   no encryption, no block. `payloadCodecId` (24) = 1, `elementWidth` (26) = `20` = 32, `containerCodec` (27) = 0,
   version 1.0, `generation` (32) = 7, `chunkCount` (84) = 3, `totalCardinality` (88) = 6.
3. **The index** is the 26 bytes at offsets 15 to 40, whose CRC32C is the footer's `indexCrc32c`. Its entries:

   | Bytes | keyDelta | gap | length | cardinality | crc32c |
   |---|---:|---:|---:|---:|---|
   | `00 00 04 03 8e 77 dc f1` | 0, so key 0 | 0 | 4 | 3 | `f1dc778e` |
   | `80 02 00 02 01 52 9f f8 03` | `80 02` = 256, so key 256 | 0 | 2 | 1 | `03f89f52` |
   | `80 1e 00 01 02 00 00 00 ff` | `80 1e` = 3,840, so key 4,096 | 0 | 1 | 2 | `ff000000` |

4. **Locate the payloads.** `end` starts at 8. Entry 1: offset 8 + 0 = 8, length 4: bytes `de ad be ef`; `end` = 12. Entry
   2: offset 12, length 2: `01 02`; `end` = 14. Entry 3: offset 14, length 1: `ff`; `end` = 15, which is `indexOffset`,
   so there is no extension block and no gap.
5. **Check.** The CRC32C of each payload equals its entry's; the cardinalities sum to 6, which is `totalCardinality`;
   the entries number 3, which is `chunkCount`.

For `v1.0-metadata.crbm` (220 bytes) the footer's flags are `0x0C` (little-endian and extension) and `indexOffset` is
90. The 12 bytes before it are the trailer: `3f 00 00 00` (63 bytes of sections), a CRC, and `CRBX`. The block starts at
90 − 12 − 63 = 15, right after the payloads, with the section header `01 3a 00 00 00` (type 1, 58 bytes) and then the 58
bytes of canonical JSON. For the encrypted metadata golden the flags are `0x1D` (encrypted, little-endian, extension and sealed metadata), the footer's `chunkCount`
and `totalCardinality` are zero, the index nonce at footer offset 40 is `00 00 00 00 00 00 00 00 00 00 00 05` with the tag
after it, each payload is 28 bytes longer than its cleartext (the nonce is the first 12 bytes), and the associated data
is built as in [section 8](#8-encryption-at-rest).
