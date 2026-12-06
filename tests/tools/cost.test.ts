import { writeCrbmGeneration } from '../helpers/crbm-write';
vi.mock('@/core/crbm/reader', async (original) =>
  (await import('../helpers/chunks-not-kept')).withoutKeptChunks(await original()),
);

import { TsBitmap } from '@/ts-roaring/bitmap';
import { portableBytes } from '../helpers/format-rule';
import { CloudRoaring, ValidationError, type Segment } from '@/index';
import { CrbmStorageChunkSource } from '@/core/crbm-storage-source';
import type { StorageChunkSource } from '@cloudbitmaps/core/driver-kit';
import {
  AWS_US_EAST_1_ONDEMAND,
  ELASTICACHE_REDIS_US_EAST_1_ONDEMAND,
  ONE_REDIS_HA_CLUSTER,
  estimateCost,
  groundedReport,
  type CostReport,
  type PricingProfile,
  type RedisSizing,
  type Workload,
} from '@cloudbitmaps/tools';
import { ObjectStoreRegistry } from '@/drivers/_shared/object-registry';
import { CountingObjectStore, counting } from '../helpers/counting';
import { seededStore } from '../helpers/loaded';
import { RETENTION_SWEEP_REQUESTS } from '@/tools/cost';
import { LIST_COLLECTION_CADENCE } from '@/core/generation-gc';
import { brandAsBackend, type GenKey } from '@/core/ports';
import { MemoryStorageDriver } from '@/drivers/memory';
import { chunkReads } from '../helpers/chunk-reads';

/**
 * The cost model of a loaded store. There is no per-id write term — data arrives only as a generation, so the
 * write side is `loads` (object PUTs) and the only crossover that exists is the read one.
 */

const GIB = 1024 ** 3;
const P = AWS_US_EAST_1_ONDEMAND;
/** The default rates against one Redis-HA cluster, whatever the data size: the arithmetic of the verdict, alone. */
const FLAT: PricingProfile = { ...P, redis: ONE_REDIS_HA_CLUSTER };
const SECONDS_PER_MONTH = 730 * 3600; // 2,628,000: a 730-hour month, as the cloud price lists bill

describe('AWS_US_EAST_1_ONDEMAND', () => {
  // It is exported so a caller can clone and tweak it for their own region.
  //
  // A block that restates JavaScript — that `??` falls back, that a spread copies — cannot fail for the
  // reason this block exists. Every number below is HAND-MAINTAINED from published cloud pricing, and a stale
  // or fat-fingered edit to any of them changes every estimate this library produces while every other test
  // stays green — so the profile is pinned WHOLE. That is also the assertion that fails loudest when a price
  // is deliberately updated, which is when someone should be looking at it.
  it('is the exact published rate card, every field pinned', () => {
    expect(AWS_US_EAST_1_ONDEMAND).toEqual({
      name: 'aws-us-east-1-ondemand',
      storage: { getPerMillion: 0.4, putPerMillion: 5.0, storagePerGiBMonth: 0.023 },
      redis: { sizedToData: ELASTICACHE_REDIS_US_EAST_1_ONDEMAND },
    });
    expect(AWS_US_EAST_1_ONDEMAND.redis).toEqual({
      sizedToData: ELASTICACHE_REDIS_US_EAST_1_ONDEMAND,
    });
  });

  it('is the profile `estimateCost` falls back to, and the fallback is not vacuous', () => {
    const input = { segments: [{ sizeBytes: 1.2e9 }], workload: { readsPerSec: 10 } };
    expect(estimateCost(input)).toEqual(
      estimateCost({ ...input, pricing: AWS_US_EAST_1_ONDEMAND }),
    );
    // `??` would satisfy the line above against ANY profile, so prove the default actually reaches the
    // arithmetic: a profile with different rates must produce a different answer.
    const dearer: PricingProfile = {
      ...AWS_US_EAST_1_ONDEMAND,
      name: 'dearer',
      storage: { ...AWS_US_EAST_1_ONDEMAND.storage, getPerMillion: 40 },
    };
    expect(estimateCost({ ...input, pricing: dearer })).not.toEqual(estimateCost(input));
  });
});

/** All these ids live in chunk 0 (they are < 65,536), so the segment is exactly one serialized bitmap. */
const ONE_CHUNK_IDS = [1, 2, 3, 9, 77];
/** Bytes that one chunk holds: the format rule's portable bytes of its ids, written without the store's codec. */
const ONE_CHUNK_BYTES = portableBytes(ONE_CHUNK_IDS, 'optimized').length;

