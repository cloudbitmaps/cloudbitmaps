import { MemoryStorageChunkSource } from '../helpers/memory-chunk-source';
import { randomBytes } from 'node:crypto';
import { eraseIdFromSegment } from '@/core/erase-id';
import { loadSegment } from '@/core/load';
import { summaryAgrees, usableSummary } from '@/core/summary';
import { openGenerationReader } from '@/core/crbm-open';
import { publishGeneration } from '../helpers/publish';
import { footerIdentityUnder } from '@/core/crbm-open';
import { rollbackSegment } from '@/core/rollback';
import { IntegrityError, ValidationError, WriteConflictError } from '@/core/errors';
import { InProcessKeystore } from '@/drivers/crypto';
import { CloudRoaring } from '@/index';
import type { SegmentRef } from '@/index';
import type {
  ChunkRef,
  IRegistryDriver,
  IStorageDriver,
  IKeystore,
} from '@cloudbitmaps/core/driver-kit';
import { storeCodec } from '../helpers/store-codec';
import { collect, loadedStore, seedSegment } from '../helpers/loaded';
import { bulkLoadCrbmGeneration } from '../helpers/bulk-load';
import { brandAsBackend } from '@/core/ports';
import { incarnationOf } from '@/core/token';
import { FINGERPRINT } from '../helpers/fingerprint';
import { testEntropy } from '../helpers/entropy';

/**
 * The two fences that stand between the write-once protocol and a wrong answer, plus three guards. None of the
 * five is visible from a module's happy path — which is the reason this file exists as its own suite rather than
 * as cases bolted onto those paths.
 *
 *  1 · **A publish that DERIVED its content from a generation must land only on that generation.** Forward-only
 *      is right for an unguarded load (its ids come from upstream, so it loses nothing by winning), and wrong for the
 *      erasure rewrite (its content is `from` minus one bit, so winning over a newer generation silently
 *      discards whatever that generation added). `publishGeneration`'s `expectFrom` is that distinction.
 *  2 · **A segment's encryption posture is decided once, at its first generation.** A keystore is wired on the
 *      store, so it is in scope for segments deliberately left cleartext; minting a DEK on that basis alone
 *      publishes generations encrypted under a key that is never stored — unrecoverable, and with no race
 *      required.
 *
 * The guards: `verifyGeneration` on the erasure rewrite, the chunk-key range check on the index-only `count()`
 * path (invariant 5, on the headline read verb), and the throw when a rewrite published but could not collect.
 */

const SEG: SegmentRef = { segment: 's' };
const key32 = (): Uint8Array => randomBytes(32);

async function world(keystore?: IKeystore) {
  const w = await loadedStore(
    {},
    {
      retry: false,
      encryption: { keystore },
    },
  );
  const deps = {
    storage: w.storage,
    registry: w.registry,
    entropy: testEntropy,
    codec: storeCodec,
    keystore,
  };
  /** A FRESH store: the fixture has no clock, so nothing refreshes a store's generation on a timer. */
  const reader = (): CloudRoaring =>
    new CloudRoaring({
      storage: w.backend,
      retry: false,
      encryption: { keystore },
    });
  return { ...w, deps, reader };
}

async function generations(storage: IStorageDriver, ref: SegmentRef): Promise<number[]> {
  const gens: number[] = [];
  for await (const k of storage.list(ref)) gens.push(k.generation);
  return gens.sort((a, b) => a - b);
}

/**
 * Wrap a storage driver so `hook` runs once, right after the first chunk read — by which point the rewrite has the
 * content it derived from in hand, and has NOT yet chosen its own generation number.
 *
 * That is the window the fence is about: a writer publishing here is one `nextGeneration` skips past, so the
 * rewrite ends up numbered *above* it and its forward-only publish would win. After the numbering, the
 * interloper collides on the same number and takes a loud write-once conflict.
 *
 * The instant *before* the chunk read is a different race: the interloper's `keep: 0` collection deletes the
 * generation this call is still reading. The guide and the facade both promise `'superseded'` for it, and
 * `erase-swept-generation.test.ts` covers it at all three exposed round trips. Note also that the case below
 * passes with a **single-chunk** fixture, which never reaches the rewrite's own re-reads: that suite spans three
 * chunks deliberately.
 */
function afterFirstChunkRead(base: IStorageDriver, hook: () => Promise<void>): IStorageDriver {
  let fired = false;
  return {
    capabilities: () => base.capabilities(),
    getTail: (k, m) => base.getTail(k, m),
    delete: (k, o) => base.delete(k, o),
    list: (ref) => base.list(ref),
    putImmutable: (k, fn) => base.putImmutable(k, fn),
    getRange: async (k, o, l) => {
      const res = await base.getRange(k, o, l);
      if (!fired) {
        fired = true;
        await hook();
      }
      return res;
    },
  };
}

