import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The billion suite's published figures on S3 are held to the evidence files under `bench/calibration/billion/`. Nothing
 * here measures: it holds the prose to the files, so a figure retyped by hand, or a newer run committed without the page,
 * fails here. The checksums are read through `parseSum`, the one reader, and each is held to what the shape's own
 * arithmetic gives at the ids the file records.
 *
 * WHICH RUN IS WHICH. The latest run is the newest by `startedAt`. The benchmarks page has one section headed
 * `## One billion ids per segment, S3 run `<run id>`` for the latest run; an earlier run keeps its row in the billion README.
 *
 * HELD, each against the run it names:
 *  - the evidence: each shape's three checksums are the arithmetic's, as grouped strings;
 *  - docs/benchmarks.md, the section of the latest run: the run id, date, version, harness, Node, floor, both verbs'
 *    median and 99th percentile, median GET-class and bytes read in one row of a table for each shape, the point reads, the
 *    requests of each stage and of the whole run, the bill and the projected bound, the load's requests and rates, the two
 *    discarded samples, and the process high-water marks;
 *  - docs/guide/faq.md, docs/ROADMAP.md, bench/calibration/billion/README.md and CHANGELOG.md: the figures each quotes.
 * What a later run must update is in bench/calibration/billion/README.md, "A later run". Numbers are matched whole: no
 * digit, comma or point beside them, so 118.80 does not satisfy 18.80.
 *
 * KNOWN LIMITS. It reads figures, not the sentences around them: the prose about causes and about what was not measured
 * is not held. A figure kept beside a unit this file does not list is not seen.
 */
const ROOT = join(__dirname, '..', '..');
const DIR = join(ROOT, 'bench', 'calibration', 'billion');
const require_ = createRequire(import.meta.url);
const { parseSum } = require_(join(ROOT, 'bench/lib/calibrate-guards.cjs')) as {
  parseSum: (text: unknown, what?: string) => number;
};
const { planShape } = require_(join(ROOT, 'bench/lib/billion-shapes.cjs')) as {
  planShape: (kind: string, ids: number) => { expected: { count: number; hi: number; lo: number } };
};

interface Verb {
  shape: string;
  p50ms: number;
  p99ms: number;
  medianGets: number;
  bytesReadPerCall: number;
  objectBytes: number;
  exact: boolean;
  n: number;
}
interface Point {
  shape: string;
  count: { p50ms: number; p99ms: number; medianGets: number };
  has: { p50ms: number; p99ms: number; medianGets: number };
}
interface Requests {
  put: number;
  get: number;
}
interface Evidence {
  runId: string;
  startedAt: string;
  partial: boolean;
  measured: { packageVersion: string; harness: string; node: string };
  network: { rttFloorMs: number };
  projected: Requests;
  elapsedMs: number;
  discards: { count: number; perRun: number; perStage: number };
  cost: { totalUSD: number; ops: { put: number; get: number; bytesDown: number } };
  workload: {
    shapes: {
      kind: string;
      ids: number;
      loadPuts: number;
      expected: { count: number; hi: unknown; lo: unknown };
    }[];
  };
  phases: {
    billionLoad: {
      peakRssMB: number;
      requests: Requests & { bytesUp: number };
      multipart: { medianIdsPerSec: number };
      singlePart: { medianIdsPerSec: number };
    };
    billionIntersect: {
      peakRssMB: number;
      requests: Requests;
      shapes: Verb[];
      discarded: { sample: number; failedAfterMs: number; requests: Requests }[];
    };
    billionCount: { peakRssMB: number; requests: Requests; shapes: Verb[] };
    billionPoint: { peakRssMB: number; requests: Requests; shapes: Point[] };
  };
}

const files = readdirSync(DIR).filter((f) => /^\d{4}-\d{2}-\d{2}-[0-9a-f]+\.json$/.test(f));
const runs = files
  .map((f) => JSON.parse(readFileSync(join(DIR, f), 'utf8')) as Evidence)
  .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
const latest = runs[runs.length - 1]!;
const fmt = (n: number): string => Math.round(n).toLocaleString('en-US');
const ms = (n: number): string =>
  n.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const flat = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8').replace(/\s+/g, ' ');
const esc = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether `text` holds `phrase` with no digit, comma or point running on from a number at either end. */
function holds(text: string, phrase: string): boolean {
  const lead = /^\d/.test(phrase) ? '(?<![\\d.,])' : '';
  const tail = /\d$/.test(phrase) ? '(?!\\d|[.,]\\d)' : '';
  return new RegExp(lead + esc(phrase) + tail).test(text);
}
const lacking = (text: string, phrases: string[]): string[] =>
  phrases.filter((f) => !holds(text, f));