// ---------------------------------------------------------------------------------------------------
// Redis sized to the data. One $346 cluster is the wrong baseline for every workload, in both directions: 200 MB
// fits a node a tenth of its price, and 2 TB does not fit it at all. So the default prices the cheapest ElastiCache
// cluster that holds the stored bytes, from AWS's price list. The expected figures below are worked by hand from
// that price list, not by the code under test.
// ---------------------------------------------------------------------------------------------------
describe('Redis sized to the data', () => {
  const HOURS = 730;
  const MONTH = (nodes: number, hourlyUSD: number): number => nodes * hourlyUSD * HOURS;
  const GET_USD = P.storage.getPerMillion / 1e6;
  /** The point-read rate whose GETs cost `usd` a month, with no cache. */
  const readsFor = (usd: number): number => usd / (SECONDS_PER_MONTH * GET_USD);
  const report = (sizeBytes: number, pricing?: PricingProfile, workload?: Workload) =>
    estimateCost({
      segments: [{ sizeBytes }],
      ...(pricing ? { pricing } : {}),
      ...(workload ? { workload } : {}),
    });
  const baselineFor = (sizeBytes: number, pricing?: PricingProfile) =>
    report(sizeBytes, pricing).redisBaseline;
  /** The cluster a sized baseline priced. A fixed one has none, and that is a failure here. */
  const clusterOf = (b: CostReport['redisBaseline']) => {
    if (b.basis !== 'sized-to-data') throw new Error(`expected a sized baseline, got ${b.basis}`);
    return b.cluster;
  };
  /** The Redis note, which comes last so the notes a report already carried keep their places. */
  const redisNote = (r: CostReport): string => r.assumptions.notes.at(-1) ?? '';
  const catalogue = (
    nodeTypes: RedisSizing['nodeTypes'],
    over: Partial<RedisSizing> = {},
  ): PricingProfile => ({
    ...P,
    redis: {
      sizedToData: {
        source: 'test',
        replicasPerShard: 2,
        reservedMemoryFraction: 0.25,
        nodeTypes,
        ...over,
      },
    },
  });

  it('is the exact sourced catalogue, every row pinned', () => {
    // Hand-maintained from AWS's price list: a fat-fingered price moves every verdict while everything else passes.
    expect(ELASTICACHE_REDIS_US_EAST_1_ONDEMAND).toEqual({
      source: 'ElastiCache for Redis OSS, us-east-1 on-demand, AWS price list 20260914063714',
      replicasPerShard: 2,
      reservedMemoryFraction: 0.25,
      nodeTypes: [
        { name: 'cache.t4g.micro', memoryGiB: 0.5, hourlyUSD: 0.016, maxShards: 1 },
        { name: 'cache.t4g.small', memoryGiB: 1.37, hourlyUSD: 0.032, maxShards: 1 },
        { name: 'cache.t4g.medium', memoryGiB: 3.09, hourlyUSD: 0.065, maxShards: 1 },
        { name: 'cache.m6g.large', memoryGiB: 6.38, hourlyUSD: 0.149 },
        { name: 'cache.r6g.large', memoryGiB: 13.07, hourlyUSD: 0.206 },
        { name: 'cache.r6g.xlarge', memoryGiB: 26.32, hourlyUSD: 0.411 },
        { name: 'cache.r6g.2xlarge', memoryGiB: 52.82, hourlyUSD: 0.821 },
        { name: 'cache.r6g.4xlarge', memoryGiB: 105.81, hourlyUSD: 1.642 },
        { name: 'cache.r6g.8xlarge', memoryGiB: 209.55, hourlyUSD: 3.284 },
        { name: 'cache.r6g.12xlarge', memoryGiB: 317.77, hourlyUSD: 4.925 },
        { name: 'cache.r6g.16xlarge', memoryGiB: 419.09, hourlyUSD: 6.567 },
        { name: 'cache.r6gd.xlarge', memoryGiB: 26.32, ssdGiB: 99.33, hourlyUSD: 0.781 },
        { name: 'cache.r6gd.2xlarge', memoryGiB: 52.82, ssdGiB: 199.07, hourlyUSD: 1.56 },
        { name: 'cache.r6gd.4xlarge', memoryGiB: 105.81, ssdGiB: 398.14, hourlyUSD: 3.12 },
        { name: 'cache.r6gd.8xlarge', memoryGiB: 209.55, ssdGiB: 796.28, hourlyUSD: 6.24 },
        { name: 'cache.r6gd.12xlarge', memoryGiB: 317.77, ssdGiB: 1194.42, hourlyUSD: 9.358 },
        { name: 'cache.r6gd.16xlarge', memoryGiB: 419.09, ssdGiB: 1592.56, hourlyUSD: 12.477 },
      ],
    });
    // Frozen all the way down: a caller who mutates the shared default would move every other caller's verdicts.
    expect(Object.isFrozen(ELASTICACHE_REDIS_US_EAST_1_ONDEMAND.nodeTypes[0])).toBe(true);
    expect(Object.isFrozen(AWS_US_EAST_1_ONDEMAND)).toBe(true);
    expect(Object.isFrozen(AWS_US_EAST_1_ONDEMAND.storage)).toBe(true);
    expect(Object.isFrozen(AWS_US_EAST_1_ONDEMAND.redis)).toBe(true);
    expect(Object.isFrozen(ONE_REDIS_HA_CLUSTER)).toBe(true);
    // This file is an ES module, so strict: the change throws rather than landing.
    expect(() => {
      (AWS_US_EAST_1_ONDEMAND as { redis: unknown }).redis = { monthlyUSD: 1 };
    }).toThrow(TypeError);
  });

  it('keeps the one-cluster anchor fixed at $346, which is not what the catalogue prices', () => {
    // 3 × cache.m7g.large at $0.158 an hour: the cluster behind the published crossover and the calibration.
    expect(ONE_REDIS_HA_CLUSTER).toEqual({ monthlyUSD: 346 });
    expect(Math.round(MONTH(3, 0.158))).toBe(346);
    // At 5 GB, which that cluster holds, the catalogue finds a cheaper one.
    expect(baselineFor(5e9).monthlyUSD).toBeLessThan(346);
  });

  it.each([
    // [label, bytes, node type, shards, nodes, hourly] — worked by hand: usable = memory × 0.75 (+ SSD).
    ['an empty store at the smallest cluster, not at none', 0, 'cache.t4g.micro', 1, 3, 0.016],
    ['200 MB on one burstable micro', 200e6, 'cache.t4g.micro', 1, 3, 0.016],
    // 1.2 GiB is more than a t4g.small leaves free (1.03 GiB), and a burstable node is priced as one shard.
    ['1.2 GiB on a t4g.medium', 1.2 * GIB, 'cache.t4g.medium', 1, 3, 0.065],
    // 4.66 GiB fits the 4.79 GiB an m6g.large leaves free.
    ['5 GB on an m6g.large', 5e9, 'cache.m6g.large', 1, 3, 0.149],
    // 18.63 GiB fits the 19.74 GiB of one r6g.xlarge; two shards of r6g.large would be $902.28, $2.19 more.
    ['20 GB on one r6g.xlarge shard', 20e9, 'cache.r6g.xlarge', 1, 3, 0.411],
    // 1,862.6 GiB fits one r6gd.16xlarge shard's 1,906.9 GiB of memory and SSD.
    ['2 TB on one data-tiering shard', 2e12, 'cache.r6gd.16xlarge', 1, 3, 12.477],
  ])('prices %s', (_label, bytes, nodeType, shards, nodes, hourly) => {
    const b = baselineFor(bytes);
    expect(clusterOf(b)).toEqual({ nodeType, shards, nodes, dataTiering: /r6gd/.test(nodeType) });
    expect(b.monthlyUSD).toBeCloseTo(MONTH(nodes, hourly), 9);
  });

  it('prices 2 TB all in memory at 95 shards of r6g.xlarge, when the catalogue has no data tiering', () => {
    const inMemory = catalogue(
      ELASTICACHE_REDIS_US_EAST_1_ONDEMAND.nodeTypes.filter((n) => n.ssdGiB === undefined),
    );
    const b = baselineFor(2e12, inMemory);
    // 1,862.6 GiB over 19.74 GiB a shard is 94.4, so 95 shards and 285 nodes: $85,508.55, where eight shards of
    // r6g.12xlarge would be $86,286.00.
    expect(clusterOf(b)).toEqual({
      nodeType: 'cache.r6g.xlarge',
      shards: 95,
      nodes: 285,
      dataTiering: false,
    });
    expect(b.monthlyUSD).toBeCloseTo(MONTH(285, 0.411), 9);
    // Past a thousand, the words carry separators, as every page that quotes them does.
    // 50 TB all in memory is 587 shards of r6g.4xlarge: 46,566 GiB over the 79.36 GiB each leaves free.
    expect(redisNote(report(50e12, inMemory))).toContain(
      '587 shards, 1,761 cache.r6g.4xlarge nodes',
    );
  });

  it('is the cheapest in the catalogue that holds the data, and does hold it', () => {
    const { nodeTypes, reservedMemoryFraction, replicasPerShard } =
      ELASTICACHE_REDIS_US_EAST_1_ONDEMAND;
    const sizes = [
      0,
      1e6,
      3e8,
      1.1 * GIB,
      2.5 * GIB,
      4.7 * GIB,
      9 * GIB,
      40 * GIB,
      300 * GIB,
      5000 * GIB,
    ];
    for (const bytes of sizes) {
      const gib = bytes / GIB;
      const b = baselineFor(bytes);
      const cluster = clusterOf(b);
      const row = nodeTypes.find((n) => n.name === cluster.nodeType);
      if (row === undefined)
        throw new Error(`priced a node type not in the catalogue: ${cluster.nodeType}`);
      const usable = row.memoryGiB * (1 - reservedMemoryFraction) + (row.ssdGiB ?? 0);
      expect(cluster.shards * usable).toBeGreaterThanOrEqual(gib - 1e-9);
      expect(cluster.shards).toBeLessThanOrEqual(row.maxShards ?? Infinity);
      expect(cluster.nodes).toBe(cluster.shards * (1 + replicasPerShard));
      expect(cluster.dataTiering).toBe(row.ssdGiB !== undefined);
      // Brute force: no row, at any shard count that holds the data, is cheaper.
      for (const n of nodeTypes) {
        const u = n.memoryGiB * (1 - reservedMemoryFraction) + (n.ssdGiB ?? 0);
        const need = Math.max(1, Math.ceil(gib / u));
        if (n.maxShards !== undefined && need > n.maxShards) continue;
        expect(MONTH(need * (1 + replicasPerShard), n.hourlyUSD)).toBeGreaterThanOrEqual(
          b.monthlyUSD - 1e-9,
        );
      }
    }
  });

  it('never prices more data at a cheaper Redis', () => {
    let last = 0;
    for (let bytes = 1e5; bytes < 1e13; bytes *= 1.37) {
      const usd = baselineFor(bytes).monthlyUSD;
      expect(usd).toBeGreaterThanOrEqual(last);
      last = usd;
    }
  });

  it('does not charge a shard to rounding when the data is an exact multiple of what a node holds', () => {
    // 0.6 GiB less a quarter is 0.45 GiB, and 2.25 GiB is five of those — which floating point divides to
    // 5.000000000000001, and a plain ceiling rounds to six.
    const pricing = catalogue([{ name: 'n', memoryGiB: 0.6, hourlyUSD: 1 }], {
      replicasPerShard: 0,
    });
    expect(clusterOf(baselineFor(2.25 * GIB, pricing))).toMatchObject({ shards: 5, nodes: 5 });
    // A byte more does need the sixth.
    expect(clusterOf(baselineFor(2.25 * GIB + 1, pricing))).toMatchObject({ shards: 6, nodes: 6 });
  });

  it('is what the verdict, the rationale and the crossover are measured against', () => {
    // A deployment of 20 GB, one cold intersect a second, and the rest: shaped like the sizing guide's medium one, with
    // numbers of its own.
    const r = estimateCost({
      segments: [{ sizeBytes: 4_000_000, count: 5_000 }],
      workload: {
        intersectsPerSec: 1,
        chunksPerIntersect: 200,
        readsPerSec: 50,
        cacheHitRate: 0.8,
        loadsPerMonth: 150_000,
        hotSegments: 200,
        readerProcesses: 3,
      },
    });
    expect(r.redisBaseline.monthlyUSD).toBeCloseTo(MONTH(3, 0.411), 9);
    expect(r.verdict).toBe('win'); // $281 against $900, where one $346 cluster would make it 81%
    expect(r.rationale).toContain(
      'under the $900.09/mo Redis that would hold 18.63 GiB (1 shard of 3 cache.r6g.xlarge nodes)',
    );
    // Where the two baselines disagree: 2 TB at rest is 12% of one cluster, but 0.16% of the Redis that holds it.
    expect(report(2e12).verdict).toBe('win-big');
    expect(report(2e12, FLAT).verdict).toBe('win');
    const fixedCosts = r.monthlyUSD.byOp.storage + r.monthlyUSD.byOp.pointerRefresh;
    expect(r.redisCrossover.readsPerSec).toBeCloseTo(
      (MONTH(3, 0.411) - fixedCosts) / (SECONDS_PER_MONTH * GET_USD * 0.2),
      6,
    );
  });

  it('says which Redis a win-big is measured against', () => {
    const r = report(2e12);
    expect(r.verdict).toBe('win-big');
    expect(r.rationale).toContain(
      '≤10% of the $27324.63/mo Redis that would hold 1.82 TiB (1 shard of 3 cache.r6gd.16xlarge nodes)',
    );
  });

  it('draws the win / lose-zone line at the sized Redis, in both directions', () => {
    // 20 GB: its Redis is $900.09. $500 of reads is a win against it, and a lose-zone against one cluster.
    const mid = { readsPerSec: readsFor(500) };
    expect(report(20e9, undefined, mid).verdict).toBe('win');
    expect(report(20e9, FLAT, mid).verdict).toBe('lose-zone');
    // 200 MB: its Redis is $35.04. $100 of reads is a lose-zone against it, and a win against one cluster.
    const small = { readsPerSec: readsFor(100) };
    const r = report(200e6, undefined, small);
    expect(r.verdict).toBe('lose-zone');
    expect(r.rationale).toContain(
      'exceeds the $35.04/mo Redis that would hold 190.73 MiB (1 shard of 3 cache.t4g.micro nodes)',
    );
    expect(report(200e6, FLAT, small).verdict).toBe('win');
  });

  it('says what it priced, how, and which way the pricing leans', () => {
    const note = redisNote(report(20e9));
    for (const words of [
      'cheapest cluster in the catalogue that holds the 18.63 GiB stored',
      '1 shard of 3 cache.r6g.xlarge nodes',
      'each shard a primary and 2 replica(s)',
      '25% of memory reserved',
      '(ElastiCache for Redis OSS, us-east-1 on-demand, AWS price list 20260914063714)',
      // Two leanings, one each way: the bytes are a floor on Redis's memory, and the price a ceiling on its bill.
      'a floor on the memory Redis needs',
      'can cost less than the catalogue prices it',
    ]) {
      expect(note).toContain(words);
    }
    expect(note).not.toMatch(/data-tiering|cardinality|no bytes are counted/);
    const tiered = redisNote(report(2e12));
    expect(tiered).toContain('cache.r6gd.16xlarge is a data-tiering node');
    expect(tiered).toContain('regularly read up to 20% of their data');
  });

  it("describes a caller's own catalogue in its own terms", () => {
    const sizedToData: RedisSizing = {
      source: 'my rates',
      replicasPerShard: 1,
      reservedMemoryFraction: 0.1,
      nodeTypes: [
        { name: 'plain', memoryGiB: 1, ssdGiB: 0, hourlyUSD: 1 },
        { name: 'tiered', memoryGiB: 1, ssdGiB: 10, hourlyUSD: 5 },
      ],
    };
    const pricing: PricingProfile = { ...P, redis: { sizedToData } };
    const note = (gib: number, p = pricing): string => redisNote(report(gib * GIB, p));
    // 2 GiB: plain leaves 0.9 GiB a node, so 3 shards and 6 nodes at $4,380; tiered would be 2 nodes at $7,300.
    const two = note(2);
    expect(two).toContain('3 shards, 6 plain nodes');
    expect(two).toContain('a primary and 1 replica(s), 10% of memory reserved (my rates)');
    expect(two).not.toMatch(/data-tiering/); // ssdGiB: 0 is not a data-tiering node
    expect(clusterOf(report(2 * GIB, pricing).redisBaseline).dataTiering).toBe(false);
    // 20 GiB: plain needs 46 nodes ($33,580); tiered holds 10.9 GiB a node, so 2 shards and 4 nodes ($14,600).
    expect(note(20)).toContain('tiered is a data-tiering node');
    const single: PricingProfile = {
      ...P,
      redis: { sizedToData: { ...sizedToData, replicasPerShard: 0 } },
    };
    expect(note(0.5, single)).toContain('1 shard of 1 plain node,');
  });

  it('says a reserve in the precision it was given', () => {
    const pricing = catalogue([{ name: 'n', memoryGiB: 1, hourlyUSD: 1 }], {
      reservedMemoryFraction: 0.004,
    });
    expect(redisNote(report(1e6, pricing))).toContain('0.4% of memory reserved');
    // 0.07 × 100 is 7.000000000000001 in floating point.
    const seven = catalogue([{ name: 'n', memoryGiB: 1, hourlyUSD: 1 }], {
      reservedMemoryFraction: 0.07,
    });
    expect(redisNote(report(1e6, seven))).toContain('7% of memory reserved (test)');
  });

  it('says when a size came from cardinality, which can overstate the Redis', () => {
    const fromCardinality = redisNote(estimateCost({ segments: [{ cardinality: 1_000_000 }] }));
    expect(fromCardinality).toContain('holds the 1.91 MiB stored');
    expect(fromCardinality).toContain('Some segment sizes came from cardinality, at 2 bytes an id');
    const measured = redisNote(estimateCost({ segments: [{ sizeBytes: 2e6 }] }));
    expect(measured).not.toContain('cardinality');
    // A spec counted zero times sizes nothing, so it cannot have overstated anything.
    const uncounted = redisNote(
      estimateCost({ segments: [{ sizeBytes: 2e6 }, { cardinality: 1e6, count: 0 }] }),
    );
    expect(uncounted).not.toContain('cardinality');
    // Nor can a cardinality of zero, which sizes nothing either.
    expect(redisNote(estimateCost({ segments: [{ cardinality: 0 }] }))).not.toContain(
      'cardinality',
    );
    // sizeBytes wins over cardinality, so a spec that states both is sized by its bytes, which it says as bytes:
    // 5,000,000 ids would be 9.54 MiB.
    const both = redisNote(estimateCost({ segments: [{ sizeBytes: 2e6, cardinality: 5e6 }] }));
    expect(both).toContain('holds the 1.91 MiB stored');
    expect(both).not.toContain('cardinality');
    // A spec of zero bytes sizes nothing, from cardinality or from anything else.
    const neither = redisNote(estimateCost({ segments: [{ sizeBytes: 2e6 }, { sizeBytes: 0 }] }));
    expect(neither).toContain('holds the 1.91 MiB stored');
    expect(neither).not.toContain('cardinality');
  });

  it('says when it had no bytes to size to, in the rationale as well as the note', () => {
    const none = report(0, undefined, { readsPerSec: readsFor(100) });
    expect(redisNote(none)).toContain(
      'as no bytes are counted, because nothing is stored or nothing was measured',
    );
    // Not "the Redis that would hold 0 bytes", as if that were a measurement.
    expect(none.rationale).toContain(
      'exceeds the $35.04/mo cheapest Redis cluster in the catalogue, as no bytes are counted',
    );
    expect(none.rationale).not.toContain('would hold');
    // Less than a byte rounds to none, and says so; a byte does not.
    expect(redisNote(report(0.4))).toContain('as no bytes are counted');
    expect(redisNote(report(1))).not.toContain('no bytes are counted');
    // A fixed baseline was not sized to anything, so it has nothing to say about the bytes.
    expect(redisNote(report(0, FLAT))).not.toContain('no bytes are counted');
  });

  it('says a size in the unit it fills, rounded before the unit is chosen', () => {
    expect(redisNote(report(1))).toContain('holds the 1 byte stored');
    expect(redisNote(report(20))).toContain('holds the 20 bytes stored');
    expect(redisNote(report(1023.6))).toContain('holds the 1.00 KiB stored');
    expect(redisNote(report(1_048_575))).toContain('holds the 1.00 MiB stored');
    expect(redisNote(report(2e12))).toContain('holds the 1.82 TiB stored');
    // From exactly one of a unit, it is that unit, up to the largest.
    expect(redisNote(report(1023))).toContain('holds the 1023 bytes stored');
    expect(redisNote(report(1024))).toContain('holds the 1.00 KiB stored');
    expect(redisNote(report(1024 ** 2))).toContain('holds the 1.00 MiB stored');
    expect(redisNote(report(1024 ** 5))).toContain('holds the 1.00 PiB stored');
  });

  it('keeps a fixed baseline as given, whatever the data size, and words it as a baseline', () => {
    for (const bytes of [0, 20e9, 2e12]) {
      expect(baselineFor(bytes, FLAT)).toStrictEqual({ basis: 'fixed', monthlyUSD: 346 });
    }
    expect(report(0, FLAT).rationale).toContain('≤10% of the $346/mo baseline');
    const own: PricingProfile = { ...P, redis: { monthlyUSD: 1000 } };
    const r = report(0, own, { readsPerSec: readsFor(500) });
    expect(r.redisBaseline).toStrictEqual({ basis: 'fixed', monthlyUSD: 1000 });
    expect(r.verdict).toBe('win'); // $500 against $1,000, where it is a lose-zone against $346
    expect(r.redisCrossover.readsPerSec).toBeCloseTo(readsFor(1000), 6);
    expect(r.rationale).toContain('under the $1000/mo baseline');
    expect(report(0, own, { readsPerSec: readsFor(1500) }).rationale).toContain(
      'exceeds the $1000/mo flat baseline',
    );
    expect(redisNote(r)).toBe('Redis priced at the fixed $1000/mo given, whatever the data size.');
  });

  it('prices a burstable node as one shard, and says so when nothing in the catalogue holds the data', () => {
    const burst = (maxShards?: number) =>
      catalogue([
        { name: 'burst', memoryGiB: 1.37, hourlyUSD: 0.032, ...(maxShards ? { maxShards } : {}) },
      ]);
    expect(() => baselineFor(2 * GIB, burst(1))).toThrow(/no node type .* holds 2\.00 GiB/);
    // A size too small for GiB is said in the unit it fills here too.
    const tiny = catalogue([{ name: 'tiny', memoryGiB: 1e-6, hourlyUSD: 1, maxShards: 1 }]);
    expect(() => baselineFor(1e6, tiny)).toThrow(/holds 976\.56 KiB within its maxShards/);
    expect(clusterOf(baselineFor(2 * GIB, burst()))).toEqual({
      nodeType: 'burst',
      shards: 2,
      nodes: 6,
      dataTiering: false,
    });
  });

  it('breaks a price tie on nodes whatever order the catalogue lists the rows in', () => {
    const one = { name: 'one-gib', memoryGiB: 1, hourlyUSD: 1 };
    const two = { name: 'two-gib', memoryGiB: 2, hourlyUSD: 2 };
    for (const nodeTypes of [
      [one, two],
      [two, one],
    ]) {
      for (const replicasPerShard of [0, 1]) {
        // Two shards of one-gib or one of two-gib: the same price, and fewer nodes wins it.
        const b = baselineFor(
          2 * GIB,
          catalogue(nodeTypes, { replicasPerShard, reservedMemoryFraction: 0 }),
        );
        expect(clusterOf(b)).toEqual({
          nodeType: 'two-gib',
          shards: 1,
          nodes: 1 + replicasPerShard,
          dataTiering: false,
        });
        expect(b.monthlyUSD).toBeCloseTo(MONTH(1 + replicasPerShard, 2), 9);
      }
    }
    // A tie reached by different roundings is still a tie, even when rounding makes the fewer nodes the dearer:
    // 3 × 0.009 × 730 is 19.709999999999997, and 0.027 × 730 is 19.71.
    const thirds = { name: 'thirds', memoryGiB: 1, hourlyUSD: 0.009 };
    const whole = { name: 'whole', memoryGiB: 3, hourlyUSD: 0.027 };
    expect(MONTH(3, 0.009)).toBeLessThan(MONTH(1, 0.027)); // the premise: three nodes win on rounding alone
    for (const nodeTypes of [
      [thirds, whole],
      [whole, thirds],
    ]) {
      const rounded = catalogue(nodeTypes, { replicasPerShard: 0, reservedMemoryFraction: 0 });
      expect(clusterOf(baselineFor(3 * GIB, rounded)).nodeType).toBe('whole');
    }
    // A chain of near-ties is judged against the cheapest, not against whichever row led so far: A is the cheapest,
    // B is within a millionth of a dollar of it with fewer nodes, and C is just past the tolerance.
    const A = { name: 'A', memoryGiB: 1, hourlyUSD: 100 / (6 * HOURS) };
    const B = { name: 'B', memoryGiB: 2, hourlyUSD: 100.0000009 / (3 * HOURS) };
    const C = { name: 'C', memoryGiB: 6, hourlyUSD: 100.0000018 / HOURS };
    const orders = [
      [A, B, C],
      [A, C, B],
      [B, A, C],
      [B, C, A],
      [C, A, B],
      [C, B, A],
    ];
    for (const rows of orders) {
      const flat = catalogue(rows, { replicasPerShard: 0, reservedMemoryFraction: 0 });
      expect(clusterOf(baselineFor(6 * GIB, flat)).nodeType).toBe('B');
    }
    // An exact tie in price and nodes goes by name, so whether the answer tiers to SSD does not depend on the order.
    const plain = { name: 'plain', memoryGiB: 10, hourlyUSD: 1 };
    const tiered = { name: 'tiered', memoryGiB: 2, ssdGiB: 8, hourlyUSD: 1 };
    for (const rows of [
      [plain, tiered],
      [tiered, plain],
    ]) {
      const flat = catalogue(rows, { replicasPerShard: 0, reservedMemoryFraction: 0 });
      expect(clusterOf(baselineFor(5 * GIB, flat))).toMatchObject({
        nodeType: 'plain',
        dataTiering: false,
      });
    }
  });

  it('counts a saving of cents as a saving, and reports the price it compared', () => {
    // Three nodes at $0.0999 an hour are $218.78 a month, 22 cents under one at $0.30: not a tie, so they win.
    const cheaper = catalogue(
      [
        { name: 'thirds', memoryGiB: 1, hourlyUSD: 0.0999 },
        { name: 'whole', memoryGiB: 3, hourlyUSD: 0.3 },
      ],
      { replicasPerShard: 0, reservedMemoryFraction: 0 },
    );
    const b = baselineFor(3 * GIB, cheaper);
    expect(clusterOf(b).nodeType).toBe('thirds');
    expect(b.monthlyUSD).toBeCloseTo(MONTH(3, 0.0999), 9); // $218.781, not rounded to the cent
  });

  it('prices the catalogue it validated, reading each value once', () => {
    // A row whose price reads valid for validation and negative afterwards would price a cluster below zero.
    let reads = 0;
    const shifty = {
      name: 'shifty',
      memoryGiB: 10,
      get hourlyUSD() {
        reads += 1;
        return reads === 1 ? 1 : -5;
      },
    };
    const b = baselineFor(1e6, catalogue([shifty], { replicasPerShard: 0 }));
    expect(b.monthlyUSD).toBeCloseTo(MONTH(1, 1), 9);
    expect(reads).toBe(1);
  });

  it('reads a shape wherever its value comes from', () => {
    // A price reached through a getter, a prototype or a Proxy is given, and so is one beside an undefined sizedToData.
    const shapes = [
      new (class {
        get monthlyUSD() {
          return 346;
        }
      })(),
      Object.create(ONE_REDIS_HA_CLUSTER) as { monthlyUSD: number },
      new Proxy({}, { get: (_t, key) => (key === 'monthlyUSD' ? 346 : undefined) }),
      { monthlyUSD: 346, sizedToData: undefined },
    ];
    for (const redis of shapes) {
      const pricing = { ...P, redis } as unknown as PricingProfile;
      expect(baselineFor(5e9, pricing)).toStrictEqual({ basis: 'fixed', monthlyUSD: 346 });
    }
  });

  it('refuses a Redis given both ways, or neither, rather than silently dropping a figure', () => {
    // The idiom for "compare with my cluster" before sizing: spread the default's redis and set a price.
    const both = { ...P, redis: { ...P.redis, monthlyUSD: 500 } } as PricingProfile;
    expect(() => baselineFor(20e9, both)).toThrow(
      /exactly one of \{ monthlyUSD \} and \{ sizedToData \}, not both: spreading AWS_US_EAST_1_ONDEMAND\.redis keeps its sizedToData, so pass redis: \{ monthlyUSD \} alone/,
    );
    for (const redis of [{}, null, 346, undefined]) {
      const neither = { ...P, redis } as unknown as PricingProfile;
      expect(() => baselineFor(20e9, neither)).toThrow(ValidationError);
    }
    const noRedis = { name: P.name, storage: P.storage } as unknown as PricingProfile;
    expect(() => baselineFor(20e9, noRedis)).toThrow(ValidationError);
    // Neither shape: the message names both, rather than blaming the one field it guessed at.
    expect(() => baselineFor(20e9, { ...P, redis: {} } as unknown as PricingProfile)).toThrow(
      /^pricing\.redis must be exactly one of \{ monthlyUSD \} and \{ sizedToData \}$/,
    );
    // A key set to undefined gives nothing, so a Redis made only of such keys is neither shape.
    for (const redis of [{ sizedToData: undefined }, { monthlyUSD: undefined }]) {
      const pricing = { ...P, redis } as unknown as PricingProfile;
      expect(() => baselineFor(1e6, pricing)).toThrow(
        /exactly one of \{ monthlyUSD \} and \{ sizedToData \}$/,
      );
    }
    // A price that is there but is not a number is refused as the price it claims to be.
    const nullPrice = { ...P, redis: { monthlyUSD: null } } as unknown as PricingProfile;
    expect(() => baselineFor(1e6, nullPrice)).toThrow(/monthlyUSD must be a finite number/);
  });

  it('refuses a catalogue it cannot price honestly, each bad row by name', () => {
    const base = ELASTICACHE_REDIS_US_EAST_1_ONDEMAND;
    const good = { name: 'good', memoryGiB: 1, hourlyUSD: 1 };
    const cases: Array<[unknown, RegExp]> = [
      [null, /sizedToData must be a RedisSizing/],
      [{ ...base, source: '' }, /source must say where the prices come from/],
      [{ ...base, source: undefined }, /source must say where the prices come from/],
      [{ ...base, nodeTypes: [] }, /nodeTypes must list at least one node type/],
      [{ ...base, nodeTypes: undefined }, /nodeTypes must list at least one node type/],
      [{ ...base, replicasPerShard: -1 }, /replicasPerShard must be an integer >= 0/],
      [{ ...base, replicasPerShard: 1.5 }, /replicasPerShard must be an integer >= 0/],
      [{ ...base, reservedMemoryFraction: 1 }, /reservedMemoryFraction must be below 1/],
      [{ ...base, reservedMemoryFraction: -0.1 }, /reservedMemoryFraction must be a finite/],
      [{ ...base, reservedMemoryFraction: NaN }, /reservedMemoryFraction must be a finite/],
      // A bad row beside a good one: refused for itself, not only when nothing is left to price.
      [{ ...base, nodeTypes: [good, { ...good, name: '' }] }, /every node type needs a name/],
      [{ ...base, nodeTypes: [good, { ...good, name: 7 }] }, /every node type needs a name/],
      [{ ...base, nodeTypes: [good, null] }, /every node type needs a name/],
      [{ ...base, nodeTypes: [good, good] }, /\["good"\] is listed twice/],
      [
        { ...base, nodeTypes: [good, { ...good, name: 'z', memoryGiB: 0 }] },
        /\["z"\]\.memoryGiB must be above 0/,
      ],
      [
        { ...base, nodeTypes: [good, { ...good, name: 'z', memoryGiB: Infinity }] },
        /\["z"\]\.memoryGiB must be a finite/,
      ],
      [
        { ...base, nodeTypes: [good, { ...good, name: 'z', ssdGiB: -1 }] },
        /\["z"\]\.ssdGiB must be a finite/,
      ],
      [
        { ...base, nodeTypes: [good, { ...good, name: 'z', hourlyUSD: NaN }] },
        /\["z"\]\.hourlyUSD must be a finite/,
      ],
      [
        { ...base, nodeTypes: [good, { ...good, name: 'z', maxShards: 0 }] },
        /\["z"\]\.maxShards must be an integer >= 1/,
      ],
      [
        { ...base, nodeTypes: [good, { ...good, name: 'z', maxShards: 1.5 }] },
        /\["z"\]\.maxShards must be an integer >= 1/,
      ],
      [
        { ...base, nodeTypes: [good, { ...good, name: 'z', maxShards: -1 }] },
        /\["z"\]\.maxShards must be an integer >= 1/,
      ],
      // Number.MIN_VALUE GiB, half of it reserved, underflows to nothing: any data would need infinite shards.
      [
        {
          ...base,
          reservedMemoryFraction: 0.5,
          nodeTypes: [good, { ...good, name: 'dust', memoryGiB: Number.MIN_VALUE }],
        },
        /\["dust"\] leaves no memory for data once 0\.5 of it is reserved/,
      ],
      // Every field finite, and still no finite price for the one cluster that fits.
      [
        { ...base, nodeTypes: [{ ...good, name: 'dear', hourlyUSD: 1e308 }] },
        /prices 976\.56 KiB at no finite cost/,
      ],
    ];
    for (const [sizedToData, message] of cases) {
      const pricing = { ...P, redis: { sizedToData } } as unknown as PricingProfile;
      expect(() => baselineFor(1e6, pricing)).toThrow(ValidationError);
      expect(() => baselineFor(1e6, pricing)).toThrow(message);
    }
  });

  it('prices a grounded report against Redis sized to the segment it measured', async () => {
    const { store } = seededStore({ s: ONE_CHUNK_IDS });
    const { sizeBytes } = await store.segment('s').stat();
    const r = groundedReport({ storageBytes: sizeBytes });
    expect(r.redisBaseline).toEqual(baselineFor(ONE_CHUNK_BYTES));
    expect(clusterOf(r.redisBaseline).nodeType).toBe('cache.t4g.micro');
    // Any size this small prices the smallest cluster, so size it on a node that holds one byte: the shard count
    // is then the byte count the report sized Redis to.
    const perByte = catalogue([{ name: 'byte', memoryGiB: 1 / GIB, hourlyUSD: 1 }], {
      replicasPerShard: 0,
      reservedMemoryFraction: 0,
    });
    const sized = groundedReport({ storageBytes: sizeBytes, pricing: perByte });
    expect(clusterOf(sized.redisBaseline).shards).toBe(ONE_CHUNK_BYTES);
  });
});

