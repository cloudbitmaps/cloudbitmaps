import { flagshipCodec } from '@/roaring-codec';

/**
 * The codec the store runs: the one `CloudRoaring` hands the engine. Core's suites build their engines, bitmaps and
 * chunk bytes with it, so they test core on the codec users run.
 */
export const storeCodec = flagshipCodec();