/** Wrap a registry so `hook` runs once, right after the compare-and-swap that makes `generation` current. */
function afterPublishOf(
  base: IRegistryDriver,
  generation: number,
  hook: () => Promise<unknown>,
): IRegistryDriver {
  let fired = false;
  return new Proxy(base, {
    get(t, p, rx) {
      if (p !== 'compareAndSwap') return Reflect.get(t, p, rx) as unknown;
      return async (...args: Parameters<IRegistryDriver['compareAndSwap']>) => {
        const out = await t.compareAndSwap(...args);
        if (!fired && args[2].currentGen === generation) {
          fired = true;
          await hook();
        }
        return out;
      };
    },
  });
}

describe('a publish derived from one generation lands only on that generation', () => {
  it('a load that publishes mid-rewrite is not clobbered: the erasure reports superseded', async () => {
    // `nextGeneration` picks a number above everything in the bucket, so an unfenced rewrite's publish out-ranks
    // the load's and wins — and the `keep: 0` collection then deletes the load's object. The load returns a
    // normal result and emits `segment.publish`, so nothing anywhere would say the set was lost.
    const w = await world();
    await w.load(SEG, [1, 2, 3]);

    const storage = afterFirstChunkRead(w.storage, async () => {
      await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 1 }, [1, 2, 3, 99], {
        registry: w.registry,
      });
    });

    const res = await eraseIdFromSegment(SEG, 2, { ...w.deps, storage });
    expect(res).toMatchObject({ erased: false, reason: 'superseded', fromGeneration: 0 });
    expect(res.collected).toEqual([]); // nothing collected — we did not become current

    // The load stands, whole, and its object is still there.
    expect((await w.registry.get(SEG))!.currentGen).toBe(1);
    expect(await collect(w.reader().segment('s').iterate())).toEqual([1, 2, 3, 99]);
    expect(await generations(w.storage, SEG)).toContain(1);
  });

  it('two erasures racing: the loser reports superseded instead of resurrecting the first id', async () => {
    // The worst output this module can produce is a FALSE Art. 17 receipt. Without the fence, both calls return
    // `erased: true` with a `segment.rewrite` event, and the second one's generation — derived from gen 0 —
    // puts the first one's id back while collecting the generation that evidenced its removal. The tell is
    // that both receipts name `fromGeneration: 0`.
    const w = await world();
    await w.load(SEG, [1, 2, 3]);

    let inner: Awaited<ReturnType<typeof eraseIdFromSegment>> | undefined;
    const storage = afterFirstChunkRead(w.storage, async () => {
      inner = await eraseIdFromSegment(SEG, 1, w.deps); // a second erasure, start to finish
    });

    const outer = await eraseIdFromSegment(SEG, 2, { ...w.deps, storage });

    expect(inner).toMatchObject({ erased: true, fromGeneration: 0 });
    expect(outer).toMatchObject({ erased: false, reason: 'superseded', fromGeneration: 0 });
    // Exactly one erasure is attested, and the id it erased is really gone.
    expect(await collect(w.reader().segment('s').iterate())).toEqual([2, 3]);
  });

  it('the loser deletes the rewrite it wrote — which still holds the winner’s id', async () => {
    // The loser numbered its rewrite AFTER the winner's object was in the bucket, so it sits ABOVE the winner's
    // pointer, where no collection ever looks. And it was derived from generation 0, so it still holds the id
    // the winner has just attested gone. Left behind, it is one `rollback({ allowUnknown: true })` from being
    // served, and a later load's grace window keeps it as the newest superseded generation.
    const w = await world();
    await w.load(SEG, [1, 2, 3]);

    let inner: Awaited<ReturnType<typeof eraseIdFromSegment>> | undefined;
    const storage = afterFirstChunkRead(w.storage, async () => {
      inner = await eraseIdFromSegment(SEG, 1, w.deps); // wins, as generation 1
    });
    const outer = await eraseIdFromSegment(SEG, 2, { ...w.deps, storage });

    expect(inner).toMatchObject({ erased: true, generation: 1 });
    expect(outer).toMatchObject({ erased: false, reason: 'superseded', generation: 2 });
    expect(await generations(w.storage, SEG)).toEqual([1]); // the loser's generation 2 is gone
    expect(await collect(w.reader().segment('s').iterate())).toEqual([2, 3]);
  });

  it('the loser leaves its object alone when the pointer has been rolled onto it', async () => {
    // The delete's bound is what keeps the invariant that nothing deletes the current generation: an operator who
    // rolls forward onto the loser's unpublished object between its refusal and its cleanup has made it current.
    const w = await world();
    await w.load(SEG, [1, 2, 3]);

    let inner: Awaited<ReturnType<typeof eraseIdFromSegment>> | undefined;
    let written = false;
    let readsAfterWrite = 0;
    const hooked = afterFirstChunkRead(w.storage, async () => {
      inner = await eraseIdFromSegment(SEG, 1, w.deps); // wins, as generation 1
    });
    const storage: IStorageDriver = {
      ...hooked,
      capabilities: () => hooked.capabilities(),
      getTail: (k, m) => hooked.getTail(k, m),
      getRange: (k, o, l) => hooked.getRange(k, o, l),
      delete: (k, o) => hooked.delete(k, o),
      list: (r) => hooked.list(r),
      putImmutable: async (k, fn) => {
        const out = await hooked.putImmutable(k, fn);
        written = k.generation === 2;
        return out;
      },
    };
    const registry = new Proxy(w.registry, {
      get(t, p, rx) {
        if (p !== 'get') return Reflect.get(t, p, rx) as unknown;
        return async (...a: Parameters<IRegistryDriver['get']>) => {
          // The first read after the write is the pre-verify check; the second is the cleanup's.
          if (written && ++readsAfterWrite === 2) {
            await rollbackSegment(SEG, 2, w.deps, { allowUnknown: true });
          }
          return t.get(...a);
        };
      },
    });
    const outer = await eraseIdFromSegment(SEG, 2, { ...w.deps, storage, registry });

    expect(inner).toMatchObject({ erased: true, generation: 1 });
    expect(outer).toMatchObject({ erased: false, reason: 'superseded', generation: 2 });
    expect((await w.registry.get(SEG))!.currentGen).toBe(2);
    expect(await generations(w.storage, SEG)).toEqual([1, 2]); // the pointer names an object that exists
  });

  it('the receipt looks at every generation in the bucket, not only the one this call replaced', async () => {
    // A generation holding the id that appears ABOVE the new pointer while the rewrite is collecting — what a
    // concurrent writer that derived its content from the pre-erasure generation leaves — is still a generation
    // of the segment holding the id, and `erased: true` may not be said over it.
    const w = await world();
    await w.load(SEG, [1, 2, 3]);
    const registry = afterPublishOf(w.registry, 1, () =>
      bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 7 }, [1, 2, 3]),
    );
    await expect(eraseIdFromSegment(SEG, 2, { ...w.deps, registry })).rejects.toBeInstanceOf(
      WriteConflictError,
    );
    expect((await w.registry.get(SEG))!.currentGen).toBe(1); // the rewrite itself did land
  });

  it('…and a generation that appears without the id does not trip it', async () => {
    // The other direction. A concurrent load's object that does not hold the id is no reason to refuse.
    const w = await world();
    await w.load(SEG, [1, 2, 3]);
    const registry = afterPublishOf(w.registry, 1, () =>
      bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 7 }, [1, 3]),
    );
    const res = await eraseIdFromSegment(SEG, 2, { ...w.deps, registry });
    expect(res).toMatchObject({ erased: true, fromGeneration: 0, generation: 1 });
    expect(await generations(w.storage, SEG)).toEqual([1, 7]);
  });

  it('a publish that lands DURING the verification read is still fenced out', async () => {
    // The pre-check before the verify catches the common interleaving, so this is the case that isolates the
    // fence itself: the pointer moves inside the window between that check and the compare-and-swap.
    //
    // It needs the interloper to publish a generation BELOW the rewrite's own number, or forward-only would have
    // refused it anyway. An orphan object — a load that wrote and crashed before publishing — is exactly that
    // setup: `nextGeneration` skips past it, so the rewrite is numbered 2 while the orphan sits at 1, and a
    // verify-and-publish of that orphan lands underneath us. Un-fenced, our generation 2 out-ranks it, wins, and
    // the `keep: 0` collection then deletes the object we just discarded.
    const w = await world();
    await w.load(SEG, [1, 2, 3]); // gen 0, published
    await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 1 }, [1, 2, 3, 99]); // no registry ⇒ orphan

    let landed = false;
    const storage: IStorageDriver = {
      capabilities: () => w.storage.capabilities(),
      putImmutable: (k, fn) => w.storage.putImmutable(k, fn),
      getRange: (k, o, l) => w.storage.getRange(k, o, l),
      delete: (k, o) => w.storage.delete(k, o),
      list: (ref) => w.storage.list(ref),
      // `verifyGeneration` is the only thing that opens a reader on the generation we just wrote.
      getTail: async (k, m) => {
        const res = await w.storage.getTail(k, m);
        if (!landed && k.generation >= 2) {
          landed = true;
          // The orphan's own identity, as a load that had finished its write would record it.
          const { footerCrc } = await footerIdentityUnder(w.storage, { ...SEG, generation: 1 });
          await publishGeneration(w.registry, { ...SEG, generation: 1 }, { footerCrc });
        }
        return res;
      },
    };

    const res = await eraseIdFromSegment(SEG, 2, { ...w.deps, storage });
    expect(res).toMatchObject({ erased: false, reason: 'superseded', fromGeneration: 0 });
    expect(res.collected).toEqual([]);
    // The orphan's publish stands, whole — including the id it added that our rewrite never knew about.
    expect((await w.registry.get(SEG))!.currentGen).toBe(1);
    expect(await collect(w.reader().segment('s').iterate())).toEqual([1, 2, 3, 99]);
  });

  it('control: with no concurrent writer the rewrite publishes and collects', async () => {
    const w = await world();
    await w.load(SEG, [1, 2, 3]);
    const res = await eraseIdFromSegment(SEG, 2, w.deps);
    expect(res).toMatchObject({ erased: true, fromGeneration: 0, generation: 1, collected: [0] });
    expect(await collect(w.reader().segment('s').iterate())).toEqual([1, 3]);
    expect(await generations(w.storage, SEG)).toEqual([1]); // physically gone on return
  });

  it('publishGeneration with expectFrom refuses every pointer that is not exactly it', async () => {
    // The fence in isolation, including the two states that are not a number: no row, and a row that has no
    // generation yet. A publish derived from generation `from` is valid against neither.
    const w = await world();
    expect(await publishGeneration(w.registry, { ...SEG, generation: 1 }, { expectFrom: 0 })).toBe(
      false,
    );

    await w.registry.create(SEG, { currentGen: null });
    expect(await publishGeneration(w.registry, { ...SEG, generation: 1 }, { expectFrom: 0 })).toBe(
      false,
    );
    expect((await w.registry.get(SEG))!.currentGen).toBeNull();

    await w.registry.compareAndSwap(SEG, (await w.registry.get(SEG))!.token, { currentGen: 4 });
    expect(await publishGeneration(w.registry, { ...SEG, generation: 5 }, { expectFrom: 0 })).toBe(
      false,
    );
    expect((await w.registry.get(SEG))!.currentGen).toBe(4); // the pointer never moved
    // …and it lands when the pointer is where the caller derived from.
    expect(await publishGeneration(w.registry, { ...SEG, generation: 5 }, { expectFrom: 4 })).toBe(
      true,
    );
    expect((await w.registry.get(SEG))!.currentGen).toBe(5);
  });

  it('a load publishes forward-only — the fence is opt-in, not the default', async () => {
    // The counter-test. A load's ids come from upstream, so it must keep winning over a newer generation; if
    // `expectFrom` were unconditional this would fail, and re-running a batch job would throw.
    const w = await world();
    await w.load(SEG, [1]);
    await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 1 }, [7, 8], {
      registry: w.registry,
    });
    expect((await w.registry.get(SEG))!.currentGen).toBe(1);
    expect(await collect(w.reader().segment('s').iterate())).toEqual([7, 8]);
  });
});

