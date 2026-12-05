import { TsBitmap } from '@/ts-roaring/bitmap';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fsSink, main, parseConfig } from '@/bin/export-segments';
import { CloudRoaring, ValidationError } from '@/index';
import { brandAsBackend } from '@/core/ports';
import { bulkLoadCrbmGeneration } from '../helpers/bulk-load';
import { LocalFsRegistryDriver } from '@/drivers/localfs/registry';
import { LocalFsStorageDriver } from '@/drivers/localfs/storage';

const roaringIds = (bytes: Uint8Array): number[] =>
  TsBitmap.safeDeserialize(bytes, 1 << 30)
    .toArray()
    .sort((a, b) => a - b);

describe('export-segments CLI', () => {
  describe('parseConfig', () => {
    it('requires CR_EXPORT_ROOT and CR_EXPORT_OUT', () => {
      expect(() => parseConfig({})).toThrow(/CR_EXPORT_ROOT/);
      expect(() => parseConfig({ CR_EXPORT_ROOT: '/x' })).toThrow(/CR_EXPORT_OUT/);
    });
    it('refuses a misconfiguration with a ValidationError that keeps its message', () => {
      const cases: ReadonlyArray<[Record<string, string>, string]> = [
        [
          {},
          "CR_EXPORT_ROOT is not set: the directory that holds the store's storage/ and registry/. " +
            'export-segments also needs CR_EXPORT_OUT; run export-segments --help',
        ],
        [
          { CR_EXPORT_ROOT: '/x' },
          'CR_EXPORT_OUT is not set: the directory to write the dump to. ' +
            'export-segments also needs CR_EXPORT_ROOT; run export-segments --help',
        ],
        [
          { CR_EXPORT_ROOT: '/x', CR_EXPORT_OUT: '/o', CR_EXPORT_FORMAT: 'csv' },
          'CR_EXPORT_FORMAT must be "roaring" or "ndjson"; got csv',
        ],
      ];
      for (const [env, message] of cases) {
        expect(() => parseConfig(env)).toThrow(ValidationError);
        expect(() => parseConfig(env)).toThrow(message);
      }
    });
    it('defaults format=roaring; rejects a bad format', () => {
      expect(parseConfig({ CR_EXPORT_ROOT: '/x', CR_EXPORT_OUT: '/o' })).toMatchObject({
        format: 'roaring',
      });
      expect(() =>
        parseConfig({ CR_EXPORT_ROOT: '/x', CR_EXPORT_OUT: '/o', CR_EXPORT_FORMAT: 'csv' }),
      ).toThrow(/CR_EXPORT_FORMAT/);
    });
    it('treats an empty CR_EXPORT_NAMESPACE as no filter', () => {
      expect(
        parseConfig({ CR_EXPORT_ROOT: '/x', CR_EXPORT_OUT: '/o', CR_EXPORT_NAMESPACE: '' })
          .namespace,
      ).toBeUndefined();
      expect(
        parseConfig({ CR_EXPORT_ROOT: '/x', CR_EXPORT_OUT: '/o', CR_EXPORT_NAMESPACE: 'ns' })
          .namespace,
      ).toBe('ns');
    });
    it('refuses a variable it does not read, such as a segment list, rather than export everything', () => {
      // There is no variable naming segments to export: every loaded segment publishes a row, so the CLI enumerates the
      // registry. A script that sets one expects a narrower export than it would get, so it is stopped, naming the
      // variable and the ones the command takes.
      expect(() =>
        parseConfig({ CR_EXPORT_ROOT: '/x', CR_EXPORT_OUT: '/o', CR_EXPORT_SEGMENTS: 'a,ns/b' }),
      ).toThrow('CR_EXPORT_SEGMENTS is not a setting export-segments takes.');
      expect(parseConfig({ CR_EXPORT_ROOT: '/x', CR_EXPORT_OUT: '/o', HOME: '/h' })).toEqual({
        root: '/x',
        out: '/o',
        format: 'roaring',
        namespace: undefined,
      });
    });
  });

  describe('main() over a LocalFs root', () => {
    let root: string;
    let out: string;
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'crbm-export-src-'));
      out = await mkdtemp(join(tmpdir(), 'crbm-export-out-'));
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
      await rm(out, { recursive: true, force: true });
    });

    it('exports every registered segment to portable roaring files + a complete manifest', async () => {
      // Seed two segments through the SAME LocalFs dirs the CLI reads, and give `a` a second generation so the
      // export is pinned to the CURRENT one rather than to whatever was published first.
      const storage = new LocalFsStorageDriver(join(root, 'storage'));
      const registry = new LocalFsRegistryDriver(join(root, 'registry'));
      await bulkLoadCrbmGeneration(storage, { segment: 'a', generation: 0 }, [1, 2, 3], {
        registry,
      });
      await bulkLoadCrbmGeneration(storage, { namespace: 'ns', segment: 'b', generation: 0 }, [9], {
        registry,
      });
      await bulkLoadCrbmGeneration(storage, { segment: 'a', generation: 1 }, [1, 2, 3, 4], {
        registry,
      });

      const manifest = await main({ CR_EXPORT_ROOT: root, CR_EXPORT_OUT: out }, () => 0);
      expect(manifest.totalSegments).toBe(2);

      // Files decode to the current generation of each segment.
      expect(roaringIds(await readFile(join(out, '_default', 'a.roaring')))).toEqual([1, 2, 3, 4]);
      expect(roaringIds(await readFile(join(out, 'ns', 'b.roaring')))).toEqual([9]);

      // The manifest is present + self-describing (its presence = a complete export).
      const mani = JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8')) as {
        version: number;
        format: string;
        totalSegments: number;
        generatedAt: string;
        segments: Array<{ segment: string }>;
        failed: unknown[];
        skipped: unknown[];
      };
      expect(mani.version).toBe(1);
      expect(mani.format).toBe('roaring');
      expect(mani.totalSegments).toBe(2);
      expect(mani.generatedAt).toBe(new Date(0).toISOString());
      expect(mani.segments.map((s) => s.segment).sort()).toEqual(['a', 'b']);
      expect(mani.failed).toEqual([]); // happy path: nothing failed
      expect(mani.skipped).toEqual([]); // and no row was a tombstone

      // No leftover `.part` temp files anywhere — segment files AND the manifest use atomic temp→rename.
      const defaultDir = await readdir(join(out, '_default'));
      expect(defaultDir.some((f) => f.endsWith('.part'))).toBe(false);
      expect((await readdir(out)).some((f) => f.endsWith('.part'))).toBe(false); // no manifest.json.<uuid>.part
    });

    it('refuses a root that does not exist or holds nothing, rather than write an empty manifest and succeed', async () => {
      // A typo, and an unmounted volume's mount point (there, and empty): each would export nothing and report a finished
      // run with no data in it.
      await expect(
        main({ CR_EXPORT_ROOT: join(root, 'typo'), CR_EXPORT_OUT: out }, () => 0),
      ).rejects.toThrow(/CR_EXPORT_ROOT/);
      await mkdir(join(root, 'mnt'));
      await expect(
        main({ CR_EXPORT_ROOT: join(root, 'mnt'), CR_EXPORT_OUT: out }, () => 0),
      ).rejects.toThrow(/CR_EXPORT_ROOT/);
      await expect(readFile(join(out, 'manifest.json'), 'utf8')).rejects.toThrow();
    });

    it("a run that fails after it starts leaves no earlier run's manifest to read as finished", async () => {
      await mkdir(out, { recursive: true });
      await writeFile(join(out, 'manifest.json'), '{"an":"earlier run"}');
      // A registry that cannot be listed: the run fails after it has begun writing into the output directory.
      await writeFile(join(root, 'registry'), 'not a directory');
      await expect(main({ CR_EXPORT_ROOT: root, CR_EXPORT_OUT: out }, () => 0)).rejects.toThrow();
      await expect(readFile(join(out, 'manifest.json'), 'utf8')).rejects.toThrow();
    });

    it('ndjson format writes newline-delimited ids', async () => {
      const storage = new LocalFsStorageDriver(join(root, 'storage'));
      const registry = new LocalFsRegistryDriver(join(root, 'registry'));
      await bulkLoadCrbmGeneration(storage, { segment: 'a', generation: 0 }, [1, 2, 3], {
        registry,
      });

      await main({ CR_EXPORT_ROOT: root, CR_EXPORT_OUT: out, CR_EXPORT_FORMAT: 'ndjson' }, () => 0);
      const txt = await readFile(join(out, '_default', 'a.ndjson'), 'utf8');
      expect(txt.trim().split('\n').map(Number)).toEqual([1, 2, 3]);
    });

    it('fsSink writes to a .part temp then renames on close', async () => {
      const sink = fsSink(out);
      const writer = await sink.open({ segment: 's' }, '.roaring');
      await writer.write(Buffer.from('hello'));
      // Before close: only a unique `.part` temp exists (UUID suffix → concurrent-safe).
      const mid = await readdir(join(out, '_default'));
      expect(mid).toHaveLength(1);
      expect(mid[0]).toMatch(/^s\.roaring\..+\.part$/);
      await writer.close();
      // After close: renamed to the final name.
      expect(await readdir(join(out, '_default'))).toEqual(['s.roaring']);
    });

    it('leaves no manifest.json when the manifest WRITE itself faults (read-only OUT) — no torn marker', async () => {
      const storage = new LocalFsStorageDriver(join(root, 'storage'));
      const registry = new LocalFsRegistryDriver(join(root, 'registry'));
      await bulkLoadCrbmGeneration(storage, { segment: 'a', generation: 0 }, [1, 2, 3], {
        registry,
      });

      // Read-only OUT: per-segment writes are isolated into failed[], then the manifest write itself faults
      // (EACCES) — so main rejects and no `manifest.json` is left behind (a crash/fault ⇒ no marker ⇒ re-run).
      await chmod(out, 0o500);
      try {
        await expect(main({ CR_EXPORT_ROOT: root, CR_EXPORT_OUT: out }, () => 0)).rejects.toThrow();
        expect(await readdir(out)).not.toContain('manifest.json');
      } finally {
        await chmod(out, 0o700); // restore so afterEach can clean up
      }
    });

    it('isolates a per-segment fault: writes the manifest with the bad segment in failed[], exports the healthy rest', async () => {
      const storage = new LocalFsStorageDriver(join(root, 'storage'));
      const registry = new LocalFsRegistryDriver(join(root, 'registry'));
      await bulkLoadCrbmGeneration(storage, { segment: 'bad', generation: 0 }, [1, 2, 3], {
        registry,
      });
      await bulkLoadCrbmGeneration(
        storage,
        { namespace: 'ok', segment: 'good', generation: 0 },
        [9],
        {
          registry,
        },
      );

      // Fault ONLY 'bad' while OUT stays writable: pre-create out/_default as a FILE so the sink's
      // mkdir(out/_default) throws for the default-namespace segment; 'good' lives under out/ok and succeeds.
      await writeFile(join(out, '_default'), 'not a dir');

      const manifest = await main({ CR_EXPORT_ROOT: root, CR_EXPORT_OUT: out }, () => 0);
      // The run FINISHED: manifest written, healthy segment exported, bad one recorded (not silently dropped).
      expect(manifest.failed.map((f) => f.segment)).toEqual(['bad']);
      expect(manifest.segments.map((s) => s.segment)).toEqual(['good']);
      expect(roaringIds(await readFile(join(out, 'ok', 'good.roaring')))).toEqual([9]);
      const mani = JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8')) as {
        failed: Array<{ segment: string; error: string }>;
      };
      expect(mani.failed.map((f) => f.segment)).toEqual(['bad']); // persisted so an operator sees the gap
    });

    it('records a namespace named manifest.json as failed, writes the manifest, and exports the rest', async () => {
      const storage = new LocalFsStorageDriver(join(root, 'storage'));
      const registry = new LocalFsRegistryDriver(join(root, 'registry'));
      await bulkLoadCrbmGeneration(
        storage,
        { namespace: 'manifest.json', segment: 'x', generation: 0 },
        [1],
        { registry },
      );
      await bulkLoadCrbmGeneration(
        storage,
        { namespace: 'ok', segment: 'good', generation: 0 },
        [9],
        {
          registry,
        },
      );

      // A re-run gets the same answer as the first run: neither stops on the namespace's name.
      for (let run = 0; run < 2; run++) {
        const manifest = await main({ CR_EXPORT_ROOT: root, CR_EXPORT_OUT: out }, () => 0);
        expect(manifest.segments.map((s) => s.segment)).toEqual(['good']);
        expect(manifest.failed).toHaveLength(1);
        expect(manifest.failed[0]).toMatchObject({ segment: 'x', namespace: 'manifest.json' });
        expect(manifest.failed[0]!.error).toMatch(/manifest\.json/);
        const written = JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8')) as {
          failed: unknown[];
        };
        expect(written.failed).toHaveLength(1);
        expect(roaringIds(await readFile(join(out, 'ok', 'good.roaring')))).toEqual([9]);
      }
    });

    it('a segment written without a registry is invisible, and says so', async () => {
      // A load that passes a registry publishes a row, so the registry is a complete index of every loaded
      // segment and enumeration cannot miss one. A load that passes NO registry writes an object nothing points
      // at — the object is still readable by any roaring library (that is the format's promise), but this CLI
      // enumerates the registry it was given, so such a segment is absent from the dump rather than silently
      // half-exported. Pinned because it is the one gap enumeration leaves.
      const storage = new LocalFsStorageDriver(join(root, 'storage'));
      const registry = new LocalFsRegistryDriver(join(root, 'registry'));
      await bulkLoadCrbmGeneration(storage, { segment: 'reg', generation: 0 }, [1], { registry });
      await bulkLoadCrbmGeneration(storage, { segment: 'orphan', generation: 0 }, [1000]); // no registry

      const manifest = await main({ CR_EXPORT_ROOT: root, CR_EXPORT_OUT: out }, () => 0);
      expect(manifest.segments.map((s) => s.segment)).toEqual(['reg']);
      expect(manifest.failed).toEqual([]); // not a failure — it was never enumerated
      expect(await readdir(join(out, '_default'))).toEqual(['reg.roaring']);
    });

    it('fsSink.abort discards the .part (no file committed)', async () => {
      const sink = fsSink(out);
      const writer = await sink.open({ segment: 's' }, '.roaring');
      await writer.write(Buffer.from('partial'));
      await writer.abort?.();
      // Abort deletes the .part, renames nothing into place, and leaves no empty namespace directory.
      expect(await readdir(out)).toEqual([]);
    });
  });
});

