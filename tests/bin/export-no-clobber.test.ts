import type { BigIntStats } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fsSink, main } from '@/bin/export-segments';
import { ValidationError } from '@/index';
import { LocalFsRegistryDriver } from '@/drivers/localfs/registry';
import { LocalFsStorageDriver } from '@/drivers/localfs/storage';
import { bulkLoadCrbmGeneration } from '../helpers/bulk-load';

// Switches the filesystem calls the sink makes to report what some platforms report: no usable inode, or a fault.
const stubs = vi.hoisted(() => ({
  zeroIno: false,
  statThrows: false,
  closeThrows: false,
  openHandles: 0,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const noIno = (st: BigIntStats): BigIntStats =>
    Object.create(st, { ino: { value: 0n } }) as BigIntStats;
  return {
    ...actual,
    lstat: async (path: string, opts?: { bigint?: boolean }) => {
      const st = await actual.lstat(path, opts as never);
      return stubs.zeroIno && opts?.bigint ? noIno(st as unknown as BigIntStats) : st;
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      stubs.openHandles++;
      return new Proxy(handle, {
        get(target, prop) {
          if (prop === 'stat') {
            return async (opts?: { bigint?: boolean }) => {
              if (stubs.statThrows) throw new Error('stat failed');
              const st = await target.stat(opts as never);
              return stubs.zeroIno && opts?.bigint ? noIno(st as unknown as BigIntStats) : st;
            };
          }
          if (prop === 'close') {
            return async () => {
              await target.close();
              stubs.openHandles--;
              if (stubs.closeThrows) throw new Error('close failed');
            };
          }
          const value = Reflect.get(target, prop) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
});

/**
 * Within one run the export tool never writes over a file: a second segment that lands on a file the run wrote
 * (a name the filesystem folds onto it) is recorded as failed and the first file stays as it was. A re-run still
 * overwrites an earlier run's files. Every refusal also leaves no temp file behind.
 */
describe('export-segments: a file is never written over', () => {
  let out: string;
  beforeEach(async () => {
    stubs.zeroIno = false;
    stubs.statThrows = false;
    stubs.closeThrows = false;
    stubs.openHandles = 0;
    out = await mkdtemp(join(tmpdir(), 'crbm-noclobber-'));
  });
  afterEach(async () => {
    await rm(out, { recursive: true, force: true });
  });

  const text = (s: string): Uint8Array => new TextEncoder().encode(s);
  const write = async (
    ref: { namespace?: string; segment: string },
    data: string,
    sink = fsSink(out),
  ): Promise<void> => {
    const writer = await sink.open(ref, '.ndjson');
    await writer.write(text(data));
    await writer.close();
  };

  /** Skips a case-folding test on a case-sensitive filesystem, or fails it where CI says the filesystem must fold case. */
  const skipUnlessExpectedToFold = (ctx: { skip: () => never }): never => {
    if (process.env.CB_EXPECT_CASE_INSENSITIVE === '1') {
      throw new Error(
        'CB_EXPECT_CASE_INSENSITIVE=1 but this temp root keeps letter case apart: the case-folding tests would not run',
      );
    }
    return ctx.skip();
  };

  /** Whether `out` folds letter case, measured the way the tool meets it: two names, one file. */
  const foldsCase = async (): Promise<boolean> => {
    const probe = await mkdtemp(join(tmpdir(), 'crbm-fold-'));
    try {
      await writeFile(join(probe, 'Aa'), 'x');
      return (
        (await readdir(probe)).length === 1 &&
        (await readFile(join(probe, 'aA'), 'utf8').then(
          () => true,
          () => false,
        ))
      );
    } finally {
      await rm(probe, { recursive: true, force: true });
    }
  };

  const noTemps = async (dir: string): Promise<void> => {
    expect((await readdir(dir)).filter((f) => f.endsWith('.part'))).toEqual([]);
  };

  it('refuses a second segment that lands on a file this run wrote, on every filesystem', async () => {
    const sink = fsSink(out);
    await write({ segment: 'seg' }, 'A\n', sink);
    await expect(write({ segment: 'seg' }, 'B\n', sink)).rejects.toBeInstanceOf(ValidationError);
    await expect(write({ segment: 'seg' }, 'B\n', sink)).rejects.toThrow(
      /another segment of this run/,
    );
    expect(await readFile(join(out, '_default', 'seg.ndjson'), 'utf8')).toBe('A\n');
    expect(await readdir(join(out, '_default'))).toEqual(['seg.ndjson']);
  });

  it('refuses the second of two segments committed at once, and keeps the first intact', async () => {
    const sink = fsSink(out);
    const first = await sink.open({ segment: 'seg' }, '.ndjson');
    const second = await sink.open({ segment: 'seg' }, '.ndjson');
    await first.write(text('A\n'));
    await second.write(text('B\n'));
    const settled = await Promise.allSettled([first.close(), second.close()]);
    // Which close reaches the commit queue first is a race: exactly one wins, and the file holds the winner's data.
    const statuses = settled.map((r) => r.status);
    expect(statuses.filter((s) => s === 'fulfilled')).toHaveLength(1);
    expect(statuses.filter((s) => s === 'rejected')).toHaveLength(1);
    const winner = statuses[0] === 'fulfilled' ? 'A\n' : 'B\n';
    expect(await readFile(join(out, '_default', 'seg.ndjson'), 'utf8')).toBe(winner);
    expect(await readdir(join(out, '_default'))).toEqual(['seg.ndjson']);
    await noTemps(join(out, '_default'));
  });

  it('overwrites a file an earlier run left, as documented', async () => {
    await write({ segment: 'seg' }, 'old\n');
    await write({ segment: 'seg' }, 'new\n'); // a new sink is a new run
    expect(await readFile(join(out, '_default', 'seg.ndjson'), 'utf8')).toBe('new\n');
    await noTemps(join(out, '_default'));
  });

  describe('where the platform gives no inode', () => {
    beforeEach(() => {
      stubs.zeroIno = true;
    });

    it('still overwrites a file an earlier run left', async () => {
      await write({ segment: 'seg' }, 'old\n');
      await write({ segment: 'seg' }, 'new\n');
      expect(await readFile(join(out, '_default', 'seg.ndjson'), 'utf8')).toBe('new\n');
      await noTemps(join(out, '_default'));
    });

    it('refuses a second segment of the run at one name, comparing names', async () => {
      const sink = fsSink(out);
      await write({ segment: 'seg' }, 'A\n', sink);
      await expect(write({ segment: 'seg' }, 'B\n', sink)).rejects.toBeInstanceOf(ValidationError);
      expect(await readFile(join(out, '_default', 'seg.ndjson'), 'utf8')).toBe('A\n');
      await noTemps(join(out, '_default'));
    });

    it('refuses names that differ only by letter case, even on a filesystem that keeps case', async () => {
      const sink = fsSink(out);
      await write({ segment: 'TenantA' }, 'A\n', sink);
      await expect(write({ segment: 'tenanta' }, 'B\n', sink)).rejects.toBeInstanceOf(
        ValidationError,
      );
      await write({ segment: 'other' }, 'C\n', sink); // a distinct name is not refused
      expect(await readFile(join(out, '_default', 'TenantA.ndjson'), 'utf8')).toBe('A\n');
      await noTemps(join(out, '_default'));
    });

    it('does not hold a refused segment against a later one', async () => {
      const sink = fsSink(out);
      await write({ segment: 'seg' }, 'A\n', sink);
      await expect(write({ segment: 'SEG' }, 'B\n', sink)).rejects.toBeInstanceOf(ValidationError);
      await expect(write({ segment: 'seg' }, 'C\n', sink)).rejects.toBeInstanceOf(ValidationError);
      expect(await readFile(join(out, '_default', 'seg.ndjson'), 'utf8')).toBe('A\n');
    });
  });

  it('leaves no temp file and no open handle when the stat of a new segment fails', async () => {
    stubs.statThrows = true;
    await expect(fsSink(out).open({ segment: 'seg' }, '.ndjson')).rejects.toThrow('stat failed');
    expect(await readdir(join(out, '_default'))).toEqual([]);
    expect(stubs.openHandles).toBe(0);
  });

  it('commits a new file and leaves no temp', async () => {
    await write({ segment: 'seg' }, 'A\n');
    await noTemps(join(out, '_default'));
  });

  it('refuses a segment whose name differs only by case on a filesystem that ignores case', async (ctx) => {
    if (!(await foldsCase())) {
      skipUnlessExpectedToFold(ctx); // this filesystem keeps TenantA and tenanta apart, so there is no collision to refuse
    }
    const sink = fsSink(out);
    await write({ segment: 'TenantA' }, 'A\n', sink);
    await expect(write({ segment: 'tenanta' }, 'B\n', sink)).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await readFile(join(out, '_default', 'TenantA.ndjson'), 'utf8')).toBe('A\n');
    expect(await readdir(join(out, '_default'))).toEqual(['TenantA.ndjson']);
  });

  it("refuses a namespace whose folder is another namespace's on a filesystem that ignores case", async (ctx) => {
    if (!(await foldsCase())) {
      skipUnlessExpectedToFold(ctx); // two folders, not one, here
    }
    const sink = fsSink(out);
    await write({ namespace: 'Acme', segment: 's' }, 'A\n', sink);
    await expect(write({ namespace: 'acme', segment: 's' }, 'B\n', sink)).rejects.toThrow(
      /another namespace's folder/,
    );
    expect(await readdir(out)).toEqual(['Acme']);
    expect(await readFile(join(out, 'Acme', 's.ndjson'), 'utf8')).toBe('A\n');
    // The namespace that made the folder still writes into it.
    await write({ namespace: 'Acme', segment: 't' }, 'C\n', sink);
    expect((await readdir(join(out, 'Acme'))).sort()).toEqual(['s.ndjson', 't.ndjson']);
  });

  it("still refuses a namespace whose folder is another's after an aborted segment removed an empty folder", async (ctx) => {
    if (!(await foldsCase())) {
      skipUnlessExpectedToFold(ctx); // two folders, not one, here
    }
    const sink = fsSink(out);
    const first = await sink.open({ namespace: 'Acme', segment: 's' }, '.ndjson');
    await first.abort?.(); // the empty folder Acme goes, and with it the run's claim to the name
    await write({ namespace: 'acme', segment: 's' }, 'A\n', sink); // the filesystem now holds `acme`
    await expect(write({ namespace: 'Acme', segment: 't' }, 'B\n', sink)).rejects.toThrow(
      /another namespace's folder/,
    );
    expect(await readdir(out)).toEqual(['acme']);
    expect(await readdir(join(out, 'acme'))).toEqual(['s.ndjson']);
  });

  it('leaves no temp file when closing the temp file throws', async () => {
    const sink = fsSink(out);
    const writer = await sink.open({ segment: 'seg' }, '.ndjson');
    await writer.write(text('A\n'));
    stubs.closeThrows = true;
    await expect(writer.close()).rejects.toThrow('close failed');
    stubs.closeThrows = false;
    expect(await readdir(join(out, '_default'))).toEqual([]);
    expect(stubs.openHandles).toBe(0);
  });

  it('keeps a folder an earlier run made under exactly this name usable', async () => {
    await mkdir(join(out, 'Acme'), { mode: 0o700 });
    await write({ namespace: 'Acme', segment: 's' }, 'A\n');
    expect(await readdir(join(out, 'Acme'))).toEqual(['s.ndjson']);
  });

  describe('through the command', () => {
    let root: string;
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'crbm-noclobber-src-'));
      const storage = new LocalFsStorageDriver(join(root, 'storage'));
      const registry = new LocalFsRegistryDriver(join(root, 'registry'));
      await bulkLoadCrbmGeneration(storage, { segment: 'a', generation: 0 }, [1, 2], { registry });
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it('re-exports over an earlier run through the command, with nothing failed and no temp left', async () => {
      const env = { CR_EXPORT_ROOT: root, CR_EXPORT_OUT: out, CR_EXPORT_FORMAT: 'ndjson' };
      await main(env, () => 0);
      const again = await main(env, () => 0);
      expect(again.failed).toEqual([]);
      expect(again.segments).toHaveLength(1);
      expect(await readFile(join(out, '_default', 'a.ndjson'), 'utf8')).toBe('1\n2\n');
      await noTemps(join(out, '_default'));
    });

    it('records the second of two colliding segments in failed and leaves the first file as written', async (ctx) => {
      // The store being exported must hold both names, which a filesystem that ignores letter case cannot. The export
      // then folds the names itself, where the stub gives no inode.
      if (await foldsCase()) ctx.skip();
      stubs.zeroIno = true;
      const storage = new LocalFsStorageDriver(join(root, 'storage'));
      const registry = new LocalFsRegistryDriver(join(root, 'registry'));
      await bulkLoadCrbmGeneration(storage, { segment: 'TenantA', generation: 0 }, [1], {
        registry,
      });
      await bulkLoadCrbmGeneration(storage, { segment: 'tenanta', generation: 0 }, [2], {
        registry,
      });
      const manifest = await main(
        { CR_EXPORT_ROOT: root, CR_EXPORT_OUT: out, CR_EXPORT_FORMAT: 'ndjson' },
        () => 0,
      );
      expect(manifest.failed).toHaveLength(1);
      expect(manifest.failed[0]?.error).toMatch(/another segment of this run/);
      expect(manifest.segments).toHaveLength(2); // the seeded `a` and the winner of the pair
      const files = (await readdir(join(out, '_default'))).filter((f) => f !== 'a.ndjson');
      expect(files).toHaveLength(1);
      await noTemps(join(out, '_default'));
      const written = await readFile(join(out, '_default', files[0] as string), 'utf8');
      expect(['1\n', '2\n']).toContain(written);
    });
  });
});