describe('estimateCost (planning)', () => {
  it('at-rest, low-QPS is win-big and dominated by storage', () => {
    const r = estimateCost({ segments: [{ sizeBytes: 1.2e9 }] }); // ~1.2 GB, no traffic
    expect(r.verdict).toBe('win-big');
    expect(r.assumptions.grounded).toBe(false); // sizes were supplied, not measured
    // storage = 1.2e9 / GiB * $0.023/GiB-mo
    expect(r.monthlyUSD.byOp.storage).toBeCloseTo((1.2e9 / GIB) * 0.023, 6);
    expect(r.monthlyUSD.total).toBeLessThan(r.redisBaseline.monthlyUSD * 0.1);
  });

  it('sustained read QPS past the crossover is the lose-zone', () => {
    const r = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { readsPerSec: 1000 }, // well past the crossover
    });
    expect(r.verdict).toBe('lose-zone');
    expect(r.monthlyUSD.total).toBeGreaterThan(r.redisBaseline.monthlyUSD);
    expect(r.rationale).toMatch(/read/i);
  });

  it('the three verdict bands sit exactly on the 10% / 100% thresholds', () => {
    // Storage-only reports, so the total is a pure function of the byte count we choose.
    const bytesFor = (usd: number): number => (usd / 0.023) * GIB;
    // Against one cluster: sized to the data, the baseline would grow with the very bytes being varied.
    const flat = (usd: number) =>
      estimateCost({ segments: [{ sizeBytes: bytesFor(usd) }], pricing: FLAT });
    const atTenPercent = flat(34.6);
    expect(atTenPercent.verdict).toBe('win-big'); // `<=` 10% is still win-big
    const justOver = flat(34.7);
    expect(justOver.verdict).toBe('win');
    const atBaseline = flat(346);
    expect(atBaseline.verdict).toBe('lose-zone'); // `< redis` is a win; equal is not
  });

  it('read crossover matches the verified ~329 reads/sec against one cluster (storage S3 GET, no cache)', () => {
    const r = estimateCost({ segments: [{ sizeBytes: 0 }], pricing: FLAT });
    // 346 / (2,628,000 s/mo × $0.40/M GET) = 329.147… reads/s
    expect(r.redisCrossover.readsPerSec).toBeGreaterThanOrEqual(329);
    expect(r.redisCrossover.readsPerSec).toBeLessThan(330);
  });

  it('derives rough bytes from cardinality when no sizeBytes given (2 B/value)', () => {
    const r = estimateCost({ segments: [{ cardinality: 1_000_000 }] });
    expect(r.monthlyUSD.byOp.storage).toBeCloseTo((2_000_000 / GIB) * 0.023, 6);
  });
});

