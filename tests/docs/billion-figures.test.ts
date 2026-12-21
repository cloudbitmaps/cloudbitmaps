import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The benchmarks page prints the figures of the local one-billion-id run, the S3 suite's memory floor is built from its
 * process peak, and the roadmap and the production guide quote it. All of them are the figures in the committed record
 * `bench/billion-local-2026-12-06-eeaa7.json`, which the harness wrote and nobody edits. Nothing here recomputes a
 * measurement: this holds each printed figure to the record, so a cell retyped by hand, or a record replaced and not the
 * page, fails here. Grouped strings in the record are read through the writer's `readCount`.
 *
 * KNOWN LIMIT. Sentences are held by the figures they quote, not by their wording.
 */
const ROOT = join(__dirname, '..', '..');
const RUN = '2026-12-06-eeaa7';
const require_ = createRequire(import.meta.url);
const { readCount } = require_(join(ROOT, 'bench/lib/billion-record.cjs'));
const stages = require_(join(ROOT, 'bench/lib/calibrate-billion-stages.cjs'));
const large = require_(join(ROOT, 'bench/lib/calibrate-large-stages.cjs'));

interface Latency {
  p50ms: number;
  p95ms: number;
}
interface Shape {
  shape: string;
  chunks: number;
  expected: { count: number | string; hi: number | string; lo: number | string };
  phases: {
    load: { loads: { ms: number; idsPerSec: number }[]; objectBytes: (number | string)[] };
    intersect: { latency: Latency };
    intersectCount: { latency: Latency };
  };
  measured: { name: string; loopBlockMaxMs: number; rssPeakMiB: number }[];
  peak: { processPeakMiB: number };
}
interface Record_ {
  rounds: number;
  idsPerSegment: number;
  shapes: Shape[];
  thresholds: { budgetMs: number };
  machineAtStart: { load1: number; memoryFreePct: number };
  machineAtEnd: { load1: number; memoryFreePct: number };
  wallMs: number;
}
const read = (...rel: string[]): string => readFileSync(join(ROOT, ...rel), 'utf8');
const record = JSON.parse(read('bench', `billion-local-${RUN}.json`)) as Record_;
const shapes = Object.fromEntries(record.shapes.map((s) => [s.shape, s]));
const n = (v: number | string): number => readCount(v);

const sectionOf = (text: string): string => {
  const start = text.indexOf('## One billion ids per segment, local run');
  if (start < 0) return '';
  const end = text.indexOf('\n## ', start + 1);
  return text.slice(start, end < 0 ? undefined : end);
};
const section = sectionOf(read('docs', 'benchmarks.md'));

/** The rows of the table whose header row starts with `header`, each as its trimmed cells. */
const tableAfter = (text: string, header: string): string[][] => {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.startsWith(header));
  if (at < 0) return [];
  const rows: string[][] = [];
  for (let i = at + 2; i < lines.length && lines[i]!.startsWith('|'); i++) {
    rows.push(
      lines[i]!.split('|')
        .slice(1, -1)
        .map((c) => c.trim()),
    );
  }
  return rows;
};
const fmt = (x: number, digits = 0): string =>
  x.toLocaleString('en-US', { maximumFractionDigits: digits });
/** A block's cell: one decimal place, and a plain 0 for no block at all. */
const blockCell = (ms: number): string =>
  ms === 0
    ? '0'
    : ms.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const seconds = (ms: number): string => (ms / 1000).toFixed(1);
const million = (x: number): string => (x / 1e6).toFixed(2);
const side = (xs: string[]): string => (xs[0] === xs[1] ? xs[0]! : `${xs[0]} and ${xs[1]}`);
const block = (s: Shape, phase: string): number =>
  s.measured.find((m) => m.name === phase)!.loopBlockMaxMs;
const loadPeak = (s: Shape): number => s.measured.find((m) => m.name === 'load')!.rssPeakMiB;

