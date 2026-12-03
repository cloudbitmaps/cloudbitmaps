import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// `pnpm site:replay:check` holds the worked example on site/architecture.html to bench/scale-results.json, and reads the reader's tail size from the
// format source. Each case plants a defect in a copy of the files the script reads and expects it to fail; the
// unmodified copy must pass. The script resolves its root from its own location, so the copy carries the script too.
// The page's full record was removed on the maintainer's decision (its figures are held in the repository docs), so the
// cases that planted defects in the record's replay items and provenance line are gone with it.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const FORMAT = 'packages/core/src/core/crbm/format.ts';
const FILES = [
  'scripts/site-replay.cjs',
  'bench/scale-results.json',
  'bench/lib/remove-all.cjs',
  'bench/lib/tail-bytes.cjs',
  'site/architecture.html',
  'packages/core/src/core/bit-route.ts',
  FORMAT,
];
const dirs: string[] = [];

function copy(): string {
  const dir = mkdtempSync(join(tmpdir(), 'site-replay-'));
  dirs.push(dir);
  for (const f of FILES) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    cpSync(join(ROOT, f), join(dir, f));
  }
  return dir;
}

function check(dir: string): { status: number | null; err: string } {
  const r = spawnSync(process.execPath, [join(dir, 'scripts/site-replay.cjs'), '--check'], {
    encoding: 'utf8',
  });
  return { status: r.status, err: r.stderr };
}

function edit(
  dir: string,
  file: string,
  from: string | RegExp,
  to: string | ((m: string) => string),
): void {
  const p = join(dir, file);
  const before = readFileSync(p, 'utf8');
  const after = typeof to === 'string' ? before.replace(from, () => to) : before.replace(from, to);
  expect(after).not.toBe(before); // the mutation must land
  writeFileSync(p, after);
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('site:replay:check', () => {
  it('passes on the committed files', () => {
    expect(check(copy()).status).toBe(0);
  });

  it('fails when the stepper cannot be found', () => {
    const noStepper = copy();
    edit(noStepper, 'site/architecture.html', '<section id="hw-example"', '<section id="other"');
    const a = check(noStepper);
    expect(a.status).toBe(1);
    expect(a.err).toContain('no <section id="hw-example">');
  });

  it("fails when a figure in the stepper is not the benchmark's", () => {
    const d = copy();
    edit(d, 'site/architecture.html', /(<section id="hw-example"[\s\S]*?)2,000/, (m) =>
      m.replace(/2,000$/, '2,001'),
    );
    const r = check(d);
    expect(r.status).toBe(1);
    expect(r.err).toContain('states 2,001 in the worked example');
  });

  for (const [name, from, to, message] of [
    [
      'chunks a list holds',
      'data-chunks-per-list="2000"',
      'data-chunks-per-list="2100"',
      'data-chunks-per-list="2100"',
    ],
    [
      'shared chunks',
      'data-shared-chunks="100"',
      'data-shared-chunks="110"',
      'data-shared-chunks="110"',
    ],
    [
      'chunks a square stands for',
      'data-chunks-per-square="50"',
      'data-chunks-per-square="30"',
      'must be a whole number',
    ],
  ] as const) {
    it(`fails when the stepper states another count of ${name}`, () => {
      const d = copy();
      edit(d, 'site/architecture.html', from, to);
      const r = check(d);
      expect(r.status).toBe(1);
      expect(r.err).toContain(message);
    });
  }

  it("fails when the stepper's drawing has a square too many, or one lit too few", () => {
    const square = /<span style="aspect-ratio: 1;[^"{]*"><\/span>/;
    const extra = copy();
    edit(extra, 'site/architecture.html', square, (m) => m + m);
    const a = check(extra);
    expect(a.status).toBe(1);
    expect(a.err).toContain('the stepper draws 81 squares');
    const dim = copy();
    edit(
      dim,
      'site/architecture.html',
      /background: var\(--chunk\); box-shadow: 0 0 10px rgba\(23,111,255,\.5\)/,
      'background: var(--cell); opacity: 0.3',
    );
    const b = check(dim);
    expect(b.status).toBe(1);
    expect(b.err).toContain('the stepper lights 3 squares');
  });

  it('reads the tail size from the format source, and accepts an equal restatement', () => {
    const d = copy();
    edit(d, FORMAT, '256 * 1024', '262144');
    expect(check(d).status).toBe(0);
  });

  for (const [name, to] of [
    ['zero', '0'],
    ['not an integer product', '1.5 * 1024'],
  ] as const) {
    it(`fails loudly, naming the file, when the tail constant is ${name}`, () => {
      const d = copy();
      edit(d, FORMAT, '256 * 1024', to);
      const r = check(d);
      expect(r.status).toBe(1);
      expect(r.err).toContain(
        name === 'zero' ? 'is 0, not a positive integer' : 'DEFAULT_TAIL_BYTES is not declared',
      );
      expect(r.err).toContain(FORMAT);
    });
  }

  it('fails loudly, naming the file, when the tail constant is gone', () => {
    const d = copy();
    edit(d, FORMAT, 'DEFAULT_TAIL_BYTES =', 'DEFAULT_TAIL =');
    const r = check(d);
    expect(r.status).toBe(1);
    expect(r.err).toContain('DEFAULT_TAIL_BYTES is not declared');
    expect(r.err).toContain(FORMAT);
  });
});