describe('export-segments: the format and the sink', () => {
  it('an empty CR_EXPORT_FORMAT, an unset shell variable, is the default, as an empty namespace is', () => {
    expect(
      parseConfig({ CR_EXPORT_ROOT: '/r', CR_EXPORT_OUT: '/o', CR_EXPORT_FORMAT: '' }).format,
    ).toBe('roaring');
  });
});

describe('export-segments CLI: a namespace that differs from manifest.json only in case', () => {
  let root: string;
  let out: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'crbm-export-src-'));
    out = await mkdtemp(join(tmpdir(), 'crbm-export-out-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  });

  // The refusal ignores letter case on every filesystem: where case is ignored the variant would take the manifest's
  // path, and elsewhere the same dump would not be portable to such a filesystem.
  it('still writes the manifest as a file', async () => {
    const storage = new LocalFsStorageDriver(join(root, 'storage'));
    const registry = new LocalFsRegistryDriver(join(root, 'registry'));
    await bulkLoadCrbmGeneration(
      storage,
      { namespace: 'Manifest.json', segment: 'x', generation: 0 },
      [1],
      { registry },
    );
    await bulkLoadCrbmGeneration(
      storage,
      { namespace: 'ok', segment: 'good', generation: 0 },
      [9],
      { registry },
    );
    const manifest = await main({ CR_EXPORT_ROOT: root, CR_EXPORT_OUT: out }, () => 0);
    expect(manifest.segments.map((s) => s.segment)).toEqual(['good']);
    expect(manifest.failed.map((f) => f.segment)).toEqual(['x']);
    const written = JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8')) as {
      failed: unknown[];
    };
    expect(written.failed).toHaveLength(1);
  });
});