describe('the one-billion-id figures are the committed record', () => {
  it('is the run the page names, at a billion ids, and the section exists', () => {
    expect(record.idsPerSegment).toBe(1_000_000_000);
    expect(record.rounds).toBe(20);
    expect(record.shapes.map((s) => s.shape)).toEqual(['wide', 'dense', 'run']);
    expect(section).toContain(`local run \`${RUN}\``);
    expect(section).toContain(`bench/billion-local-${RUN}.json`);
  });

  it('prints each shape’s chunks, intersection, object bytes, load, load ids a second and process peak', () => {
    const rows = tableAfter(section, '| Shape | Chunks (both sides together) |');
    expect(rows.map((r) => r[0]!.split(':')[0])).toEqual(['wide', 'dense', 'run']);
    for (const row of rows) {
      const s = shapes[row[0]!.split(':')[0]!]!;
      const loads = s.phases.load.loads;
      const bytes = s.phases.load.objectBytes.map((b) => fmt(n(b)));
      expect(row.slice(1), s.shape).toEqual([
        fmt(s.chunks),
        fmt(n(s.expected.count)),
        side(bytes),
        `${seconds(loads[0]!.ms)} s and ${seconds(loads[1]!.ms)} s`,
        `${million(loads[0]!.idsPerSec)} and ${million(loads[1]!.idsPerSec)} million`,
        `${s.peak.processPeakMiB} MiB`,
      ]);
    }
  });

  it('prints each shape’s cold p50 and p95', () => {
    const rows = tableAfter(section, '| Shape | `intersect` p50 |');
    expect(rows.map((r) => r[0])).toEqual(['wide', 'dense', 'run']);
    for (const row of rows) {
      const s = shapes[row[0]!]!;
      const { intersect: i, intersectCount: c } = s.phases;
      expect(row.slice(1), s.shape).toEqual(
        [i.latency.p50ms, i.latency.p95ms, c.latency.p50ms, c.latency.p95ms].map(
          (ms) => `${fmt(ms)} ms`,
        ),
      );
    }
  });

  it('prints each shape’s longest event-loop block of each phase', () => {
    const rows = tableAfter(section, '| Shape | setup |');
    expect(rows.map((r) => r[0])).toEqual(['wide', 'dense', 'run']);
    for (const row of rows) {
      const s = shapes[row[0]!]!;
      expect(row.slice(1), s.shape).toEqual(
        ['setup', 'load', 'pointReads', 'intersect', 'intersectCount'].map(
          (p) => `${blockCell(block(s, p))} ms`,
        ),
      );
    }
  });

  it('prints the run’s wall time, budget, machine load and the load peaks the prose quotes', () => {
    expect(section).toContain(`derived: ${fmt(record.wallMs)} ms`);
    expect(section).toContain(`${(record.wallMs / 60_000).toFixed(1)} minutes`);
    expect(section).toContain(`${fmt(record.thresholds.budgetMs)} ms`);
    expect(section).toContain(
      `load was ${record.machineAtStart.load1.toFixed(1)} at the start and ${record.machineAtEnd.load1.toFixed(1)} at the end, with ${record.machineAtStart.memoryFreePct} and ${record.machineAtEnd.memoryFreePct} % of its memory free`,
    );
    const peaks = ['wide', 'dense', 'run'].map((k) => loadPeak(shapes[k]!).toFixed(1));
    expect(section).toContain(`${peaks[0]}, ${peaks[1]} and ${peaks[2]} MiB for the three shapes`);
    const d = shapes['dense']!;
    expect(section).toContain(`${(block(d, 'intersect') / 1000).toFixed(2)} s at once`);
    expect(section).toContain(`(${fmt(block(d, 'intersect'), 1)} ms)`);
    expect(section).toContain(`${fmt(n(d.expected.count))} ids`);
    expect(section).toContain(
      `the wide shape's longest block was ${(block(shapes['wide']!, 'intersect') / 1000).toFixed(2)} s`,
    );
  });
});

describe('the S3 suite’s floor follows from the record’s process peak', () => {
  const peak = Math.max(...record.shapes.map((s) => s.peak.processPeakMiB));
  const floor = Math.max(large.LARGE_MIN_MEMORY_MB, Math.ceil(1.25 * (peak + 16 + 128 + 100)));

  it('has a process peak that is the record’s largest, and a floor derived from it', () => {
    expect(stages.BILLION_PROCESS_PEAK_MB).toBe(peak);
    expect(stages.billionMemoryFloorMB()).toBe(floor);
    expect(floor).toBeGreaterThanOrEqual(large.LARGE_MIN_MEMORY_MB);
  });

  it('is the figure the harness comment, the bench README and the page quote', () => {
    const arithmetic = `1.25 x (${peak} + 16 + 128 + 100) = ${(1.25 * (peak + 244)).toFixed(2).replace(/(\d)(?=(\d{3})\.)/, '$1,')}`;
    const readme = read('bench', 'README.md');
    expect(readme).toContain(`**${fmt(floor)} MiB**`);
    expect(readme).toContain(arithmetic);
    expect(readme).toContain(`${fmt(floor)} MiB floor`);
    expect(readme).not.toContain('1,024 MiB');
    expect(readme).toContain(`${fmt(block(shapes['dense']!, 'intersect'), 1)} ms`);
    const comment = read('bench', 'lib', 'calibrate-billion-stages.cjs');
    for (const s of record.shapes) expect(comment).toContain(`${s.peak.processPeakMiB}`);
    expect(comment).toContain(`so ${fmt(floor)} MiB`);
    expect(section).toContain(`${peak} MiB peak`);
  });
});

describe('the roadmap and the production guide quote the record', () => {
  const dense = shapes['dense']!;
  const wide = shapes['wide']!;

  it('names the peak and the run in the roadmap’s scale row', () => {
    const roadmap = read('docs', 'ROADMAP.md');
    const row = roadmap.split('\n').find((l) => l.startsWith('| **Scale**'))!;
    expect(row).toContain(`run \`${RUN}\``);
    expect(row).toContain(
      `a process peak of ${Math.max(...record.shapes.map((s) => s.peak.processPeakMiB))} MiB at most`,
    );
    expect(row).toContain(
      `the sorted load with a process peak of ${Math.max(...record.shapes.map(loadPeak)).toFixed(1)} MiB at most`,
    );
  });

  it('gives the production guide’s combine figures from the record', () => {
    const text = read('docs', 'guide', 'production.md').replace(/\s+/g, ' ');
    const at = text.indexOf('**A combine at one billion ids per segment**');
    expect(at).toBeGreaterThan(0);
    const paragraph = text.slice(at, text.indexOf('Yielding is on by default', at));
    const countBlocks = record.shapes.map((s) => block(s, 'intersectCount'));
    const secs = (ms: number, d: number): string => (ms / 1000).toFixed(d);
    expect(paragraph).toContain(`#one-billion-ids-per-segment-local-run-${RUN}`);
    expect(paragraph).toContain(`${fmt(n(dense.expected.count))} ids`);
    expect(paragraph).toContain(`${secs(dense.phases.intersect.latency.p50ms, 1)} s at the median`);
    expect(paragraph).toContain(`${secs(dense.phases.intersectCount.latency.p50ms, 2)} s`);
    expect(paragraph).toContain(`**${secs(block(dense, 'intersect'), 2)} s**`);
    expect(paragraph).toContain(
      `${secs(block(wide, 'intersect'), 2)} s for a result of ${fmt(n(wide.expected.count))} ids`,
    );
    expect(paragraph).toContain(`${secs(Math.max(...countBlocks), 2)} s at most for`);
  });
});