/** A grounded report of one segment, priced from the size its handle's `stat()` reports. */
async function reportOf(
  store: CloudRoaring,
  segment: string,
  options: { workload?: Workload; pricing?: PricingProfile } = {},
): Promise<CostReport> {
  return groundedReport({
    storageBytes: (await store.segment(segment).stat()).sizeBytes,
    ...options,
  });
}

describe('groundedReport (from stat().sizeBytes)', () => {
  it('grounded storage cost matches a direct byte count of the real chunk payload', async () => {
    const { store } = seededStore({ s: ONE_CHUNK_IDS });
    const r = await reportOf(store, 's');
    expect(r.assumptions.grounded).toBe(true); // measured, not supplied
    expect(r.monthlyUSD.byOp.storage).toBeCloseTo((ONE_CHUNK_BYTES / GIB) * 0.023, 9);
    expect(r.monthlyUSD.total).toBeCloseTo(r.monthlyUSD.byOp.storage, 9); // no workload → storage only
  });

  it('estimateCost and groundedReport agree when fed identical inputs', async () => {
    const { store } = seededStore({ s: ONE_CHUNK_IDS });
    const workload = { readsPerSec: 50, cacheHitRate: 0.5, loadsPerMonth: 30 };

    const grounded = await reportOf(store, 's', { workload });
    const planned = estimateCost({ segments: [{ sizeBytes: ONE_CHUNK_BYTES }], workload });

    expect(grounded.monthlyUSD).toEqual(planned.monthlyUSD);
    expect(grounded.redisCrossover).toEqual(planned.redisCrossover);
    expect(grounded.verdict).toBe(planned.verdict);
    // Only the provenance flag differs.
    expect(grounded.assumptions.grounded).toBe(true);
    expect(planned.assumptions.grounded).toBe(false);
  });

  it('a segment with no Storage generation has no size, and reports $0 storage that it did not measure', async () => {
    const { store } = seededStore();
    expect((await store.segment('empty').stat()).sizeBytes).toBeNull();
    const r = await reportOf(store, 'empty');
    expect(r.assumptions.grounded).toBe(false);
    expect(r.monthlyUSD.byOp.storage).toBe(0);
    expect(r.assumptions.notes.some((n) => n.startsWith('storageBytes is null'))).toBe(true);
    // A caller who knows the segment is empty says so, and the $0 is then a measurement.
    const empty = groundedReport({ storageBytes: 0 });
    expect(empty.assumptions.grounded).toBe(true);
    expect(empty.monthlyUSD.byOp.storage).toBe(0);
    expect(empty.assumptions.notes.some((n) => n.startsWith('storageBytes is null'))).toBe(false);
  });

  it('a custom storage source that cannot report a size → grounded:false + a note, not a false $0', async () => {
    class NoSizeStorage implements StorageChunkSource {
      // Minimal impl — omitting the unused params still satisfies the interface.
      async getChunk(): Promise<Uint8Array | null> {
        return null;
      }
      async listChunkKeys(): Promise<number[]> {
        return [];
      }
    }
    const store = new CloudRoaring({ storage: new NoSizeStorage() });
    const r = await reportOf(store, 'x');
    expect(r.assumptions.grounded).toBe(false); // storage was NOT measured — don't claim a confident $0
    expect(r.monthlyUSD.byOp.storage).toBe(0);
    expect(r.assumptions.notes.some((n) => n.includes('no size was measured'))).toBe(true);
    // Nor a confident Redis: sized to no bytes, it is the cheapest cluster there is, and the report says so.
    expect(r.assumptions.notes.at(-1)).toContain(
      'because nothing is stored or nothing was measured',
    );
    expect(r.assumptions.notes.at(-1)).not.toContain('cardinality');
  });

  it('refuses its input loudly: an unknown key, a stat result passed whole, a size that is not a number', () => {
    // A misspelt key would otherwise drop the workload and report storage alone, confidently.
    expect(() =>
      groundedReport({ storageBytes: 1e6, worklaod: { readsPerSec: 9 } } as unknown as Parameters<
        typeof groundedReport
      >[0]),
    ).toThrow(/groundedReport: unknown option "worklaod"/);
    // `stat()`'s result has `sizeBytes`, not `storageBytes`, and the message names the field that exists.
    const stat = { generation: 0, cardinality: 3, sizeBytes: 120 };
    expect(() => groundedReport(stat as unknown as Parameters<typeof groundedReport>[0])).toThrow(
      /groundedReport: unknown option "generation".*pass a stat\(\)'s `sizeBytes` as storageBytes/,
    );
    expect(() => groundedReport({} as unknown as Parameters<typeof groundedReport>[0])).toThrow(
      /groundedReport: storageBytes must be a byte count .* or null .*; got undefined/,
    );
    expect(() =>
      groundedReport({ storageBytes: '123' } as unknown as Parameters<typeof groundedReport>[0]),
    ).toThrow(/got "123" \(a string\)/);
    expect(() => groundedReport({ storageBytes: -1 })).toThrow(ValidationError);
    expect(() => groundedReport({ storageBytes: Number.NaN })).toThrow(/got NaN/);
  });

  it('grounded size flows through CrbmStorageChunkSource from the .crbm index', async () => {
    const driver = new MemoryStorageDriver();
    const { size } = await writeCrbmGeneration(driver, { segment: 'g', generation: 0 }, [
      { chunkKey: 0, bitmap: TsBitmap.fromValues([1, 2, 3, 400_000]) },
    ]);
    const store = new CloudRoaring({ storage: new CrbmStorageChunkSource(driver) });
    expect((await store.segment('g').stat()).sizeBytes).toBe(size);
    const r = await reportOf(store, 'g');
    expect(r.assumptions.grounded).toBe(true);
    expect(r.monthlyUSD.byOp.storage).toBeCloseTo((size / GIB) * 0.023, 9);
  });
});

describe('cost model — additional coverage', () => {
  it('byOp partitions the total — every dollar is attributed to exactly one op', () => {
    const r = estimateCost({
      segments: [{ sizeBytes: 5e8 }],
      workload: {
        readsPerSec: 100,
        intersectsPerSec: 2,
        chunksPerIntersect: 3,
        loadsPerMonth: 50,
        hotSegments: 4,
        retirementsPerMonth: 10,
        purgesPerMonth: 10,
      },
    });
    const { byOp, total } = r.monthlyUSD;
    expect(
      byOp.reads +
        byOp.intersects +
        byOp.storage +
        byOp.loads +
        byOp.pointerRefresh +
        byOp.retention,
    ).toBeCloseTo(total, 9);
    // Every term is genuinely exercised, so the identity above is not passing on a bed of zeroes.
    for (const term of [
      byOp.reads,
      byOp.intersects,
      byOp.storage,
      byOp.loads,
      byOp.pointerRefresh,
      byOp.retention,
    ]) {
      expect(term).toBeGreaterThan(0);
    }
  });

  it('read crossover scales with cache-hit rate; 100% hits → Infinity', () => {
    const base = estimateCost({ segments: [{ sizeBytes: 0 }] }); // cacheHitRate 0
    const cached = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { cacheHitRate: 0.8 },
    });
    expect(cached.redisCrossover.readsPerSec).toBeCloseTo(base.redisCrossover.readsPerSec / 0.2, 0);
    const allHits = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { cacheHitRate: 1 },
    });
    expect(allHits.redisCrossover.readsPerSec).toBe(Infinity);
  });

  it('the crossover is net of fixed storage — against one cluster, a big at-rest footprint lowers it', () => {
    const empty = estimateCost({ segments: [{ sizeBytes: 0 }], pricing: FLAT });
    const heavy = estimateCost({ segments: [{ sizeBytes: 1000 * GIB }], pricing: FLAT }); // $23/mo of storage
    expect(heavy.redisCrossover.readsPerSec).toBeLessThan(empty.redisCrossover.readsPerSec);
    expect(heavy.redisCrossover.readsPerSec).toBeCloseTo(
      (ONE_REDIS_HA_CLUSTER.monthlyUSD - 1000 * 0.023) /
        (SECONDS_PER_MONTH * (P.storage.getPerMillion / 1e6)),
      6,
    );
  });

  it("the intersection path bills each operand's pointer and index, then the chunks (all GETs)", () => {
    const r = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { intersectsPerSec: 10, chunksPerIntersect: 4 },
    });
    // 10/s × (4 chunks + 2 operands × a pointer and a tail read) × $0.40/M GET × 2.628e6 s/mo
    expect(r.monthlyUSD.byOp.intersects).toBeCloseTo(10 * (4 + 2 * 2) * (0.4 / 1e6) * 2_628_000, 6);
    expect(r.rationale).toMatch(/intersection/i);
    const threeWay = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { intersectsPerSec: 10, chunksPerIntersect: 4, operandsPerIntersect: 3 },
    });
    expect(threeWay.monthlyUSD.byOp.intersects).toBeCloseTo(
      10 * (4 + 2 * 3) * (0.4 / 1e6) * 2_628_000,
      6,
    );
    expect(r.assumptions.notes.some((n) => /priced cold/.test(n))).toBe(true);
  });

  it('count multiplies segment bytes (and count:0 contributes nothing)', () => {
    const one = estimateCost({ segments: [{ sizeBytes: 1e8 }] });
    const three = estimateCost({ segments: [{ sizeBytes: 1e8, count: 3 }] });
    expect(three.monthlyUSD.byOp.storage).toBeCloseTo(one.monthlyUSD.byOp.storage * 3, 9);
    const none = estimateCost({ segments: [{ sizeBytes: 1e8, count: 0 }] });
    expect(none.monthlyUSD.byOp.storage).toBe(0);
    // Half a segment is not a segment count.
    expect(() => estimateCost({ segments: [{ cardinality: 1e6, count: 0.5 }] })).toThrow(
      /segments\[0\]\.count must be a whole number/,
    );
  });

  it('rejects non-finite / negative inputs (fail-fast, no NaN report)', () => {
    expect(() =>
      estimateCost({ segments: [{ sizeBytes: 0 }], workload: { readsPerSec: NaN } }),
    ).toThrow(ValidationError);
    expect(() => estimateCost({ segments: [{ sizeBytes: -1 }] })).toThrow(ValidationError);
    expect(() => estimateCost({ segments: [{ cardinality: -1 }] })).toThrow(ValidationError);
    expect(() => estimateCost({ segments: [{ sizeBytes: 1, count: -2 }] })).toThrow(
      ValidationError,
    );
    for (const workload of [
      { intersectsPerSec: Infinity },
      { chunksPerIntersect: -1 },
      { loadsPerMonth: -1 },
      { requestsPerLoad: NaN },
      { cacheHitRate: -0.5 },
      { operandsPerIntersect: -1 },
      { operandsPerIntersect: 0 }, // an intersection reads at least one segment
      { operandsPerIntersect: 0.5 },
      { hotSegments: NaN },
      { genTtlMs: -1 },
      { genTtlMs: Infinity },
    ]) {
      expect(() => estimateCost({ segments: [{ sizeBytes: 0 }], workload })).toThrow(
        ValidationError,
      );
    }
  });

  it('rejects a malformed pricing profile too (rates are a boundary input)', () => {
    const badGet: PricingProfile = { ...P, storage: { ...P.storage, getPerMillion: NaN } };
    expect(() => estimateCost({ segments: [{ sizeBytes: 0 }], pricing: badGet })).toThrow(
      ValidationError,
    );
    // putPerMillion feeds the loads term, so it is a live rate — not decorative.
    const badPut: PricingProfile = { ...P, storage: { ...P.storage, putPerMillion: -1 } };
    expect(() => estimateCost({ segments: [{ sizeBytes: 1 }], pricing: badPut })).toThrow(
      ValidationError,
    );
    const badStorage: PricingProfile = {
      ...P,
      storage: { ...P.storage, storagePerGiBMonth: -0.01 },
    };
    expect(() => estimateCost({ segments: [{ sizeBytes: 1 }], pricing: badStorage })).toThrow(
      ValidationError,
    );
    // A NaN baseline would make the verdict meaningless rather than merely wrong.
    const badRedis: PricingProfile = { ...P, redis: { monthlyUSD: NaN } };
    expect(() => estimateCost({ segments: [{ sizeBytes: 1 }], pricing: badRedis })).toThrow(
      ValidationError,
    );
  });

  it('discloses what it does and does not model, and which rate card produced the numbers', () => {
    const r = estimateCost({ segments: [{ sizeBytes: 1024 }] });
    expect(r.assumptions.pricingName).toBe('aws-us-east-1-ondemand');
    expect(r.assumptions.notes.some((n) => /egress/i.test(n))).toBe(true);
    expect(r.assumptions.notes.some((n) => /workload rates/i.test(n))).toBe(true);
    const custom = estimateCost({
      segments: [{ sizeBytes: 1024 }],
      pricing: { ...P, name: 'my-gcs-committed' },
    });
    expect(custom.assumptions.pricingName).toBe('my-gcs-committed');
  });
});