describe('export-segments CLI: output directory edge cases', () => {
  let root: string;
  let out: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'crbm-export-src-'));
    out = await mkdtemp(join(tmpdir(), 'crbm-export-out-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  });

  it('refuses an output directory that already holds a manifest.json directory, and removes nothing', async () => {
    const storage = new LocalFsStorageDriver(join(root, 'storage'));
    const registry = new LocalFsRegistryDriver(join(root, 'registry'));
    await bulkLoadCrbmGeneration(storage, { segment: 'a', generation: 0 }, [1], { registry });
    await mkdir(join(out, 'manifest.json'));
    await writeFile(join(out, 'manifest.json', 'keep'), 'mine');
    const run = main({ CR_EXPORT_ROOT: root, CR_EXPORT_OUT: out }, () => 0);
    await expect(run).rejects.toThrow(ValidationError);
    await expect(run).rejects.toThrow(/remove or rename it/);
    expect(await readFile(join(out, 'manifest.json', 'keep'), 'utf8')).toBe('mine');
    expect(await readdir(out)).toEqual(['manifest.json']); // nothing was exported
  });

  describe('the output directory itself', () => {
    const seed = async () => {
      const storage = new LocalFsStorageDriver(join(root, 'storage'));
      const registry = new LocalFsRegistryDriver(join(root, 'registry'));
      await bulkLoadCrbmGeneration(storage, { segment: 'a', generation: 0 }, [1, 2], { registry });
    };
    const run = (path: string) => main({ CR_EXPORT_ROOT: root, CR_EXPORT_OUT: path }, () => 0);

    /** A symlink to a directory holding someone else's manifest; `via` spells the path the export is given. */
    const throughLink = async (via: (link: string) => string) => {
      await seed();
      const target = await mkdtemp(join(tmpdir(), 'crbm-export-target-'));
      try {
        await writeFile(join(target, 'manifest.json'), 'someone else');
        const link = join(out, 'link');
        await symlink(target, link);
        await expect(run(via(link))).rejects.toThrow(
          /output directory is refused: it is a symbolic link/,
        );
        expect(await readdir(target)).toEqual(['manifest.json']);
        expect(await readFile(join(target, 'manifest.json'), 'utf8')).toBe('someone else');
      } finally {
        await rm(target, { recursive: true, force: true });
      }
    };

    it('refuses a symlink to a directory, writes nothing through it and removes nothing there', async () => {
      await throughLink((link) => link);
    });

    it('refuses a symlink written with a trailing slash', async () => {
      await throughLink((link) => `${link}/`);
    });

    it('refuses a symlink written with a trailing dot', async () => {
      await throughLink((link) => `${link}/.`);
    });

    it('refuses a dangling symlink', async () => {
      await seed();
      const link = join(out, 'dangling');
      await symlink(join(out, 'nowhere'), link);
      await expect(run(link)).rejects.toThrow(ValidationError);
      await expect(run(link)).rejects.toThrow(/symbolic link/);
    });

    it('refuses a path that is a file', async () => {
      await seed();
      const file = join(out, 'file');
      await writeFile(file, '');
      await expect(run(file)).rejects.toThrow(/output directory is refused: it is not a directory/);
    });

    it('accepts an existing directory open to group and others', async () => {
      await seed();
      const open = join(out, 'open');
      await mkdir(open);
      await chmod(open, 0o755);
      const manifest = await run(open);
      expect(manifest.totalSegments).toBe(1);
      expect(await readdir(open)).toEqual(['_default', 'manifest.json']);
    });

    it('accepts a path that does not exist, and an existing private directory twice', async () => {
      await seed();
      const fresh = join(out, 'fresh', 'dump');
      expect((await run(fresh)).totalSegments).toBe(1);
      expect(await readdir(fresh)).toEqual(['_default', 'manifest.json']);
      expect((await run(out)).totalSegments).toBe(1);
      expect((await run(out)).totalSegments).toBe(1);
    });

    it('fsSink on its own refuses a symlinked output directory and writes nothing through it', async () => {
      const target = await mkdtemp(join(tmpdir(), 'crbm-export-target-'));
      try {
        const link = join(out, 'link');
        await symlink(target, link);
        await expect(fsSink(link).open({ segment: 'a' }, '.roaring')).rejects.toThrow(
          /symbolic link/,
        );
        expect(await readdir(target)).toEqual([]);
      } finally {
        await rm(target, { recursive: true, force: true });
      }
    });
  });

  it('leaves no namespace directory behind when its only segment is destroyed after the listing', async () => {
    const storage = new LocalFsStorageDriver(join(root, 'storage'));
    const registry = new LocalFsRegistryDriver(join(root, 'registry'));
    await bulkLoadCrbmGeneration(storage, { namespace: 'gone', segment: 'a', generation: 0 }, [1], {
      registry,
    });
    await bulkLoadCrbmGeneration(storage, { namespace: 'ok', segment: 'b', generation: 0 }, [2], {
      registry,
    });
    // The listing names `gone/a` as live; the row is destroyed before the export reaches it, so a writer is opened
    // for it and then aborted.
    const racing = new Proxy(registry, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target) as unknown;
        if (prop !== 'list') {
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        }
        return async function* (namespace?: string) {
          const rows = [];
          for await (const r of target.list(namespace)) rows.push(r);
          const row = (await target.get({ namespace: 'gone', segment: 'a' }))!;
          await target.compareAndSwap({ namespace: 'gone', segment: 'a' }, row.token, {
            status: 'destroyed',
          });
          for (const r of rows) yield r;
        };
      },
    });
    const store = new CloudRoaring({
      storage: brandAsBackend({ storage, registry: racing }),
      retry: false,
      cache: { genTtlMs: 0 },
    });
    const manifest = await store.exportSegments(fsSink(out));
    expect(manifest.skipped).toEqual([{ segment: 'a', namespace: 'gone', reason: 'destroyed' }]);
    expect(await readdir(out)).toEqual(['ok']);
  });

  it('gives namespaces A and a their own directories', async () => {
    await writeFile(join(out, 'probe-a'), '');
    const insensitive = await readFile(join(out, 'PROBE-A')).then(
      () => true,
      () => false,
    );
    if (insensitive) return; // one directory on this filesystem, as for the store itself
    const storage = new LocalFsStorageDriver(join(root, 'storage'));
    const registry = new LocalFsRegistryDriver(join(root, 'registry'));
    await bulkLoadCrbmGeneration(storage, { namespace: 'A', segment: 's', generation: 0 }, [1], {
      registry,
    });
    await bulkLoadCrbmGeneration(storage, { namespace: 'a', segment: 's', generation: 0 }, [2], {
      registry,
    });
    await main({ CR_EXPORT_ROOT: root, CR_EXPORT_OUT: out }, () => 0);
    expect(roaringIds(await readFile(join(out, 'A', 's.roaring')))).toEqual([1]);
    expect(roaringIds(await readFile(join(out, 'a', 's.roaring')))).toEqual([2]);
  });
});