describe("a segment's encryption posture is decided at its first generation", () => {
  it('a keystore-wired load onto a cleartext segment stays cleartext and stays readable', async () => {
    // Without the posture rule this needs no race: the load mints a DEK because the row carries none, encrypts
    // the generation, and an advance that drops the wrapping moves the pointer to an object encrypted under a
    // key that exists in no persistent store. The data is unrecoverable the moment the call returns, and the
    // call reports success.
    const keystore = new InProcessKeystore({ keys: { k1: key32() }, activeKeyId: 'k1' });
    const w = await world(keystore);
    await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 0 }, [1, 2, 3], {
      registry: w.registry,
    }); // cleartext, no keystore

    await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 1 }, [1, 2, 3, 4], {
      registry: w.registry,
      keystore, // …and now one is wired
    });

    const rec = (await w.registry.get(SEG))!;
    expect(rec.currentGen).toBe(1);
    expect(rec.wrappedDeks).toBeUndefined(); // the segment is still cleartext, so no key was minted
    expect(await collect(w.reader().segment('s').iterate())).toEqual([1, 2, 3, 4]);
    // Readable WITHOUT the keystore too — the proof that nothing was encrypted under a stranded key.
    const keyless = new CloudRoaring({
      storage: w.backend,
      retry: false,
    });
    expect(await keyless.segment('s').count()).toBe(4);
  });

  it('requireEncryption refuses that load instead of silently downgrading it', async () => {
    // The other half: a caller who genuinely demands encryption must be told the segment cannot have it, not
    // handed a cleartext generation.
    const keystore = new InProcessKeystore({ keys: { k1: key32() }, activeKeyId: 'k1' });
    const w = await world(keystore);
    await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 0 }, [1, 2], {
      registry: w.registry,
    });

    await expect(
      bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 1 }, [1, 2, 3], {
        registry: w.registry,
        keystore,
        requireEncryption: true,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect((await w.registry.get(SEG))!.currentGen).toBe(0); // nothing published
  });

  it('publishGeneration refuses new key material on an advance, rather than dropping it', async () => {
    // The fence itself, and the reason it is a throw: the object is already written, so the only two silent
    // outcomes are an unreadable generation (dropping the wrapping) or a row that advertises encryption over
    // cleartext objects — which is what makes `destroySegment` emit `segment.erase`, the receipt of a key shred that
    // leaves the objects unreadable once no retained copy of the row holds the key, over plaintext that stays readable from any copy.
    const keystore = new InProcessKeystore({ keys: { k1: key32() }, activeKeyId: 'k1' });
    const w = await world();
    await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 0 }, [1], {
      registry: w.registry,
    });
    const minted = await keystore.createDek(SEG);

    await expect(
      publishGeneration(w.registry, { ...SEG, generation: 1 }, { wrappedDeks: minted.wrapped }),
    ).rejects.toBeInstanceOf(ValidationError);
    const rec = (await w.registry.get(SEG))!;
    expect(rec.currentGen).toBe(0); // the pointer never moved
    expect(rec.wrappedDeks).toBeUndefined();
  });

  it('an encrypted segment still reuses its own DEK across generations', async () => {
    // The counter-test: the posture rule must not break the case it exists to protect.
    const keystore = new InProcessKeystore({ keys: { k1: key32() }, activeKeyId: 'k1' });
    const w = await world(keystore);
    await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 0 }, [1, 2], {
      registry: w.registry,
      keystore,
    });
    const first = (await w.registry.get(SEG))!.wrappedDeks;
    expect(first?.length).toBeGreaterThan(0);

    await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 1 }, [1, 2, 3], {
      registry: w.registry,
      keystore,
    });
    expect((await w.registry.get(SEG))!.wrappedDeks).toEqual(first); // same DEK, not a second one
    expect(await collect(w.reader().segment('s').iterate())).toEqual([1, 2, 3]);
  });

  it('intersectInto on a keystore-wired store leaves a cleartext destination readable', async () => {
    // The second entry point: `materialize` passes the store's keystore unconditionally, so without the posture
    // rule a `*Into` onto a destination that already has a cleartext generation destroys it and returns a
    // success.
    const keystore = new InProcessKeystore({ keys: { k1: key32() }, activeKeyId: 'k1' });
    const w = await world(keystore);
    await w.load('a', [1, 2, 3]);
    await w.load('b', [2, 3, 4]);
    // Loaded WITHOUT the keystore, unlike the fixture's own `load`: this destination is cleartext, which is the
    // whole premise. (`a` and `b` are encrypted, and the store reads them with its keystore.)
    await bulkLoadCrbmGeneration(w.storage, { segment: 'dest', generation: 0 }, [99], {
      registry: w.registry,
    });

    const store = w.reader();
    const res = await store.segment('a').intersectInto(store.segment('dest'), [store.segment('b')]);
    expect(res.cardinality).toBe(2);
    expect((await w.registry.get({ segment: 'dest' }))!.wrappedDeks).toBeUndefined();
    expect(await collect(w.reader().segment('dest').iterate())).toEqual([2, 3]);
  });
});