// ---------------------------------------------------------------------------------------------------
// `loads` — the write side of a loaded store. Data enters only as a published generation, so the only
// write-shaped charge is the object PUT that a load issues. It defaults to 0 (unknowable from segment
// sizes alone) and the report DISCLOSES the omission, because a silent $0 write line on a store whose
// only write path is a load would read as "writes are free" rather than "writes were not modeled".
// ---------------------------------------------------------------------------------------------------
describe('loads cost term', () => {
  const putUSD = P.storage.putPerMillion / 1e6;
  const getUSD = P.storage.getPerMillion / 1e6;
  /**
   * What `store.load()` adds to the object's write: the pointer's PUT and a sixteenth of a listing, and five GETs and
   * a sixteenth of one (the pointer three times, the two checks, the two more pointer reads of a listing, and no check
   * that the current object is there on a generation whose collection lists).
   */
  const storeLoadUSD = (1 + 1 / 16) * putUSD + (3 + 2 / 16 + 2 - 1 / 16) * getUSD;

  it('is 0 and disclosed as not-modeled when loadsPerMonth is unset', () => {
    const r = estimateCost({ segments: [{ sizeBytes: 1e9 }] });
    expect(r.monthlyUSD.byOp.loads).toBe(0);
    expect(r.assumptions.notes.some((n) => /Loads are NOT modeled/.test(n))).toBe(true);
    expect(r.assumptions.notes.some((n) => /loadsPerMonth/.test(n))).toBe(true);
  });

  it("bills each load's object requests and what store.load() adds around them, once set", () => {
    const r = estimateCost({
      segments: [{ sizeBytes: 1e9 }],
      workload: { loadsPerMonth: 1000 },
    });
    // requestsPerLoad defaults to 1: the object's single PUT.
    expect(r.monthlyUSD.byOp.loads).toBeCloseTo(1000 * (1 * putUSD + storeLoadUSD), 12);
    expect(r.monthlyUSD.total).toBeCloseTo(
      r.monthlyUSD.byOp.storage + 1000 * (putUSD + storeLoadUSD),
      12,
    );
    expect(r.assumptions.notes.some((n) => /Loads modeled/.test(n))).toBe(true);
    // $12.34 per million single-part loads at the default prices, as the docs say.
    expect(r.monthlyUSD.byOp.loads * 1000).toBeCloseTo(12.3375, 9);
  });

  it('a multipart load bills its extra PUT-class requests (initiate + parts + complete)', () => {
    const r = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { loadsPerMonth: 1000, requestsPerLoad: 102 }, // a 100-part upload
    });
    expect(r.monthlyUSD.byOp.loads).toBeCloseTo(1000 * (102 * putUSD + storeLoadUSD), 12);
    expect(r.monthlyUSD.byOp.loads).toBeCloseTo(0.5173375, 9); // still small money
  });

  it('loads never move the read crossover — the crossover is a read-rate question', () => {
    const quiet = estimateCost({ segments: [{ sizeBytes: 0 }] });
    const loading = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { loadsPerMonth: 1_000_000 },
    });
    expect(loading.redisCrossover).toEqual(quiet.redisCrossover);
  });

  it('can dominate the verdict when a store is re-loaded pathologically often', () => {
    const r = estimateCost({
      segments: [{ sizeBytes: 1e6 }],
      workload: { loadsPerMonth: 100_000_000 }, // ~38 loads/sec — a load is not an update
    });
    expect(r.monthlyUSD.byOp.loads).toBeGreaterThan(r.monthlyUSD.byOp.storage);
    expect(r.verdict).toBe('lose-zone');
    expect(r.rationale).toMatch(/loads/i);
  });
});

// ---------------------------------------------------------------------------------------------------
// The pointer refresh. A long-lived reader trusts a segment's pointer for `cache.genTtlMs` (2 s by default) and
// then reads it again the next time it reads the segment — at most one GET per segment per TTL, and only when a
// read comes. For one segment read around the clock that is $0.53 a month; for a thousand kept hot, more than the
// Redis-HA line itself. It defaults to not modeled, and is disclosed, like loads: the model cannot know how many
// segments stay hot, or in how many reader processes.
// ---------------------------------------------------------------------------------------------------
describe('pointer refresh cost term', () => {
  const getUSD = P.storage.getPerMillion / 1e6;

  it('is 0 unless hotSegments is set, and says so when there are reads to refresh for', () => {
    const r = estimateCost({ segments: [{ sizeBytes: 0 }], workload: { readsPerSec: 1 } });
    expect(r.monthlyUSD.byOp.pointerRefresh).toBe(0);
    expect(r.assumptions.notes.some((n) => /pointer refresh is NOT modeled/.test(n))).toBe(true);
    // Nothing read, nothing to refresh: no note. Intersections price their own pointer reads.
    for (const workload of [{}, { intersectsPerSec: 1 }]) {
      const quiet = estimateCost({ segments: [{ sizeBytes: 0 }], workload });
      expect(quiet.assumptions.notes.some((n) => /pointer refresh/i.test(n))).toBe(false);
    }
  });

  it('bills one GET per hot segment per genTtlMs, 2 s by default, when reads come that often', () => {
    const r = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { hotSegments: 1, readsPerSec: 10 },
    });
    // 2,628,000 s / 2 s = 1,314,000 GETs a month.
    expect(r.monthlyUSD.byOp.pointerRefresh).toBeCloseTo(1_314_000 * getUSD, 12);
    expect(r.monthlyUSD.byOp.pointerRefresh).toBeCloseTo(0.5256, 9);
    // Every read a cache hit, so the reads cost nothing and the refresh is what is left.
    const thousand = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { hotSegments: 1000, readsPerSec: 1000, cacheHitRate: 1 },
    });
    expect(thousand.monthlyUSD.byOp.pointerRefresh).toBeCloseTo(525.6, 6);
    expect(thousand.verdict).toBe('lose-zone');
    expect(thousand.rationale).toMatch(/pointer refresh/);
    const minute = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { hotSegments: 1000, readsPerSec: 1000, genTtlMs: 60_000 },
    });
    expect(minute.monthlyUSD.byOp.pointerRefresh).toBeCloseTo(525.6 / 30, 6);
    expect(minute.assumptions.notes).toContain(
      'Pointer refresh modeled: 1000 hot segment(s) in each of 1 reader process(es), each re-reading its pointer ' +
        'at most every 60000 ms, and at most once a point read.',
    );
  });

  it('multiplies by the reader processes, each of which refreshes on its own', () => {
    const one = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { hotSegments: 100, readsPerSec: 10_000, cacheHitRate: 1 },
    });
    const fleet = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { hotSegments: 100, readsPerSec: 10_000, cacheHitRate: 1, readerProcesses: 10 },
    });
    expect(fleet.monthlyUSD.byOp.pointerRefresh).toBeCloseTo(
      10 * one.monthlyUSD.byOp.pointerRefresh,
      9,
    );
    expect(fleet.monthlyUSD.byOp.pointerRefresh).toBeCloseTo(525.6, 6);
    // …and a fleet's reads are still the bound: ten processes cannot refresh more often than they read.
    const sparse = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { hotSegments: 100, readsPerSec: 10, readerProcesses: 10 },
    });
    expect(sparse.monthlyUSD.byOp.pointerRefresh).toBeCloseTo(10 * SECONDS_PER_MONTH * getUSD, 9);
    for (const readerProcesses of [0, 0.5, -1, NaN]) {
      expect(() =>
        estimateCost({
          segments: [{ sizeBytes: 0 }],
          workload: { hotSegments: 1, readerProcesses },
        }),
      ).toThrow(ValidationError);
    }
  });

  it('never bills more refreshes than there are point reads to make them', () => {
    // A thousand hot segments read once a second between them: each read after a lapsed TTL re-reads a pointer,
    // so the reads are the bound, not the segments.
    const sparse = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { hotSegments: 1000, readsPerSec: 1 },
    });
    expect(sparse.monthlyUSD.byOp.pointerRefresh).toBeCloseTo(SECONDS_PER_MONTH * getUSD, 9);
    // No reads, no refresh — however many segments are called hot, and however short the TTL.
    const idle = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { hotSegments: 1000, genTtlMs: 0.001 },
    });
    expect(idle.monthlyUSD.byOp.pointerRefresh).toBe(0);
    expect(idle.verdict).toBe('win-big');
  });

  it('bills nothing when there is no timed refresh (genTtlMs 0)', () => {
    const r = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { hotSegments: 1000, readsPerSec: 1000, genTtlMs: 0 },
    });
    expect(r.monthlyUSD.byOp.pointerRefresh).toBe(0);
    expect(r.assumptions.notes).toContain(
      'Pointer refresh: none — genTtlMs 0 turns the timed refresh off. A reader still re-reads a pointer on an ' +
        'eviction, a swept generation or an invalidation, which this does not price.',
    );
  });

  it("warns when one reader's hot set is larger than a store keeps open by default", () => {
    const fits = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { hotSegments: 1024, readsPerSec: 10 },
    });
    expect(fits.assumptions.notes.some((n) => /keeps open by default/.test(n))).toBe(false);
    const spills = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { hotSegments: 1025, readsPerSec: 10 },
    });
    expect(spills.assumptions.notes.some((n) => /keeps open by default \(1024\)/.test(n))).toBe(
      true,
    );
    // Per reader: a fleet of processes that each keep 1,000 open fits, however large the fleet.
    const fleet = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { hotSegments: 1000, readerProcesses: 20, readsPerSec: 10 },
    });
    expect(fleet.assumptions.notes.some((n) => /keeps open by default/.test(n))).toBe(false);
  });

  it('says what a reopen after an eviction reads: a tail read, and the pointer only where the store keeps no resolution', () => {
    const note = (genTtlMs?: number): string | undefined =>
      estimateCost({
        segments: [{ sizeBytes: 0 }],
        workload: {
          hotSegments: 1025,
          readsPerSec: 10,
          ...(genTtlMs === undefined ? {} : { genTtlMs }),
        },
      }).assumptions.notes.find((n) => /keeps open by default/.test(n));
    // A timed refresh: the store keeps the segment's resolution apart from its reader.
    expect(note()).toContain(
      'opens it again when the read needs its index or an uncached chunk, a tail read, and reads its pointer too once ' +
        'the store has let its resolution go as well',
    );
    // None: every reopen reads the pointer.
    expect(note(0)).toContain('opens it again, a pointer and a tail read');
  });

  it('lowers the read crossover by what the refresh already spends', () => {
    const quiet = estimateCost({ segments: [{ sizeBytes: 0 }], pricing: FLAT });
    const hot = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { hotSegments: 100, readsPerSec: 100 },
      pricing: FLAT,
    });
    expect(hot.redisCrossover.readsPerSec).toBeCloseTo(
      (ONE_REDIS_HA_CLUSTER.monthlyUSD - 100 * 1_314_000 * getUSD) / (SECONDS_PER_MONTH * getUSD),
      6,
    );
    expect(hot.redisCrossover.readsPerSec).toBeLessThan(quiet.redisCrossover.readsPerSec);
  });
});

