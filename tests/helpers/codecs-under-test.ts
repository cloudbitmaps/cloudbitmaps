/**
 * The codecs the codec oracle suite (`roaring/codec-oracle.test.ts`) runs.
 *
 * A codec under test (a {@link CodecInterface}) is held to the stored-byte rule (`format-rule.ts`, held to CRoaring's
 * recorded bytes by the golden files) and to a plain `Set` (`set-model.ts`). The seeded generators and comparison
 * helpers are in `corpus.ts`, the written rule and the naive reader in `format-rule.ts`.
 */
import type { CodecInterface } from '@cloudbitmaps/core';
import { tsRoaringCodec } from '@/ts-roaring/bitmap';

/** A codec the oracle suite holds to the rule and the model. */
export interface CodecUnderTest {
  readonly name: string;
  readonly codec: CodecInterface;
}

/** Every codec the suite runs against, each held to the rule and the model. A further codec is one more entry here. */
export const CODECS: readonly CodecUnderTest[] = [{ name: 'TypeScript', codec: tsRoaringCodec }];