const sectionOf = (text: string, run: string): string => {
  const start = text.indexOf(`## One billion ids per segment, S3 run \`${run}\``);
  if (start < 0) return '';
  const end = text.indexOf('\n## ', start + 1);
  return text.slice(start, end < 0 ? undefined : end);
};
const rowsAfter = (text: string, header: string): string[][] => {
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
const pair = (a: number, b: number): string => `${ms(a)} / ${ms(b)}`;

const e = latest;
const intersect = e.phases.billionIntersect;
const count = e.phases.billionCount;
const point = e.phases.billionPoint;
const load = e.phases.billionLoad;
const day = e.startedAt.slice(0, 10);
const section = sectionOf(readFileSync(join(ROOT, 'docs', 'benchmarks.md'), 'utf8'), e.runId);

describe('the evidence', () => {
  it('is a finished run of a billion ids a segment in three shapes, every kept read exact', () => {
    expect(files.length).toBeGreaterThan(0);
    expect(e.partial).toBe(false);
    expect(e.workload.shapes.map((s) => s.kind)).toEqual(['wide', 'dense', 'run']);
    for (const s of e.workload.shapes) expect(s.ids).toBe(1_000_000_000);
    for (const v of [...intersect.shapes, ...count.shapes]) {
      expect(v.exact, v.shape).toBe(true);
      expect(v.n, v.shape).toBe(20);
    }
  });

  it('holds each shape’s count and both checksums as the shape’s own arithmetic gives them, grouped', () => {
    for (const s of e.workload.shapes) {
      const want = planShape(s.kind, s.ids).expected;
      expect(s.expected.count, s.kind).toBe(want.count);
      expect(parseSum(s.expected.hi, `${s.kind} hi`), s.kind).toBe(want.hi);
      expect(parseSum(s.expected.lo, `${s.kind} lo`), s.kind).toBe(want.lo);
    }
  });
});

describe('the benchmarks page’s section of the latest run', () => {
  it('exists and names the run, its date, versions, floor and harness', () => {
    expect(section).not.toBe('');
    expect(
      lacking(section, [
        e.runId,
        day,
        `\`${e.measured.packageVersion}\``,
        `\`${e.measured.harness}\``,
        e.measured.node,
        `${e.network.rttFloorMs.toFixed(2)} ms`,
        `bench/calibration/billion/${e.runId}.json`,
        `${(e.elapsedMs / 60000).toFixed(1)} minutes`,
        fmt(e.elapsedMs),
      ]),
    ).toEqual([]);
  });

  it('prints each shape’s latency, median GET-class and bytes read in one row', () => {
    const rows = rowsAfter(section, '| shape | `intersect` p50 / p99 |');
    expect(rows.map((r) => r[0])).toEqual(['`wide`', '`dense`', '`run`']);
    for (const row of rows) {
      const name = row[0]!.replaceAll('`', '');
      const a = intersect.shapes.find((v) => v.shape === name)!;
      const b = count.shapes.find((v) => v.shape === name)!;
      expect(a.medianGets, name).toBe(b.medianGets);
      expect(row.slice(1), name).toEqual([
        pair(a.p50ms, a.p99ms),
        pair(b.p50ms, b.p99ms),
        fmt(a.medianGets),
        `${fmt(a.bytesReadPerCall)} of ${fmt(a.objectBytes)}`,
      ]);
    }
  });

  it('prints each shape’s point reads in one row', () => {
    const rows = rowsAfter(section, '| shape | `count()` |');
    expect(rows.map((r) => r[0])).toEqual(['`wide`', '`dense`', '`run`']);
    for (const row of rows) {
      const p = point.shapes.find((s) => s.shape === row[0]!.replaceAll('`', ''))!;
      expect(row.slice(1)).toEqual([
        pair(p.count.p50ms, p.count.p99ms),
        fmt(p.count.medianGets),
        pair(p.has.p50ms, p.has.p99ms),
        fmt(p.has.medianGets),
      ]);
    }
  });

  it('states the requests of each stage, the whole run, the bill and the projected bound', () => {
    expect(
      lacking(section, [
        `${fmt(load.requests.put)} PUT-class requests, ${fmt(load.requests.get)} GET-class`,
        `${fmt(intersect.requests.get)} GET-class`,
        `${fmt(count.requests.get)}`,
        `${fmt(point.requests.get)}`,
        `${fmt(e.cost.ops.put)} PUT-class and ${fmt(e.cost.ops.get)}`,
        fmt(e.cost.ops.bytesDown),
        fmt(load.requests.bytesUp),
        `${e.cost.totalUSD} USD`,
        `${fmt(e.projected.put)} PUT-class and ${fmt(e.projected.get)} GET-class`,
      ]),
    ).toEqual([]);
  });

  it('states the load: its puts a side, its rates and the process high-water marks', () => {
    const puts = e.workload.shapes.map((s) => s.loadPuts / 2);
    expect(
      lacking(section, [
        ...puts.map((p) => `${fmt(p)} PUT-class`),
        `${(load.multipart.medianIdsPerSec / 1e6).toFixed(2)} million`,
        `${(load.singlePart.medianIdsPerSec / 1e6).toFixed(2)} million`,
        `${load.peakRssMB} MiB`,
        `${intersect.peakRssMB} MiB`,
        `${count.peakRssMB} MiB`,
      ]),
    ).toEqual([]);
    expect(point.peakRssMB).toBe(count.peakRssMB);
  });

  it('states the discarded samples plainly: which, why, and the requests they made', () => {
    expect(e.discards.count).toBe(intersect.discarded.length);
    expect(intersect.discarded.every((d) => d.requests.put === 0)).toBe(true);
    const made = intersect.discarded.reduce((n, d) => n + d.requests.get, 0);
    const kept = intersect.requests.get - made;
    expect(
      lacking(section, [
        ...intersect.discarded.flatMap((d) => [
          `${d.sample}`,
          ms(d.failedAfterMs),
          fmt(d.requests.get),
        ]),
        fmt(made),
        fmt(kept),
        fmt(e.discards.perRun),
        fmt(e.discards.perStage),
      ]),
    ).toEqual([]);
    expect(section).toMatch(/discarded/);
    expect(section).toMatch(/dense/);
  });
});

describe('every other page that quotes the run', () => {
  const wide = intersect.shapes.find((v) => v.shape === 'wide')!;
  const wideCount = count.shapes.find((v) => v.shape === 'wide')!;
  const anchor = `benchmarks.md#one-billion-ids-per-segment-s3-run-${e.runId}`;

  it('the FAQ states the wide pair’s median, its requests and the load’s process mark', () => {
    const faq = flat('docs/guide/faq.md');
    expect(
      lacking(faq, [
        `${fmt(wide.p50ms)} ms`,
        `${fmt(wide.medianGets)} GETs`,
        `${load.peakRssMB} MiB`,
      ]),
    ).toEqual([]);
    expect(faq).toContain(anchor);
  });

  it('the roadmap names the run with its anchor and its figures', () => {
    const roadmap = flat('docs/ROADMAP.md');
    expect(lacking(roadmap, [e.runId, `${fmt(wide.p50ms)} ms`, `${count.peakRssMB} MiB`])).toEqual(
      [],
    );
    expect(roadmap).toContain(anchor);
  });

  it('the production guide and the playbooks link the run’s section', () => {
    for (const f of [
      'docs/guide/production.md',
      'docs/playbooks/segmenting-at-scale.md',
      'docs/playbooks/audience-segments.md',
    ]) {
      expect(flat(f), f).toContain(anchor);
    }
  });

  it('the billion README has the run’s row: date, version, harness, floor, requests and the bill', () => {
    const readme = flat('bench/calibration/billion/README.md');
    const at = readme.indexOf(`[\`${e.runId}.json\`]`);
    expect(at).toBeGreaterThanOrEqual(0);
    const row = readme.slice(at, readme.indexOf('| |', at) < 0 ? undefined : at + 2500);
    expect(
      lacking(row, [
        day,
        `\`${e.measured.packageVersion}\``,
        `\`${e.measured.harness}\``,
        `${e.network.rttFloorMs.toFixed(2)} ms`,
        `${fmt(e.cost.ops.put)} PUT-class and ${fmt(e.cost.ops.get)} GET-class`,
        `$${e.cost.totalUSD}`,
      ]),
    ).toEqual([]);
  });

  it('the changelog has the entry that names the run, its medians, its requests and its bill', () => {
    const log = flat('CHANGELOG.md');
    const at = log.indexOf(`\`${e.runId}\``);
    expect(at).toBeGreaterThanOrEqual(0);
    const entry = log.slice(at, at + 2500);
    const dense = intersect.shapes.find((v) => v.shape === 'dense')!;
    const denseCount = count.shapes.find((v) => v.shape === 'dense')!;
    expect(
      lacking(entry, [
        `${ms(wide.p50ms)} ms`,
        fmt(wide.medianGets),
        `${ms(dense.p50ms)} ms`,
        fmt(dense.medianGets),
        `${ms(denseCount.p50ms)} ms`,
        `${fmt(e.cost.ops.put)} PUT-class and ${fmt(e.cost.ops.get)} GET-class`,
        `$${e.cost.totalUSD}`,
      ]),
    ).toEqual([]);
    expect(wideCount.p50ms).toBeGreaterThan(0);
  });
});

describe('this test fires', () => {
  it('on a phrase that differs and on a number that runs on', () => {
    expect(holds('took 11,506.4 ms', '11,506.4 ms')).toBe(true);
    expect(holds('took 111,506.4 ms', '11,506.4 ms')).toBe(false);
    expect(holds('took 11,506.45 ms', '11,506.4')).toBe(false);
    expect(lacking('a b', ['a', 'c'])).toEqual(['c']);
  });
});