describe('a materialisation reports whether it actually landed', () => {
  it('throws instead of naming a generation that never became current', async () => {
    // `MaterializeResult.generation` is documented as "the destination's new current generation". A `*Into` is
    // not derived from `dest`'s content, so forward-only is the right publish rule for it — but the REPORTING
    // has to follow the publish outcome: a materialisation whose publish lost the race and still resolved
    // successfully would name an orphan, while the destination holds the other writer's content and the
    // caller is told otherwise.
    const w = await world();
    await w.load('a', [1, 2, 3]);
    await w.load('b', [2, 3, 4]);
    await w.load('dest', [99]); // dest has gen 0, so ours will be numbered 1

    // A writer that publishes generation 2 of `dest` while our object is being written.
    const storage: IStorageDriver = {
      capabilities: () => w.storage.capabilities(),
      getRange: (k, o, l) => w.storage.getRange(k, o, l),
      getTail: (k, m) => w.storage.getTail(k, m),
      delete: (k, o) => w.storage.delete(k, o),
      list: (ref) => w.storage.list(ref),
      putImmutable: async (k, fn) => {
        const res = await w.storage.putImmutable(k, fn);
        if (k.segment === 'dest' && k.generation === 1) {
          await bulkLoadCrbmGeneration(w.storage, { segment: 'dest', generation: 2 }, [7, 8], {
            registry: w.registry,
          });
        }
        return res;
      },
    };
    const store = new CloudRoaring({
      storage: brandAsBackend({ storage: storage, registry: w.registry }),
      retry: false,
    });

    const err = await store
      .segment('a')
      .intersectInto(store.segment('dest'), [store.segment('b')])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WriteConflictError);
    // What it says is true whether or not the write ever was current: it may not be current now.
    expect((err as Error).message).toMatch(/generation 1 was written and may not be current/);
    expect((err as Error).message).not.toMatch(/never became current/);

    // The winner's content is what `dest` holds, and our object is the orphan.
    expect((await w.registry.get({ segment: 'dest' }))!.currentGen).toBe(2);
    expect(await collect(w.reader().segment('dest').iterate())).toEqual([7, 8]);
  });

  it('emits segment.publish for the generation it published, like the load it is', async () => {
    // A `*Into` is a load in disguise: it makes a generation current, so it has to leave `segment.publish` in
    // the compliance trail as a load does, through an audit sink the verbs take. `docs/guide/dashboards.md`
    // reads `segment.publish` as "a loaded generation became current", which this is.
    const w = await world();
    await w.load('a', [1, 2, 3]);
    await w.load('b', [2, 3, 4]);
    const events: Array<{ kind: string; segment?: string; generation?: number }> = [];
    const audit = {
      onEvent: (e: { kind: string; segment?: string; generation?: number }) => void events.push(e),
    };

    const store = w.reader();
    await store.segment('a').intersectInto(store.segment('dest'), [store.segment('b')], { audit });

    expect(events).toEqual([
      {
        kind: 'segment.publish',
        segment: 'dest',
        incarnation: incarnationOf((await w.registry.get({ segment: 'dest' }))!.token),
        generation: 0,
      },
    ]);
  });

  it('a streaming combine refuses an audit sink', async () => {
    // `audit` is one of the options only the writing verbs take, so a sink handed to a read verb (which could only
    // ignore it, never attest to a publish that did not happen) is a `ValidationError` when the stream is first read,
    // rather than a silent no-op. The options type is shared, so this is the call's check, not the compiler's.
    const w = await world();
    await w.load('a', [1, 2, 3]);
    await w.load('b', [2, 3, 4]);
    const events: unknown[] = [];
    const audit = { onEvent: (e: unknown) => void events.push(e) };

    const store = w.reader();
    await expect(
      collect(store.segment('a').intersect([store.segment('b')], { audit })),
    ).rejects.toThrow('intersect: unknown option "audit"');
    expect(events).toEqual([]);
  });

  it('control: an uncontended materialisation reports the generation it published', async () => {
    const w = await world();
    await w.load('a', [1, 2, 3]);
    await w.load('b', [2, 3, 4]);
    await w.load('dest', [99]);

    const store = w.reader();
    const res = await store.segment('a').intersectInto(store.segment('dest'), [store.segment('b')]);
    expect(res).toMatchObject({ generation: 1, cardinality: 2 });
    expect((await w.registry.get({ segment: 'dest' }))!.currentGen).toBe(1);
    expect(await collect(w.reader().segment('dest').iterate())).toEqual([2, 3]);
  });

  it('a load reports the same fact, rather than leaving the caller to infer it', async () => {
    // The flag on the result, in isolation: a load whose publish no-ops because a newer generation is already
    // current wrote a durable object that no reader will ever resolve.
    const w = await world();
    await w.load(SEG, [1]); // gen 0
    await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 5 }, [5], {
      registry: w.registry,
    });
    const late = await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 1 }, [1, 2], {
      registry: w.registry,
    });
    expect(late.becameCurrent).toBe(false);
    expect(late.cardinality).toBe(2); // the write itself succeeded…
    expect((await w.registry.get(SEG))!.currentGen).toBe(5); // …and changed nothing

    // With no registry there is no pointer, so there is nothing to report.
    const noReg = await bulkLoadCrbmGeneration(w.storage, { ...SEG, generation: 9 }, [9]);
    expect(noReg.becameCurrent).toBeUndefined();
  });
});

