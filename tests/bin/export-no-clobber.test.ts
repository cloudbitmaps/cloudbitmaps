import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fsSink, main } from '@/bin/export-segments';
import { ValidationError } from '@/index';
import { LocalFsRegistryDriver } from '@/drivers/localfs/registry';
import { LocalFsStorageDriver } from '@/drivers/localfs/storage';
import { bulkLoadCrbmGeneration } from '../helpers/bulk-load';

/**
 * Within one run the export tool never writes over a file: a second segment that lands on a file the run wrote
 * (a name the filesystem folds onto it) is recorded as failed and the first file stays as it was. A re-run still
 * overwrites an earlier run's files. Every refusal also leaves no temp file behind.
 */
describe('export-segments: a file is never written over', () => {
  let out: string;
  beforeEach(async () => {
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
    expect(settled.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(await readFile(join(out, '_default', 'seg.ndjson'), 'utf8')).toBe('A\n');
    await noTemps(join(out, '_default'));
  });

  it('overwrites a file an earlier run left, as documented', async () => {
    await write({ segment: 'seg' }, 'old\n');
    await write({ segment: 'seg' }, 'new\n'); // a new sink is a new run
    expect(await readFile(join(out, '_default', 'seg.ndjson'), 'utf8')).toBe('new\n');
    await noTemps(join(out, '_default'));
  });

  it('commits a new file and leaves no temp', async () => {
    await write({ segment: 'seg' }, 'A\n');
    await noTemps(join(out, '_default'));
  });

  it('refuses a segment whose name differs only by case on a filesystem that ignores case', async (ctx) => {
    if (!(await foldsCase())) {
      ctx.skip(); // this filesystem keeps TenantA and tenanta apart, so there is no collision to refuse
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
      ctx.skip(); // two folders, not one, here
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
  });
});