// ---------------------------------------------------------------------------------------------------
// A pointer read and a tail read are priced apart. A pointer read is one GET everywhere: the response that carries the
// pointer's bytes carries its version too. A tail read needs the object's size, which S3 and GCS return with a
// suffix-range GET, and which Azure Blob, taking no suffix range, reads with the properties first: two requests. The
// driver tests pin the requests against each SDK; this holds the model to them, each field in each place it is charged.
// ---------------------------------------------------------------------------------------------------
describe('requests per pointer read and per sized read', () => {
  const getUSD = P.storage.getPerMillion / 1e6;
  const putUSD = P.storage.putPerMillion / 1e6;
  const priced = (storage: Partial<PricingProfile['storage']>): PricingProfile => ({
    ...P,
    storage: { ...P.storage, ...storage },
  });
  /** Distinct, so a figure that charged the wrong field, or one field for both, cannot land on the right total. */
  const APART = priced({ requestsPerPointerRead: 3, requestsPerSizedRead: 5 });
  const AZURE_SHAPED = priced({ requestsPerSizedRead: 2 });
  const intersect = { intersectsPerSec: 1, chunksPerIntersect: 200 };
  const loadAndRefresh = { loadsPerMonth: 1000, hotSegments: 1, readsPerSec: 10 };

  it("charges each operand's pointer read and tail read at their own fields, and leaves chunk reads alone", () => {
    const r = estimateCost({ segments: [{ sizeBytes: 0 }], workload: intersect, pricing: APART });
    expect(r.monthlyUSD.byOp.intersects).toBeCloseTo(
      SECONDS_PER_MONTH * (200 + 2 * (3 + 5)) * getUSD,
      6,
    );
    expect(r.assumptions.notes).toContain(
      'Intersections priced cold: 216 GETs each, 8 for each of 2 operand(s) plus 200 chunk range request(s); ' +
        'cacheHitRate does not apply.',
    );
    const three = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { ...intersect, operandsPerIntersect: 3 },
      pricing: APART,
    });
    expect(three.monthlyUSD.byOp.intersects).toBeCloseTo(
      SECONDS_PER_MONTH * (200 + 3 * (3 + 5)) * getUSD,
      6,
    );
  });

  it("charges a load's pointer reads at their own field, and its two checks at one request each", () => {
    const r = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: loadAndRefresh,
      pricing: APART,
    });
    // The checks, of the next generation number and of the current generation's object, are one metadata request each on
    // every backend, under either field, and the load reads no index: its guard takes the size from the row's summary.
    expect(r.monthlyUSD.byOp.loads).toBeCloseTo(
      1000 * ((2 + 1 / 16) * putUSD + ((3 + 2 / 16) * 3 + 2 - 1 / 16) * getUSD),
      12,
    );
    expect(r.assumptions.notes).toContain(
      'Loads modeled: 1000/mo, each 1 PUT-class request(s) for the object plus 1.06 PUT-class and 11.31 GETs ' +
        'that store.load() adds (the pointer, a check that the next generation number is free, a check that the ' +
        'current generation is there, and a listing every 16th load).',
    );
  });

  it('charges the refresh at the pointer field alone', () => {
    const r = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: loadAndRefresh,
      pricing: APART,
    });
    expect(r.monthlyUSD.byOp.pointerRefresh).toBeCloseTo(3 * 1_314_000 * getUSD, 9);
    const tailsOnly = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: loadAndRefresh,
      pricing: priced({ requestsPerSizedRead: 5 }),
    });
    expect(tailsOnly.monthlyUSD.byOp.pointerRefresh).toBeCloseTo(1_314_000 * getUSD, 9);
  });

  it('takes what the refresh costs at the pointer field out of the read crossover', () => {
    const at = (pricing: PricingProfile): number =>
      estimateCost({
        segments: [{ sizeBytes: 0 }],
        workload: { hotSegments: 100, readsPerSec: 100 },
        pricing: { ...pricing, redis: ONE_REDIS_HA_CLUSTER },
      }).redisCrossover.readsPerSec;
    expect(at(APART)).toBeCloseTo(
      (ONE_REDIS_HA_CLUSTER.monthlyUSD - 3 * 100 * 1_314_000 * getUSD) /
        (SECONDS_PER_MONTH * getUSD),
      6,
    );
  });

  it("prices Azure Blob's shape: a tail read is two requests, a pointer read one", () => {
    const r = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { ...intersect, ...loadAndRefresh },
      pricing: AZURE_SHAPED,
    });
    expect(r.monthlyUSD.byOp.intersects).toBeCloseTo(
      SECONDS_PER_MONTH * (200 + 2 * (1 + 2)) * getUSD,
      6,
    );
    // Three pointer reads and two sixteenths and the checks, which are one properties request there too: a load
    // reads no tail, so the two-request tail read prices the intersect and not the load.
    expect(r.monthlyUSD.byOp.loads).toBeCloseTo(
      1000 * ((2 + 1 / 16) * putUSD + (3 + 2 / 16 + 2 - 1 / 16) * getUSD),
      12,
    );
    expect(r.monthlyUSD.byOp.pointerRefresh).toBeCloseTo(1_314_000 * getUSD, 9);
  });

  it('defaults each field to 1 on its own', () => {
    const at = (storage: Partial<PricingProfile['storage']>) =>
      estimateCost({
        segments: [{ sizeBytes: 0 }],
        workload: { ...intersect, ...loadAndRefresh },
        pricing: priced(storage),
      }).monthlyUSD.byOp;
    const gets = (byOp: CostReport['monthlyUSD']['byOp']) => ({
      intersect: Math.round(byOp.intersects / (SECONDS_PER_MONTH * getUSD)),
      load: (byOp.loads / 1000 - (2 + 1 / 16) * putUSD) / getUSD,
      refresh: Math.round(byOp.pointerRefresh / (1_314_000 * getUSD)),
    });
    const POINTERS = 3 + 2 / 16; // a load's pointer reads: three, and two more on every sixteenth load
    const CHECKS = 2 - 1 / 16; // its two checks, less the check of the current object on every sixteenth load
    const defaulted = gets(at({}));
    expect(defaulted).toMatchObject({ intersect: 204, refresh: 1 });
    expect(defaulted.load).toBeCloseTo(POINTERS + CHECKS, 9);
    const tails = gets(at({ requestsPerSizedRead: 5 }));
    expect(tails).toMatchObject({ intersect: 200 + 2 * (1 + 5), refresh: 1 });
    expect(tails.load).toBeCloseTo(POINTERS + CHECKS, 9); // a load reads no tail
    const pointers = gets(at({ requestsPerPointerRead: 3 }));
    expect(pointers).toMatchObject({ intersect: 200 + 2 * (3 + 1), refresh: 3 });
    expect(pointers.load).toBeCloseTo(POINTERS * 3 + CHECKS, 9);
  });

  it.each(['requestsPerPointerRead', 'requestsPerSizedRead'] as const)(
    'refuses a malformed %s, naming it',
    (field) => {
      for (const value of [NaN, -1, Infinity]) {
        expect(() =>
          estimateCost({ segments: [{ sizeBytes: 0 }], pricing: priced({ [field]: value }) }),
        ).toThrow(
          new ValidationError(
            `pricing.storage.${field} must be a finite number >= 0; got ${value}`,
          ),
        );
      }
    },
  );
});