describe('the guards no happy-path test reaches', () => {
  it('the erasure rewrite verifies what it wrote before publishing (IntegrityError, pointer unmoved)', async () => {
    // `verifyGeneration` is the integrity gate on the one path that rewrites a whole segment for a GDPR erasure,
    // and a happy-path test passes whether it runs or not. Without it, a rewrite that silently dropped a chunk
    // would be published as the erasure's authoritative generation, and `keep: 0` would then collect the
    // generation that held the true data.
    const w = await world();
    await w.load(SEG, [1, 2, 70_000, 140_000]); // three chunks, so a dropped one is detectable
    // Truncate the re-read: the freshly written object reports a short chunk-key set on verification.
    const storage: IStorageDriver = {
      capabilities: () => w.storage.capabilities(),
      putImmutable: (k, fn) => w.storage.putImmutable(k, fn),
      getRange: (k, o, l) => w.storage.getRange(k, o, l),
      delete: (k, o) => w.storage.delete(k, o),
      list: (ref) => w.storage.list(ref),
      // The index lives in the tail, so corrupting the tail read of the NEW generation is what a dropped chunk
      // would look like to the verifier.
      getTail: async (k, m) =>
        k.generation === 1
          ? w.storage.getTail({ ...k, generation: 0 }, m)
          : w.storage.getTail(k, m),
    };

    await expect(eraseIdFromSegment(SEG, 2, { ...w.deps, storage })).rejects.toBeInstanceOf(
      IntegrityError,
    );
    expect((await w.registry.get(SEG))!.currentGen).toBe(0); // never published
    expect(await generations(w.storage, SEG)).toContain(0); // and the real data survives
    expect(await collect(w.reader().segment('s').iterate())).toEqual([1, 2, 70_000, 140_000]);
  });

  it('count() range-checks a chunk key that came from the index, not just from a chunk list', async () => {
    // Invariant 5 ("range-check every chunk key that comes back from storage") is enforced in exactly two
    // places, and this test covers the index-only `count()` path — the headline read verb on a loaded segment:
    // the other out-of-range test uses a source with no `cardinalities`, so it exercises the other place.
    const storage = new MemoryStorageChunkSource();
    seedSegment(storage, 's', [1, 2, 3]);
    const hostile: MemoryStorageChunkSource = Object.create(storage) as MemoryStorageChunkSource;
    Object.assign(hostile, {
      getChunk: (ref: ChunkRef) => storage.getChunk(ref),
      listChunkKeys: (ref: SegmentRef) => storage.listChunkKeys(ref),
      cardinalities: () => Promise.resolve(new Map([[70_000, 3]])), // > 0xffff
    });

    const store = new CloudRoaring({ storage: hostile, retry: false });
    await expect(store.segment('s').count()).rejects.toBeInstanceOf(IntegrityError);
  });

  it('a rewrite that published but could not collect throws rather than attesting the erasure', async () => {
    // `EraseIdResult.collected`'s contract: "a rewrite that published but could not collect throws instead of
    // reporting `erased: true` over bytes that are still there". It is the branch that decides whether an
    // Art. 17 ledger over-attests, and only a collect that fails after the publish reaches it.
    const w = await world();
    await w.load(SEG, [1, 2, 3]);
    const storage: IStorageDriver = {
      capabilities: () => w.storage.capabilities(),
      putImmutable: (k, fn) => w.storage.putImmutable(k, fn),
      getRange: (k, o, l) => w.storage.getRange(k, o, l),
      getTail: (k, m) => w.storage.getTail(k, m),
      list: (ref) => w.storage.list(ref),
      delete: () => Promise.reject(new Error('object lock')),
    };

    await expect(eraseIdFromSegment(SEG, 2, { ...w.deps, storage })).rejects.toThrow(/object lock/);
    // The publish DID land — that is why this must throw rather than report success: the bit is out of the
    // current generation but the object that held it is still in the bucket.
    expect((await w.registry.get(SEG))!.currentGen).toBe(1);
    expect(await generations(w.storage, SEG)).toEqual([0, 1]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// A row's summary describes the generation the row names as current, and each write that moves the pointer writes the
// summary of the generation it moves it to. Whichever of a load, a rollback and an erasure wins a race, the row ends
// holding a summary of the generation it names, with the count and metadata that generation's object holds: never one
// writer's pointer over another's count, and never the summary of a write that lost.
// ---------------------------------------------------------------------------------------------------------------
describe('a summary never describes another generation than the one the row names', () => {
  const META_A = { run: 'a' };
  const META_B = { run: 'b' };

  /** The row's summary, as the key holder reads it, and what the object it names actually holds. */
  async function agreement(w: Awaited<ReturnType<typeof world>>) {
    const row = (await w.registry.get(SEG))!;
    const aead =
      row.wrappedDeks === undefined
        ? undefined
        : await w.deps.keystore!.openDek(row.wrappedDeks, SEG);
    const crypto =
      aead === undefined
        ? undefined
        : {
            aead,
            ref: SEG,
            generation: row.currentGen!,
          };
    const reader = await openGenerationReader(
      w.storage,
      { ...SEG, generation: row.currentGen! },
      crypto,
    );
    const described = usableSummary(SEG, row, aead);
    return {
      row,
      described,
      object: { cardinality: reader.count(), metadata: reader.metadata },
      agrees:
        described !== undefined &&
        summaryAgrees(described, { cardinality: reader.count(), metadata: reader.metadata }),
    };
  }

  it.each([
    ['cleartext', undefined],
    ['encrypted', new InProcessKeystore({ keys: { k: key32() }, activeKeyId: 'k' })],
  ] as const)(
    'a load that publishes mid-rewrite leaves its own summary, on a %s segment',
    async (_name, keystore) => {
      const w = await world(keystore);
      await loadSegment(SEG, [1, 2, 3], w.deps, { metadata: META_A, keep: 9 });
      const storage = afterFirstChunkRead(w.storage, async () => {
        await loadSegment(SEG, [1, 2, 3, 99], w.deps, { metadata: META_B, keep: 9 });
      });
      const res = await eraseIdFromSegment(SEG, 2, { ...w.deps, storage });
      expect(res).toMatchObject({ erased: false, reason: 'superseded' });
      const a = await agreement(w);
      expect(a.row.currentGen).toBe(1);
      expect(a.described).toEqual({
        cardinality: 4,
        fingerprint: expect.stringMatching(FINGERPRINT),
        tailBytes: expect.any(Number),
        metadata: META_B,
      });
      expect(a.agrees).toBe(true);
    },
  );

  it('an erasure that publishes between a guarded load and its publish leaves the erasure summary', async () => {
    const w = await world();
    await loadSegment(SEG, [1, 2, 3], w.deps, { metadata: META_A, keep: 9 });
    // The load's object is written, and an erasure of 2 publishes before the load does.
    let erased = false;
    const racing: IStorageDriver = {
      ...w.storage,
      capabilities: () => w.storage.capabilities(),
      getTail: (k, m) => w.storage.getTail(k, m),
      getRange: (k, o, l) => w.storage.getRange(k, o, l),
      delete: (k, o) => w.storage.delete(k, o),
      list: (r) => w.storage.list(r),
      putImmutable: async (k, fn) => {
        const out = await w.storage.putImmutable(k, fn);
        if (!erased) {
          erased = true;
          const inner = await eraseIdFromSegment(SEG, 2, w.deps);
          expect(inner).toMatchObject({ erased: true });
        }
        return out;
      },
    };
    const r = await loadSegment(
      SEG,
      [5, 6],
      { ...w.deps, storage: racing },
      { metadata: META_B, keep: 9 },
    );
    expect(r).toMatchObject({ published: false, reason: 'superseded' });
    const a = await agreement(w);
    expect(a.described).toEqual({
      cardinality: 2,
      fingerprint: expect.stringMatching(FINGERPRINT),
      tailBytes: expect.any(Number),
      metadata: META_A,
    });
    expect(a.agrees).toBe(true);
  });

  it('a rollback that lands between a load writing its object and publishing it leaves the rollback summary', async () => {
    const w = await world();
    await loadSegment(SEG, [1, 2, 3], w.deps, { metadata: META_A, keep: 9 });
    await loadSegment(SEG, [1, 2, 3, 4], w.deps, { metadata: META_B, keep: 9 });
    let rolled = false;
    const racing: IStorageDriver = {
      ...w.storage,
      capabilities: () => w.storage.capabilities(),
      getTail: (k, m) => w.storage.getTail(k, m),
      getRange: (k, o, l) => w.storage.getRange(k, o, l),
      delete: (k, o) => w.storage.delete(k, o),
      list: (r) => w.storage.list(r),
      putImmutable: async (k, fn) => {
        const out = await w.storage.putImmutable(k, fn);
        if (!rolled) {
          rolled = true;
          await rollbackSegment(SEG, 0, w.deps);
        }
        return out;
      },
    };
    const r = await loadSegment(
      SEG,
      [7, 8, 9, 10, 11],
      { ...w.deps, storage: racing },
      { metadata: { run: 'c' }, keep: 9 },
    );
    expect(r).toMatchObject({ published: false, reason: 'superseded' });
    const a = await agreement(w);
    expect(a.row.currentGen).toBe(0);
    expect(a.described).toEqual({
      cardinality: 3,
      fingerprint: expect.stringMatching(FINGERPRINT),
      tailBytes: expect.any(Number),
      metadata: META_A,
    });
    expect(a.agrees).toBe(true);
  });

  it('a load that lands between a rollback reading its target and publishing leaves the load summary', async () => {
    const w = await world();
    await loadSegment(SEG, [1, 2, 3], w.deps, { metadata: META_A, keep: 9 });
    await loadSegment(SEG, [1, 2, 3, 4], w.deps, { metadata: META_B, keep: 9 });
    let loaded = false;
    const racing: IStorageDriver = {
      ...w.storage,
      capabilities: () => w.storage.capabilities(),
      getRange: (k, o, l) => w.storage.getRange(k, o, l),
      delete: (k, o) => w.storage.delete(k, o),
      list: (r) => w.storage.list(r),
      putImmutable: (k, fn) => w.storage.putImmutable(k, fn),
      getTail: async (k, m) => {
        const out = await w.storage.getTail(k, m);
        if (!loaded && k.generation === 0 && m > 0) {
          loaded = true;
          await loadSegment(SEG, [1, 2, 3, 4, 5], w.deps, { metadata: { run: 'c' }, keep: 9 });
        }
        return out;
      },
    };
    // The rollback's compare-and-swap is fenced on the row it read, so the load that moved it wins.
    await expect(rollbackSegment(SEG, 0, { ...w.deps, storage: racing })).rejects.toBeInstanceOf(
      WriteConflictError,
    );
    const a = await agreement(w);
    expect(a.row.currentGen).toBe(2);
    expect(a.described).toEqual({
      cardinality: 5,
      fingerprint: expect.stringMatching(FINGERPRINT),
      tailBytes: expect.any(Number),
      metadata: { run: 'c' },
    });
    expect(a.agrees).toBe(true);
  });

  it('an unguarded load fences on the row too, so a load that published first keeps its summary', async () => {
    const w = await world();
    await loadSegment(SEG, [1, 2, 3], w.deps, { metadata: META_A, keep: 9 });
    let other = false;
    const racing: IStorageDriver = {
      ...w.storage,
      capabilities: () => w.storage.capabilities(),
      getTail: (k, m) => w.storage.getTail(k, m),
      getRange: (k, o, l) => w.storage.getRange(k, o, l),
      delete: (k, o) => w.storage.delete(k, o),
      list: (r) => w.storage.list(r),
      putImmutable: async (k, fn) => {
        const out = await w.storage.putImmutable(k, fn);
        if (!other) {
          other = true;
          // Another load publishes, one above this one's object, with other ids and other metadata.
          await loadSegment(SEG, [50], w.deps, { metadata: META_B, keep: 9, allowEmpty: true });
        }
        return out;
      },
    };
    const r = await loadSegment(
      SEG,
      [1, 2, 3, 4, 5, 6],
      { ...w.deps, storage: racing },
      { allowEmpty: true, metadata: { run: 'c' }, keep: 9 },
    );
    expect(r).toMatchObject({ published: false, reason: 'superseded' });
    const a = await agreement(w);
    expect(a.row.currentGen).toBe(2);
    expect(a.described).toEqual({
      cardinality: 1,
      fingerprint: expect.stringMatching(FINGERPRINT),
      tailBytes: expect.any(Number),
      metadata: META_B,
    });
    expect(a.agrees).toBe(true);
  });
});
