/**
 * The golden files under `tests/golden/roaring/`: CRoaring's recorded bytes, reads and operation results, and the
 * manifest that describes them. `README.md` in that folder says what each part is and how to regenerate it.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { buildRecipe, describeDifference, firstDifference, type Recipe } from './corpus';

export const GOLDEN_DIR = fileURLToPath(new URL('../golden/roaring/', import.meta.url));
export const REGENERATE =
  'regenerate with `node scripts/oracle/generate-goldens.cjs` (see tests/golden/roaring/README.md)';

/** A stored answer: its length and SHA-256, and the file holding the raw bytes when it is small enough to keep. */
export interface Stored {
  readonly length: number;
  readonly sha256: string;
  readonly file?: string;
}

export interface ByteCase {
  readonly id: string;
  readonly name: string;
  readonly recipe: Recipe;
  readonly count: number;
  readonly optimized: Stored;
  readonly plain: Stored;
}

export interface ReadCase extends Stored {
  readonly file: string;
  readonly id: string;
  readonly name: string;
  readonly format: 'accepted' | 'rejected';
  readonly rule?: string;
  readonly croaring: { readonly verdict: 'accepted' | 'rejected' };
  readonly count?: number;
  readonly idsSha256?: string;
  readonly expect?: Recipe;
}

export interface PrefixCase {
  readonly id: string;
  readonly name: string;
  readonly source: string;
  readonly prefixLengths: readonly [number, number];
  readonly format: 'rejected';
  readonly croaringAcceptedLengths: readonly number[];
}

/** `optimized` operands are run-optimized before they are combined; `plain` ones are built from their ids. */
export interface OpOperand {
  readonly name: string;
  readonly recipe: Recipe;
  readonly form: 'plain' | 'optimized';
  readonly count: number;
}

export interface OpCase {
  readonly id: string;
  readonly left: OpOperand;
  readonly right: OpOperand;
  readonly results: Record<'and' | 'or' | 'andNot' | 'xor', Stored & { readonly count: number }>;
}

export interface SpecFile extends Stored {
  readonly file: string;
  readonly form: string;
  readonly url: string;
  readonly count: number;
}

export interface Manifest {
  readonly generator: string;
  readonly roaring: {
    readonly version: string;
    readonly croaring: string;
    readonly integrity: string;
  };
  readonly rawLimitBytes: number;
  readonly spec: {
    readonly repository: string;
    readonly commit: string;
    readonly licence: string;
    readonly recipe: Recipe;
    readonly files: readonly SpecFile[];
  };
  readonly bytes: readonly ByteCase[];
  readonly reads: readonly ReadCase[];
  readonly prefixes: readonly PrefixCase[];
  readonly ops: readonly OpCase[];
}

export const manifest = JSON.parse(readFileSync(`${GOLDEN_DIR}manifest.json`, 'utf8')) as Manifest;

export const sha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

/** The SHA-256 of ids as little-endian 32-bit words, as the generator records a decoded set. */
export function idsSha256(ids: readonly number[]): string {
  return sha256(new Uint8Array(Uint32Array.from(ids).buffer));
}

/** The file's bytes. */
export function readGolden(file: string): Uint8Array {
  return new Uint8Array(readFileSync(`${GOLDEN_DIR}${file}`));
}

/**
 * Holds `got` to a stored answer: byte for byte when the answer keeps its file, by length and SHA-256 when it does not
 * (the first difference cannot be named then; the length still can).
 */
export function expectStored(label: string, got: Uint8Array, want: Stored): void {
  if (want.file !== undefined) {
    const bytes = readGolden(want.file);
    expect(
      firstDifference(got, bytes),
      describeDifference(`${label}: against ${want.file}`, got, bytes),
    ).toBe(-1);
    return;
  }
  expect(got.length, `${label}: length against the recorded ${want.length}`).toBe(want.length);
  expect(sha256(got), `${label}: SHA-256 against the recorded digest`).toBe(want.sha256);
}

/** The ascending ids of a case's recipe. */
export const idsOf = (recipe: Recipe): number[] => buildRecipe(recipe);