// ---------------------------------------------------------------------------------------------------
// What the model counts is what the engine does. Each figure the estimator adds — a pointer read and a tail read an
// operand for a cold intersect, what `store.load()` adds to a load, one pointer read per hot segment per TTL — is held
// here to the requests the real engine makes over the real single-bucket registry protocol, on S3's request shape (one
// request a read). Each is held twice more with one kind of read priced at nothing, so the pointer reads the model
// charges at `requestsPerPointerRead` are the engine's pointer reads, and the ones it charges at `requestsPerSizedRead`
// are its tail reads. An estimator that priced a load as the object's PUT alone and an intersect as its chunks alone would
// undercount both; a count taken here moves with the engine, where a hand-worked figure does not.
//
// The prices are chosen so a dollar figure decodes to request counts: a GET costs $1 and a PUT-class request
// $1,000, so `1000 × PUTs + GETs` has one reading while there are fewer than a thousand GETs.
// ---------------------------------------------------------------------------------------------------
describe('the estimator counts the requests the engine makes', () => {
  const reads = chunkReads();
  beforeEach(reads.start);
  afterEach(reads.stop);

  const COUNTING: PricingProfile = {
    name: 'one-dollar-get',
    storage: { getPerMillion: 1e6, putPerMillion: 1e9, storagePerGiBMonth: 0 },
    redis: { monthlyUSD: 1e15 },
  };
  /** One of each operation a month: per-second rates of one a month. */
  const ONCE = 1 / SECONDS_PER_MONTH;
  const decode = (usd: number): { put: number; get: number } => {
    const rounded = Math.round(usd);
    expect(Math.abs(usd - rounded)).toBeLessThan(1e-6);
    return { put: Math.floor(rounded / 1000), get: rounded % 1000 };
  };
  const price = (workload: Workload, pricing: PricingProfile = COUNTING) =>
    estimateCost({ segments: [{ sizeBytes: 0 }], workload, pricing }).monthlyUSD.byOp;
  /** The counting prices with tail reads free, so the model's GETs are its chunk and pointer reads alone. */
  const POINTERS_ONLY: PricingProfile = {
    ...COUNTING,
    storage: { ...COUNTING.storage, requestsPerPointerRead: 1, requestsPerSizedRead: 0 },
  };
  /** The counting prices with pointer reads free, so the model's GETs are its chunk and tail reads alone. */
  const TAILS_ONLY: PricingProfile = {
    ...COUNTING,
    storage: { ...COUNTING.storage, requestsPerPointerRead: 0, requestsPerSizedRead: 1 },
  };
  /** The storage driver's calls that are requests; `capabilities()` is a local query, and sends nothing. */
  const requestsIn = (calls: Record<string, number>): string[] =>
    Object.keys(calls)
      .filter((k) => k !== 'capabilities')
      .sort();

  /** The memory driver, counting apart the zero-byte tail reads a load checks a generation number with. */
  class CheckCountingDriver extends MemoryStorageDriver {
    checks = 0;
    override getTail(key: GenKey, maxBytes: number): ReturnType<MemoryStorageDriver['getTail']> {
      if (maxBytes === 0) this.checks += 1;
      return super.getTail(key, maxBytes);
    }
  }

  /** A single-bucket store over counting drivers: every storage call by name, and every pointer read and write. */
  function countingStore() {
    const calls: Record<string, number> = {};
    const pointer = new CountingObjectStore(0);
    const driver = new CheckCountingDriver();
    const storage = counting(driver, calls);
    const registry = new ObjectStoreRegistry(pointer, undefined, () => 0);
    const open = (extra: object = {}) =>
      new CloudRoaring({ storage: brandAsBackend({ storage, registry }), ...extra });
    const reset = () => {
      for (const k of Object.keys(calls)) delete calls[k];
      pointer.reads = 0;
      pointer.writes = 0;
      driver.checks = 0;
    };
    return { calls, pointer, driver, open, reset };
  }

  /** A clock that moves only when told to. */
  function virtualClock() {
    const clock = {
      t: 0,
      now: (): number => clock.t,
      sleep: (ms: number): Promise<void> => {
        clock.t += Math.max(0, ms);
        return Promise.resolve();
      },
      yieldNow: (): Promise<void> => Promise.resolve(),
    };
    return clock;
  }

  it.each([
    ['two', ['a', 'b']],
    ['three', ['a', 'b', 'c']],
  ] as const)(
    'prices a cold %s-operand intersect at the GETs the engine makes: 2 an operand, then its shared chunks',
    async (_, names) => {
      const { calls, pointer, open, reset } = countingStore();
      // Three chunks every operand shares, and a chunk of each operand's own that chunk-skipping never reads.
      const shared = [1, 65_537, 131_073];
      const loader = open();
      for (const [i, name] of names.entries()) {
        await loader.load({ segment: name }, [...shared, (5 + i) * 65_536]);
      }

      reset();
      reads.reset();
      const cold = open(); // a fresh store: nothing cached, every pointer and index read from storage
      const [first, ...rest] = names.map((n) => cold.segment(n));
      const ids: number[] = [];
      for await (const id of first!.intersect(rest)) ids.push(id);
      expect(ids).toEqual(shared);

      // Every storage request the intersect made is a read the model knows about: nothing uncounted.
      expect(requestsIn(calls)).toEqual(['getRange', 'getTail']);
      expect(pointer.writes).toBe(0);
      // Chunk-skipping: the shared chunks, from each operand, and only those (the engine asked for 3 chunks of each
      // operand). They sit side by side in each object, so each operand reads them in one range request: the model's
      // `chunksPerIntersect` is the chunk range requests, not the chunks.
      expect(reads.total()).toBe(names.length * shared.length);
      const chunkReads = calls.getRange ?? 0;
      expect(chunkReads).toBe(names.length);
      const engineGets = pointer.reads + (calls.getTail ?? 0) + chunkReads;

      const workload = {
        intersectsPerSec: ONCE,
        chunksPerIntersect: chunkReads,
        operandsPerIntersect: names.length,
      };
      const model = decode(price(workload).intersects);
      expect(model).toEqual({ put: 0, get: engineGets });
      expect(engineGets).toBe(2 * names.length + chunkReads);
      // A pointer read and a tail read an operand, each charged at its own field.
      expect(pointer.reads).toBe(names.length);
      expect(calls.getTail).toBe(names.length);
      expect(decode(price(workload, POINTERS_ONLY).intersects).get).toBe(
        chunkReads + pointer.reads,
      );
      expect(decode(price(workload, TAILS_ONLY).intersects).get).toBe(
        chunkReads + (calls.getTail ?? 0),
      );
    },
  );

  it.each([
    ['one id at a time', false],
    ['a chunk at a time', true],
  ])(
    'prices a cold intersect with an exclude at the GETs the engine makes, read %s, the exclude in batches of survivors',
    async (_, intoDestination) => {
      const { calls, pointer, open, reset } = countingStore();
      // Segments over a tail read (256 KiB), so every chunk is a range request: 1,000 chunks of 250 ids. Both includes
      // and the exclude hold 200 chunks that survive the AND, the exclude's ids thinned so that something remains.
      const ids = (keys: number[], thin: boolean): number[] =>
        keys.flatMap((k) =>
          Array.from({ length: 250 }, (_, i) => i)
            .filter((i) => !thin || i % 2 === 0)
            .map((i) => k * 65_536 + i * 7 + 1),
        );
      const all = Array.from({ length: 1_000 }, (_, k) => k);
      const survivors = all.slice(0, 200);
      const loader = open();
      await loader.load({ segment: 'a' }, ids(all, false));
      await loader.load({ segment: 'b' }, ids(survivors, false));
      await loader.load({ segment: 'x' }, ids(all, true));

      reset();
      reads.reset();
      const cold = open();
      const [a, b, x] = ['a', 'b', 'x'].map((n) => cold.segment(n)) as [Segment, Segment, Segment];
      if (intoDestination) {
        await a.intersectInto(cold.segment('dest'), [b], { exclude: [x] });
      } else {
        for await (const id of a.intersect([b], { exclude: [x] })) void id;
      }

      const writes = intoDestination ? 1 : 0;
      expect(requestsIn(calls).filter((k) => k !== 'putImmutable')).toEqual([
        'getRange',
        'getTail',
      ]);
      expect(calls.putImmutable ?? 0).toBe(writes);
      const chunkRequests = calls.getRange ?? 0;
      // The includes are at most one range each, and the exclude is a request for each half window of the survivors
      // (16 keys of the default 32) whose chunks sit together: well under one for each survivor, as it was.
      const k = 16;
      expect(chunkRequests).toBeGreaterThan(2);
      // A few more, for the batches of the first keys, which are read as soon as they are near the caller.
      expect(chunkRequests).toBeLessThanOrEqual(2 + Math.ceil(survivors.length / k) + 5);
      if (intoDestination) return; // a write also reads its destination's row and tail: priced as a load is
      const engineGets = pointer.reads + (calls.getTail ?? 0) + chunkRequests;
      // Three operands (the exclude included), each a pointer read and a tail read, then the chunk range requests.
      expect(engineGets).toBe(2 * 3 + chunkRequests);
      const model = decode(
        price({
          intersectsPerSec: ONCE,
          chunksPerIntersect: chunkRequests,
          operandsPerIntersect: 3,
        }).intersects,
      );
      expect(model).toEqual({ put: 0, get: engineGets });
    },
  );

  it('prices a load at the requests store.load() makes once a segment has two generations behind it', async () => {
    const { calls, pointer, driver, open, reset } = countingStore();
    const store = open();
    /** A load's PUT-class requests and GETs, and its GETs by kind: the pointer's, the storage reads, the checks. */
    const billed = async (generation: number) => {
      reset();
      const result = await store.load(
        { segment: 's' },
        Array.from({ length: generation + 1 }, (_, i) => i),
      );
      expect(result).toMatchObject({ generation, published: true });
      // On S3 the object, the listing and the pointer bill as PUT-class; every read is a GET (the check of the
      // next generation number is a HeadObject); a delete is free.
      const known = ['delete', 'getRange', 'getTail', 'list', 'putImmutable'];
      expect(requestsIn(calls).filter((k) => !known.includes(k))).toEqual([]);
      const checks = driver.checks;
      const storageReads = (calls.getTail ?? 0) + (calls.getRange ?? 0) - checks;
      return {
        bill: {
          put: (calls.putImmutable ?? 0) + (calls.list ?? 0) + pointer.writes,
          get: pointer.reads + storageReads + checks,
        },
        pointerReads: pointer.reads,
        storageReads,
        checks,
        lists: calls.list ?? 0,
        deletes: calls.delete ?? 0,
      };
    };
    const all: Awaited<ReturnType<typeof billed>>[] = [];
    for (let g = 0; g <= 18; g++) all.push(await billed(g));
    const [first, second, third] = all;

    // The steady state is every load from the third on, and every sixteenth generation of it lists instead of
    // collecting by name. So the model's count is for sixteen consecutive loads: generations 3 to 18 hold one listing.
    const steady = all.slice(3);
    expect(steady).toHaveLength(16);
    const sum = (pick: (l: (typeof all)[number]) => number): number =>
      steady.reduce((n, l) => n + pick(l), 0);
    // A single-part object write is one PUT-class request: requestsPerLoad 1.
    const workload = { loadsPerMonth: 16, requestsPerLoad: 1 };
    expect(decode(price(workload).loads)).toEqual({
      put: sum((l) => l.bill.put),
      get: sum((l) => l.bill.get),
    });
    // Three pointer reads and two checks a load, and no read of an index: the row's summary sizes the current
    // generation. The third pointer read follows the delete. Where it lists, two more pointer reads and one check fewer,
    // since the listing needs no word that the current object is there.
    expect(steady.filter((l) => l.lists === 1)).toHaveLength(1);
    expect(all[16]).toMatchObject({ lists: 1, pointerReads: 5, storageReads: 0, checks: 1 });
    expect(all[16]?.bill).toEqual({ put: 3, get: 6 });
    for (const l of steady.filter((s) => s.lists === 0)) {
      expect(l).toMatchObject({ pointerReads: 3, storageReads: 0, checks: 2, deletes: 1 });
      expect(l.bill).toEqual({ put: 2, get: 5 });
    }
    // Each kind of read is charged at its own field: the pointer reads and the checks, then the tail reads, of which a
    // load makes none, and the checks, which the model prices at one request under either.
    expect(decode(price(workload, POINTERS_ONLY).loads).get).toBe(
      sum((l) => l.pointerReads) + sum((l) => l.checks),
    );
    expect(decode(price(workload, TAILS_ONLY).loads).get).toBe(
      sum((l) => l.storageReads) + sum((l) => l.checks),
    );
    // The first two loads collect nothing, so they list and delete nothing, never re-read the pointer for it, and have
    // no deletion to be sure of, so they make one check: the first reads its row again after its ids, having found none,
    // and the second has no generation outside its window yet and sizes the first from its row's summary.
    expect(first).toMatchObject({ lists: 0, deletes: 0, checks: 1 });
    expect(second).toMatchObject({ lists: 0, deletes: 0, checks: 1, storageReads: 0 });
    expect(third).toMatchObject({ lists: 0, deletes: 1 });
    expect(first?.bill).toEqual({ put: 2, get: 3 });
    expect(second?.bill).toEqual({ put: 2, get: 2 });
  });

  /**
   * The requests a load makes at a `keep` of 1 are the requests it makes at any `keep` a row records (up to 64): the
   * row names the generations the window pushed out, so no listing is needed to find them. A `keep` above 64 records
   * no list, and every load lists, as it did before a row recorded one.
   */
  it.each([1, 2, 12, 64])(
    'prices a load at keep %i as it prices one at keep 1: by name, listing on every 16th generation',
    async (keep) => {
      const { calls, pointer, driver, open, reset } = countingStore();
      const store = open();
      const billed = async (generation: number) => {
        reset();
        const result = await store.load(
          { segment: 's' },
          Array.from({ length: generation + 1 }, (_, i) => i),
          { keep },
        );
        expect(result).toMatchObject({ generation, published: true });
        return {
          bill: {
            put: (calls.putImmutable ?? 0) + (calls.list ?? 0) + pointer.writes,
            get: pointer.reads + (calls.getTail ?? 0) + (calls.getRange ?? 0),
          },
          pointerReads: pointer.reads,
          checks: driver.checks,
          lists: calls.list ?? 0,
          deletes: calls.delete ?? 0,
        };
      };
      const all: Awaited<ReturnType<typeof billed>>[] = [];
      for (let g = 0; g < keep + 2 + 32; g++) all.push(await billed(g));
      // Every load whose window already holds `keep` generations deletes one name. Take 32 consecutive of them: two
      // cadences, so two listing loads.
      const steady = all.slice(keep + 1);
      expect(steady).toHaveLength(33);
      for (const [i, l] of steady.entries()) {
        const generation = keep + 1 + i;
        if (generation % LIST_COLLECTION_CADENCE === 0) {
          expect(l, `generation ${generation}`).toMatchObject({
            lists: 1,
            pointerReads: 5,
            checks: 1,
            deletes: 1,
          });
          expect(l.bill).toEqual({ put: 3, get: 6 });
        } else {
          expect(l, `generation ${generation}`).toMatchObject({
            lists: 0,
            pointerReads: 3,
            checks: 2,
            deletes: 1,
          });
          expect(l.bill).toEqual({ put: 2, get: 5 });
        }
      }
      // The model's count over sixteen consecutive loads is the engine's, at this keep.
      const sixteen = steady.slice(0, 16);
      const workload = { loadsPerMonth: 16, requestsPerLoad: 1 };
      expect(decode(price(workload).loads)).toEqual({
        put: sixteen.reduce((n, l) => n + l.bill.put, 0),
        get: sixteen.reduce((n, l) => n + l.bill.get, 0),
      });
    },
  );

  it('a keep above 64 records no list, and lists on every load once its window is passed', async () => {
    const { calls, pointer, open, reset } = countingStore();
    const store = open();
    const keep = 65;
    const lists: number[] = [];
    for (let g = 0; g < keep + 4; g++) {
      reset();
      await store.load(
        { segment: 's' },
        Array.from({ length: g + 1 }, (_, i) => i),
        { keep },
      );
      if ((calls.list ?? 0) > 0) lists.push(g);
      if (g > keep) {
        // The pointer, the listing, the object: 3 PUT-class; and its reads. Nothing is recorded to seed.
        expect(calls.list).toBe(1);
        expect(pointer.writes).toBe(1);
      }
    }
    // Nothing is outside the window until generation 66; the first listing on a 16th generation comes at 64 (nothing
    // to collect, so no request), so every load past the window lists.
    expect(lists).toEqual([keep + 1, keep + 2, keep + 3]);
  });

  it('prices the refresh at one pointer read per hot segment per genTtlMs, and nothing else', async () => {
    const DURATION_MS = 60_000;
    /** Pointer reads and storage requests while one segment is read every `everyMs` for DURATION_MS. */
    const readFor = async (genTtlMs: number | undefined, everyMs: number) => {
      const { calls, pointer, open, reset } = countingStore();
      await open().load({ segment: 'hot' }, [1, 2, 3]);
      const clock = virtualClock();
      const reader = open({
        seams: { clock },
        ...(genTtlMs === undefined ? {} : { cache: { genTtlMs } }),
      });
      expect(await reader.segment('hot').has(2)).toBe(true); // opens it: a pointer read, a tail read
      reset();
      let reads = 0;
      for (clock.t = everyMs; clock.t <= DURATION_MS; clock.t += everyMs) {
        expect(await reader.segment('hot').has(2)).toBe(true);
        reads += 1;
      }
      // The refresh re-reads the pointer and nothing else: the index and the chunks stay cached.
      expect(requestsIn(calls)).toEqual([]);
      return { pointerReads: pointer.reads, reads };
    };
    /** The model's refresh over DURATION_MS, one hot segment, read `reads` times in it. */
    const modelled = (genTtlMs: number | undefined, reads: number): number =>
      (price({
        hotSegments: 1,
        readsPerSec: reads / (DURATION_MS / 1000),
        ...(genTtlMs === undefined ? {} : { genTtlMs }),
      }).pointerRefresh *
        DURATION_MS) /
      (SECONDS_PER_MONTH * 1000);

    // Read often enough that every lapsed TTL is followed by a read: the engine and the model agree exactly.
    const byDefault = await readFor(undefined, 100);
    expect(byDefault.pointerReads).toBe(DURATION_MS / 2000);
    expect(modelled(undefined, byDefault.reads)).toBeCloseTo(byDefault.pointerReads, 6);
    const tenSeconds = await readFor(10_000, 100);
    expect(tenSeconds.pointerReads).toBe(DURATION_MS / 10_000);
    expect(modelled(10_000, tenSeconds.reads)).toBeCloseTo(tenSeconds.pointerReads, 6);

    // At other cadences the model is an upper bound: never below what the engine makes.
    for (const everyMs of [1500, 2500, 3000, 7000]) {
      const run = await readFor(undefined, everyMs);
      expect(run.pointerReads).toBeLessThanOrEqual(run.reads);
      expect(modelled(undefined, run.reads)).toBeGreaterThanOrEqual(run.pointerReads - 1e-9);
    }

    // With no timed refresh the reads re-read no pointer, and the model bills none.
    expect((await readFor(0, 100)).pointerReads).toBe(0);
    expect(price({ hotSegments: 1, readsPerSec: 10, genTtlMs: 0 }).pointerRefresh).toBe(0);

    // The refresh is pointer reads alone: charged at the pointer field, and not at all at the tail field.
    const hot = { hotSegments: 1, readsPerSec: byDefault.reads / (DURATION_MS / 1000) };
    expect(price(hot, POINTERS_ONLY).pointerRefresh).toBe(price(hot).pointerRefresh);
    expect(price(hot, TAILS_ONLY).pointerRefresh).toBe(0);
  });
});

