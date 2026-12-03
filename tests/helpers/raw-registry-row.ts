/**
 * Writes a row of a `MemoryRegistryDriver` the way a foreign or hostile writer of the registry's own store would: past
 * the library's patch validator, which such a writer does not run. The row keeps its incarnation and takes a new token,
 * as any write does, and, as a write of a resolved field does, names itself the row's `pointerId` unless `changes` sets
 * one. For tests that need a state the validator refuses to reach by a patch (wrappings replaced, a
 * marker planted or removed).
 */
import type { RegistryRecord, SegmentRef } from '@/core/ports';
import { segmentKey } from '@/core/keys';
import { incarnationOf } from '@/core/token';
import type { MemoryRegistryDriver } from '@/drivers/memory';

interface MemoryInternals {
  readonly rows: Map<string, RegistryRecord>;
  nextToken(incarnation: string): string;
}

/** Replaces `changes`' fields on the row of `ref` (a field set to `undefined` is removed) and returns the new token. */
export function writeRowRaw(
  registry: MemoryRegistryDriver,
  ref: SegmentRef,
  changes: Partial<RegistryRecord>,
): string {
  const inner = registry as unknown as MemoryInternals;
  const key = segmentKey(ref);
  const row = inner.rows.get(key);
  if (row === undefined) throw new Error('no row to write');
  const token = inner.nextToken(incarnationOf(row.token)!);
  inner.rows.set(key, {
    ...row,
    pointerId: token,
    ...changes,
    token,
    updatedAt: row.updatedAt + 1,
  });
  return token;
}