describe('retention sweep cost term', () => {
  /** Reads a later full sweep makes of one purged segment on a registry that only tombstones: its row and its pointer. */
  const RETENTION_TOMBSTONE_READS = 2;
  const putUSD = P.storage.putPerMillion / 1e6;
  const getUSD = P.storage.getPerMillion / 1e6;
  const retention = (workload: Workload): number =>
    estimateCost({ segments: [{ sizeBytes: 0 }], workload }).monthlyUSD.byOp.retention;

  it('is 0 and silent unless a retirement or a purge is set', () => {
    const r = estimateCost({ segments: [{ sizeBytes: 1e9 }], workload: { loadsPerMonth: 100 } });
    expect(r.monthlyUSD.byOp.retention).toBe(0);
    expect(r.assumptions.notes.some((n) => /Retention sweep/.test(n))).toBe(false);
  });

  it('prices a retirement and a purge with the gate on: 8 reads and 2 writes, 5 reads, deletes unbilled', () => {
    expect(RETENTION_SWEEP_REQUESTS.conditionalDelete).toEqual({
      retirement: { reads: 8, writes: 2, deletes: 1 },
      purge: { reads: 5, writes: 0, deletes: 2 },
    });
    expect(retention({ retirementsPerMonth: 1000 })).toBeCloseTo(
      1000 * (8 * getUSD + 2 * putUSD),
      12,
    );
    expect(retention({ purgesPerMonth: 1000 })).toBeCloseTo(1000 * 5 * getUSD, 12);
    // $15.20 per million segments retired and purged, at the default prices.
    expect(1e6 * retention({ retirementsPerMonth: 1, purgesPerMonth: 1 })).toBeCloseTo(15.2, 9);
  });

  it('prices a registry that only tombstones, as before: 7 reads and 2 writes, 4 reads and a write', () => {
    expect(RETENTION_SWEEP_REQUESTS.tombstoning).toEqual({
      retirement: { reads: 7, writes: 2, deletes: 0 },
      purge: { reads: 4, writes: 1, deletes: 0 },
    });
    const off = retention({
      retirementsPerMonth: 1,
      purgesPerMonth: 1,
      conditionalDelete: false,
    });
    expect(off).toBeCloseTo(11 * getUSD + 3 * putUSD, 12);
    // $19.40 per million segments, and the gate is the cheaper one.
    expect(1e6 * off).toBeCloseTo(19.4, 9);
    expect(1e6 * off).toBeGreaterThan(
      1e6 * retention({ retirementsPerMonth: 1, purgesPerMonth: 1 }),
    );
  });

  it("holds the cost guide's fleet-scale figures", () => {
    const fleet = { retirementsPerMonth: 2_000_000, purgesPerMonth: 2_000_000 };
    expect(retention(fleet)).toBeCloseTo(30.4, 6);
    expect(retention({ ...fleet, conditionalDelete: false })).toBeCloseTo(38.8, 6);
    // A full sweep of a registry that only tombstones reads two objects for each of a year's purged segments.
    expect(24_000_000 * RETENTION_TOMBSTONE_READS * getUSD).toBeCloseTo(19.2, 6);
    // `checkConsistency({ summaries: true })`: one tail read a segment, per million segments.
    expect(1e6 * 1 * getUSD).toBeCloseTo(0.4, 9);
    expect(1e6 * 2 * getUSD).toBeCloseTo(0.8, 9);
  });

  it('says what it priced, and what it leaves out when rows stay', () => {
    const on = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { retirementsPerMonth: 5, purgesPerMonth: 5 },
    }).assumptions.notes.find((n) => /Retention sweep modeled/.test(n));
    expect(on).toContain('8 reads, 2 writes and 1 delete(s)');
    expect(on).not.toContain('not priced');
    const off = estimateCost({
      segments: [{ sizeBytes: 0 }],
      workload: { retirementsPerMonth: 5, conditionalDelete: false },
    }).assumptions.notes.find((n) => /Retention sweep modeled/.test(n));
    expect(off).toContain('7 reads, 2 writes and 0 delete(s)');
    expect(off).toContain('which is not priced');
  });

  it('refuses a count that is not a finite number of at least 0, and a gate that is not a boolean', () => {
    for (const bad of [{ retirementsPerMonth: -1 }, { purgesPerMonth: NaN }]) {
      expect(() => estimateCost({ segments: [{ sizeBytes: 0 }], workload: bad })).toThrow(
        ValidationError,
      );
    }
    expect(() =>
      estimateCost({
        segments: [{ sizeBytes: 0 }],
        workload: { retirementsPerMonth: 1, conditionalDelete: 'yes' as unknown as boolean },
      }),
    ).toThrow(ValidationError);
  });
});

describe('estimateCost refuses an input of the wrong shape', () => {
  it('a missing input, segments that are not an array, a null entry, or pricing without storage', () => {
    for (const input of [
      null,
      {},
      { segments: 5 },
      { segments: [null] },
      { segments: [{ sizeBytes: 1 }], pricing: {} },
      { segments: [{ sizeBytes: 1 }], pricing: null },
      { segments: new Array(2) },
      { segments: [{ sizeBytes: 1 }], workload: 'x' },
      { segments: [{ sizeBytes: 1 }], workload: [] },
    ]) {
      expect(() => estimateCost(input as never), JSON.stringify(input)).toThrow(ValidationError);
    }
  });
});

describe('groundedReport refuses an input of the wrong shape', () => {
  it('a missing input, a size that is not a finite number of at least 0 or null, or pricing without storage', () => {
    for (const input of [
      null,
      {},
      { storageBytes: undefined },
      { storageBytes: -1 },
      { storageBytes: NaN },
      { storageBytes: Infinity },
      { storageBytes: '5' },
      { storageBytes: 1, pricing: {} },
      { storageBytes: 1, pricing: null },
      { storageBytes: 1, workload: 'x' },
      { storageBytes: 1, workload: [] },
    ]) {
      expect(() => groundedReport(input as never), JSON.stringify(input)).toThrow(ValidationError);
    }
  });

  it("names itself in a refusal, so a caller can tell the model's from a store's", () => {
    expect(() => groundedReport({ storageBytes: 1, pricing: {} as never })).toThrow(
      /^groundedReport: pricing must be a profile/,
    );
    expect(() => groundedReport(null as never)).toThrow(/^groundedReport: input must be an object/);
  });
});

describe('a workload is read as a caller builds it', () => {
  it('reads one held on a prototype, as it reads one of its own', () => {
    const own = groundedReport({ storageBytes: 1e6, workload: { readsPerSec: 500 } });
    const inherited = groundedReport({
      storageBytes: 1e6,
      workload: Object.create({ readsPerSec: 500 }) as Workload,
    });
    expect(inherited).toEqual(own);
    expect(inherited).not.toEqual(groundedReport({ storageBytes: 1e6 }));
    // `null` reads as no workload, as an omitted one does.
    expect(groundedReport({ storageBytes: 1e6, workload: null as never })).toEqual(
      groundedReport({ storageBytes: 1e6 }),
    );
  });
});

describe('cost tools refuse inputs they would otherwise misread', () => {
  const seg = { sizeBytes: 1e9 };
  it('refuses a misspelt key at every level, naming the path and the key', () => {
    expect(() =>
      estimateCost({ segments: [seg], workLoad: { readsPerSec: 1e6 } } as never),
    ).toThrow(/estimateCost: unknown option "workLoad"/);
    expect(() =>
      estimateCost({ segments: [seg], workload: { readsPerSecond: 1e6 } as never }),
    ).toThrow(/estimateCost: unknown key "readsPerSecond" in workload/);
    expect(() => estimateCost({ segments: [{ size: 1e9 } as never] })).toThrow(
      /estimateCost: unknown key "size" in segments\[0\]/,
    );
    expect(() =>
      groundedReport({ storageBytes: 1e9, workload: { readsPerSecond: 1 } as never }),
    ).toThrow(/groundedReport: unknown key "readsPerSecond" in workload/);
    const pricing = { ...AWS_US_EAST_1_ONDEMAND, storge: {} } as never;
    expect(() => estimateCost({ segments: [seg], pricing })).toThrow(
      /unknown key "storge" in pricing/,
    );
    const storage = { ...AWS_US_EAST_1_ONDEMAND.storage, getPerMilion: 1 };
    expect(() =>
      estimateCost({ segments: [seg], pricing: { ...AWS_US_EAST_1_ONDEMAND, storage } as never }),
    ).toThrow(/unknown key "getPerMilion" in pricing\.storage/);
    expect(() =>
      estimateCost({
        segments: [seg],
        pricing: {
          name: 'x',
          storage: AWS_US_EAST_1_ONDEMAND.storage,
          redis: { monthlyUSD: 5, extra: 1 },
        } as never,
      }),
    ).toThrow(/unknown key "extra" in pricing\.redis/);
    // Every documented key is still accepted, and the shipped profiles.
    expect(() =>
      estimateCost({ segments: [{ sizeBytes: 1, count: 2 }, { cardinality: 3 }] }),
    ).not.toThrow();
  });

  it('refuses a result that is not a finite dollar amount', () => {
    for (const workload of [
      { readsPerSec: 1e308 },
      { loadsPerMonth: 1e308, requestsPerLoad: 1e308 },
    ]) {
      expect(() => estimateCost({ segments: [seg], workload })).toThrow(ValidationError);
      expect(() => groundedReport({ storageBytes: 1e9, workload })).toThrow(ValidationError);
    }
    expect(() => estimateCost({ segments: [seg], workload: { readsPerSec: 1e308 } })).toThrow(
      /not a finite number of dollars/,
    );
  });

  it('refuses a misspelt key at the deepest levels, in every row, and in groundedReport pricing', () => {
    const base = { name: 'x', storage: AWS_US_EAST_1_ONDEMAND.storage };
    const sizing = { ...ELASTICACHE_REDIS_US_EAST_1_ONDEMAND, replicas: 2 };
    expect(() =>
      estimateCost({
        segments: [seg],
        pricing: { ...base, redis: { sizedToData: sizing } } as never,
      }),
    ).toThrow(/unknown key "replicas" in pricing\.redis\.sizedToData/);
    const rows = ELASTICACHE_REDIS_US_EAST_1_ONDEMAND.nodeTypes.map((n) => ({ ...n }));
    rows[1] = { ...rows[1], hourlyUsd: 1 } as never;
    expect(() =>
      estimateCost({
        segments: [seg],
        pricing: {
          ...base,
          redis: { sizedToData: { ...ELASTICACHE_REDIS_US_EAST_1_ONDEMAND, nodeTypes: rows } },
        } as never,
      }),
    ).toThrow(/unknown key "hourlyUsd" in pricing\.redis\.sizedToData\.nodeTypes\[1\]/);
    expect(() => estimateCost({ segments: [seg, seg, { size: 1 } as never] })).toThrow(
      /in segments\[2\]/,
    );
    expect(() =>
      groundedReport({
        storageBytes: 1,
        pricing: { ...AWS_US_EAST_1_ONDEMAND, storge: {} } as never,
      }),
    ).toThrow(/groundedReport: unknown key "storge" in pricing/);
  });

  it('quotes a refused key as JSON, so a hostile name stays on one line', () => {
    expect(() => estimateCost({ segments: [{ 'a\nb': 1 } as never] })).toThrow(/"a\\nb"/);
  });

  it('reads a key whose value is undefined as absent, and checks keys before storageBytes', () => {
    expect(() =>
      estimateCost({ segments: [seg], workload: { readsPerSecond: undefined } as never }),
    ).not.toThrow();
    expect(() => groundedReport({ storageBytes: -1, typo: 1 } as never)).toThrow(
      /unknown option "typo"/,
    );
  });

  it('refuses an array where a segment object is expected, and a fractional count', () => {
    expect(() => estimateCost({ segments: [[1e9] as never] })).toThrow(ValidationError);
    expect(() => estimateCost({ segments: [{ sizeBytes: 1, count: 1.5 }] })).toThrow(
      /segments\[0\]\.count must be a whole number/,
    );
  });

  it('accepts every documented key, fully populated', () => {
    const workload: Required<Workload> = {
      readsPerSec: 1,
      intersectsPerSec: 1,
      cacheHitRate: 0.5,
      chunksPerIntersect: 2,
      operandsPerIntersect: 2,
      loadsPerMonth: 1,
      requestsPerLoad: 1,
      hotSegments: 1,
      readerProcesses: 1,
      genTtlMs: 1000,
      retirementsPerMonth: 1,
      purgesPerMonth: 1,
      conditionalDelete: true,
    };
    const sizing: RedisSizing = {
      source: 'test',
      nodeTypes: [
        { name: 'n', memoryGiB: 8, ssdGiB: 10, hourlyUSD: 0.1, maxShards: 4 },
        { name: 'm', memoryGiB: 16, hourlyUSD: 0.2 },
      ],
      replicasPerShard: 2,
      reservedMemoryFraction: 0.25,
    };
    const storage: Required<PricingProfile['storage']> = {
      getPerMillion: 0.4,
      putPerMillion: 5,
      storagePerGiBMonth: 0.023,
      requestsPerPointerRead: 1,
      requestsPerSizedRead: 1,
    };
    for (const redis of [{ sizedToData: sizing }, { monthlyUSD: 100 }]) {
      const pricing: PricingProfile = { name: 'full', storage, redis };
      const segments = [{ sizeBytes: 1e6, cardinality: 10, count: 2 }];
      expect(() => estimateCost({ segments, workload, pricing })).not.toThrow();
      expect(() => groundedReport({ storageBytes: 1e6, workload, pricing })).not.toThrow();
    }
  });

  it('names the component that overflowed, and refuses a total that overflows when no part does', () => {
    expect(() =>
      estimateCost({ segments: [seg], workload: { loadsPerMonth: 1e308, requestsPerLoad: 1e308 } }),
    ).toThrow(/estimateCost: the loads cost/);
    expect(() =>
      groundedReport({
        storageBytes: 1e9,
        workload: { readsPerSec: 1e154 },
        pricing: {
          ...AWS_US_EAST_1_ONDEMAND,
          storage: {
            ...AWS_US_EAST_1_ONDEMAND.storage,
            getPerMillion: 3e153,
            storagePerGiBMonth: 1.5e308,
          },
        },
      }),
    ).toThrow(/groundedReport: the total cost/);
  });
});

describe('estimateCost refuses a segment it has no size for', () => {
  it.each([[{ count: 3 }], [{}], [{ sizeBytes: undefined, cardinality: undefined }]])(
    'segments[0] of %j',
    (spec) => {
      const price = (): CostReport => estimateCost({ segments: [spec] });
      expect(price).toThrow(ValidationError);
      expect(price).toThrow(
        'estimateCost: segments[0] needs sizeBytes or cardinality (pass sizeBytes: 0 to price a segment with no storage)',
      );
    },
  );

  it('names the segment that has no size', () => {
    expect(() => estimateCost({ segments: [{ sizeBytes: 5 }, { cardinality: 1 }, {}] })).toThrow(
      'segments[2] needs sizeBytes or cardinality',
    );
  });

  it('takes a size of zero, from either field, and a missing workload', () => {
    expect(() => estimateCost({ segments: [{ sizeBytes: 0 }] })).not.toThrow();
    expect(() => estimateCost({ segments: [{ cardinality: 0, count: 2 }] })).not.toThrow();
  });
});
