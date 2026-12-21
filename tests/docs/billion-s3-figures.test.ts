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
 *  - docs/benchmarks.md, the section of the latest run: each figure is claimed by the phrase or table that states it (a
 *    phrase built from the evidence and found on the page, then taken out of a working copy), and the last test of the
 *    block fails on any number the working copy still holds, so a figure no claim names, or one repeated in a second
 *    sentence, is caught where it stands;
 *  - docs/guide/production.md and bench/README.md: they hold none of the evidence's distinctive figures but the one listed;
 *  - docs/guide/faq.md, docs/ROADMAP.md, bench/calibration/billion/README.md and CHANGELOG.md: the figures each quotes.
 * What a later run must update is in bench/calibration/billion/README.md, "A later run". Numbers are matched whole: no
 * digit, comma or point beside them, so 118.80 does not satisfy 18.80.
 *
 * KNOWN LIMITS. It reads figures, not the sentences around them: the prose about causes and about what was not measured
 * is not held. The unclaimed-figure rule reads digits, not number words ("four", "twelve"), and a number glued to a letter
 * on its left (S3, p99, a commit hash) is not read; the other pages are held to the figures each quotes, not to every
 * number on them.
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
  chunkReadsPerCall: number;
  chunkBytesPerCall: number;
  medianPeakInFlight: number;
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
  count: { n: number; p50ms: number; p99ms: number; medianGets: number };
  has: { n: number; p50ms: number; p99ms: number; medianGets: number };
}
interface Requests {
  put: number;
  get: number;
}
interface Evidence {
  runId: string;
  region: string;
  startedAt: string;
  partial: boolean;
  measured: { packageVersion: string; harness: string; node: string };
  network: { rttFloorMs: number };
  projected: Requests;
  elapsedMs: number;
  discards: { count: number; perRun: number; perStage: number };
  cost: { totalUSD: number; ops: { put: number; get: number; bytesDown: number } };
  resources: { cpus: number; memoryMB: number };
  workload: {
    reads: number;
    shapes: {
      kind: string;
      ids: number;
      chunks: number;
      loadPuts: number;
      sides: { chunks: number; parts: number; rangeBytes: number }[];
      expected: { count: number; hi: unknown; lo: unknown };
    }[];
  };
  phases: {
    billionLoad: {
      peakRssMB: number;
      requests: Requests & { bytesUp: number };
      perLoad: { segment: string; put: number; parts: number; kind: string; objectBytes: number }[];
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

/**
 * The section's figures, claimed one by one. `work` starts as the section; each claim removes the one phrase (or table)
 * that states a figure, after checking the phrase is on the page as the evidence gives it. The last test of this block
 * then reads what is left: a number that no claim removed is a figure the page states and no test holds. A phrase that
 * appears twice on the page needs two claims, so a figure repeated in another sentence is held there too.
 */
let work = section;
const phraseRe = (phrase: string): RegExp => {
  const lead = /^\d/.test(phrase) ? '(?<![\\d.,])' : '';
  const tail = /\d$/.test(phrase) ? '(?!\\d|[.,]\\d)' : '';
  return new RegExp(lead + esc(phrase).replaceAll(' ', '(?:\\s*\\n>)?\\s+') + tail);
};
function take(phrase: string): void {
  const re = phraseRe(phrase);
  expect(re.test(work), `the section states "${phrase}" and no other claim has taken it`).toBe(
    true,
  );
  work = work.replace(re, ' ¤ ');
}
function takeTable(header: string): void {
  const lines = work.split('\n');
  const at = lines.findIndex((l) => l.startsWith(header));
  expect(at, `the table "${header}"`).toBeGreaterThanOrEqual(0);
  let end = at;
  while (end + 1 < lines.length && lines[end + 1]!.startsWith('|')) end++;
  lines.splice(at, end - at + 1, '¤');
  work = lines.join('\n');
}
const WORDS: Record<number, string> = { 1: 'one', 2: 'two', 3: 'three' };
const by = (vs: Verb[], shape: string): Verb => vs.find((v) => v.shape === shape)!;

describe('the benchmarks page’s section of the latest run', () => {
  const shapeOf = (kind: string) => e.workload.shapes.find((s) => s.kind === kind)!;
  const wide = shapeOf('wide');
  const dense = shapeOf('dense');
  const run = shapeOf('run');
  const reads = e.workload.reads;
  // Each step claims some figures of a fresh copy of the section; the last test runs them all on one copy, so it does not
  // depend on the order tests run in or on a filter.
  const steps: (() => void)[] = [];
  const step = (name: string, fn: () => void): void => {
    steps.push(fn);
    it(name, () => {
      work = section;
      fn();
    });
  };
  const loadSide = (kind: string) => load.perLoad.find((l) => l.segment === `billion-${kind}-0`)!;
  // The bytes of an object as its load recorded them (measured), by shape.
  const loadedBytes = (kind: string): number =>
    load.perLoad
      .filter((l) => l.segment.startsWith(`billion-${kind}-`))
      .reduce((n, l) => n + l.objectBytes, 0);

  step('exists and names the run, its date, versions, machine, floor, harness and length', () => {
    expect(section).not.toBe('');
    take(`## One billion ids per segment, S3 run \`${e.runId}\``);
    take(`against real S3 in \`${e.region}\` on ${day} (UTC)`);
    take(
      `(${e.resources.cpus} CPUs, ${fmt(e.resources.memoryMB)} MiB of available memory, a round-trip floor of ${e.network.rttFloorMs.toFixed(2)} ms to the region, so in-region)`,
    );
    take(`on Node ${e.measured.node}`);
    take(`through the published \`${e.measured.packageVersion}\` packages`);
    take(`at commit \`${e.measured.harness}\``);
    take(
      `[\`bench/calibration/billion/${e.runId}.json\`](../bench/calibration/billion/${e.runId}.json)`,
    );
    take(
      `The run took ${(e.elapsedMs / 60000).toFixed(1)} minutes (derived: ${fmt(e.elapsedMs)} ms)`,
    );
  });

  step('states what was run, shape by shape, per segment', () => {
    const [r0, r1] = run.sides;
    // The dense shape's id space is 1.2 times its ids: its chunks of 65,536 ids hold the billion ids 83.3 percent full.
    expect((dense.sides[0]!.chunks * 65_536) / dense.ids).toBeCloseTo(1.2, 3);
    take(`every chunk a bitset, ${fmt(wide.sides[0]!.chunks)} chunks a segment`);
    take(`in a 1.2 billion id space, ${fmt(dense.sides[0]!.chunks)} chunks a segment`);
    take(`contiguous ids, ${fmt(r0!.chunks)} and ${fmt(r1!.chunks)} chunks a segment`);
    expect(wide.sides.every((x) => x.chunks === wide.sides[0]!.chunks)).toBe(true);
    expect(dense.sides.every((x) => x.chunks === dense.sides[0]!.chunks)).toBe(true);
    take(
      `multipart for the wide and dense sides: ${loadSide('wide').parts} and ${loadSide('dense').parts} parts`,
    );
    take(`${reads} \`intersect\` reads`);
    take(`${reads} \`intersectCount\` reads`);
  });

  step('prints each shape’s latency, median GET-class and bytes read in one row', () => {
    take(`with ${reads} reads a shape the 99th percentile`);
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
        `${fmt(a.bytesReadPerCall)} of ${fmt(loadedBytes(name))}`,
      ]);
    }
    takeTable('| shape | `intersect` p50 / p99 |');
  });

  step('states the ranges a call made, and the run shape’s bytes, from the evidence', () => {
    const wi = by(intersect.shapes, 'wide');
    const di = by(intersect.shapes, 'dense');
    const ri = by(intersect.shapes, 'run');
    take(
      `${fmt(wi.chunkReadsPerCall)} ranges for the wide shape and ${fmt(di.chunkReadsPerCall)} for the dense`,
    );
    // Measured: the bytes a call fetched in all, and the chunk ranges' share of them; the objects' sizes are the loads'.
    expect(ri.chunkReadsPerCall).toBe(2);
    take(
      `the run shape fetches ${fmt(ri.bytesReadPerCall)} bytes of the ${fmt(loadedBytes('run'))} its two objects hold, ${fmt(ri.chunkBytesPerCall)} of them in ${WORDS[ri.chunkReadsPerCall]} ranges`,
    );
  });

  step('compares the two verbs with figures that are the evidence’s differences', () => {
    const wi = by(intersect.shapes, 'wide');
    const wc = by(count.shapes, 'wide');
    const di = by(intersect.shapes, 'dense');
    const dc = by(count.shapes, 'dense');
    const ri = by(intersect.shapes, 'run');
    const rc = by(count.shapes, 'run');
    expect(di.medianGets).toBe(dc.medianGets);
    take(
      `At the same median ${fmt(di.medianGets)} GET-class requests, a dense \`intersectCount\` took ${ms(dc.p50ms)} ms against ${ms(di.p50ms)} ms for the \`intersect\``,
    );
    take(`differ by ${ms(wi.p50ms - wc.p50ms)} ms at the median`);
    take(`the run shape's \`intersectCount\` took ${ms(rc.p50ms)} ms against ${ms(ri.p50ms)} ms`);
    expect(wi.medianPeakInFlight).toBe(di.medianPeakInFlight);
    take(
      `was ${wi.medianPeakInFlight} for the wide and dense shapes and ${ri.medianPeakInFlight} for the run shape`,
    );
  });

  step('prints each shape’s point reads in one row, over the probes the evidence counts', () => {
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
    takeTable('| shape | `count()` |');
    const [w, d, r] = ['wide', 'dense', 'run'].map((k) => point.shapes.find((s) => s.shape === k)!);
    expect(new Set(point.shapes.map((s) => s.count.n))).toEqual(new Set([w!.count.n]));
    take(
      `over ${w!.count.n} \`count()\` reads and ${w!.has.n}, ${d!.has.n} and ${r!.has.n} \`has()\` probes`,
    );
  });

  step('states the load: its requests, its puts a side, its bytes up and its rates', () => {
    take(
      `written with ${fmt(load.requests.put)} PUT-class requests, ${fmt(load.requests.get)} GET-class requests`,
    );
    // Measured: what each load recorded (its PUT-class requests and parts), both sides of a shape alike.
    const sidesOf = (kind: string) =>
      load.perLoad.filter((l) => l.segment.startsWith(`billion-${kind}-`));
    for (const name of ['wide', 'dense', 'run']) {
      const [x, y] = sidesOf(name);
      expect([x!.put, x!.parts]).toEqual([y!.put, y!.parts]);
    }
    for (const name of ['wide', 'dense'] as const) {
      const one = sidesOf(name)[0]!;
      take(`${fmt(one.put)} PUT-class for each ${name} side (${one.parts} parts)`);
    }
    expect(sidesOf('run')[0]!.parts).toBe(0);
    take(`${fmt(sidesOf('run')[0]!.put)} PUT-class for each run side (one object)`);
    take(`uploaded ${fmt(load.requests.bytesUp)} bytes`);
    take(`${(load.multipart.medianIdsPerSec / 1e6).toFixed(2)} million ids a second`);
    take(`${(load.singlePart.medianIdsPerSec / 1e6).toFixed(2)} million over the`);
  });

  step('states the requests of each stage, the whole run, the bill and the projected bound', () => {
    const made = intersect.discarded.reduce((n, d) => n + d.requests.get, 0);
    take(
      `The \`intersect\` stage made ${fmt(intersect.requests.put)} PUT-class and ${fmt(intersect.requests.get)} GET-class, of which the kept reads made the expected ${fmt(intersect.requests.get - made)}`,
    );
    take(`\`intersectCount\` stage ${fmt(count.requests.put)} and ${fmt(count.requests.get)}`);
    take(`the point stage ${fmt(point.requests.put)} and ${fmt(point.requests.get)}`);
    take(
      `The whole run made ${fmt(e.cost.ops.put)} PUT-class and ${fmt(e.cost.ops.get)} GET-class, ${fmt(e.cost.ops.bytesDown)} bytes downloaded, and the bill at the \`aws-us-east-1-ondemand\` list prices was ${e.cost.totalUSD} USD`,
    );
    take(
      `projected upper bound of ${fmt(e.projected.put)} PUT-class and ${fmt(e.projected.get)} GET-class requests`,
    );
  });

  step('states the process high-water marks and the machine they were taken on', () => {
    take(
      `${load.peakRssMB} MiB after the load, ${intersect.peakRssMB} MiB after the \`intersect\` stage and ${count.peakRssMB} MiB after the \`intersectCount\` and point stages`,
    );
    expect(point.peakRssMB).toBe(count.peakRssMB);
    take(`on a CloudShell machine of ${e.resources.cpus} CPUs`);
    take(`read cold by one client with ${e.resources.cpus} CPUs in one`);
    take(`CloudShell session in one region, ${reads} reads a verb`);
  });

  step('states the discarded samples plainly: which, why, and the requests they made', () => {
    expect(e.discards.count).toBe(intersect.discarded.length);
    expect(intersect.discarded.every((d) => d.requests.put === 0)).toBe(true);
    const [d0, d1] = intersect.discarded;
    const made = intersect.discarded.reduce((n, d) => n + d.requests.get, 0);
    const kept = intersect.requests.get - made;
    take(`Samples ${d0!.sample} and ${d1!.sample} of the dense shape's cold \`intersect\``);
    take(
      `after ${ms(d0!.failedAfterMs)} ms and ${ms(d1!.failedAfterMs)} ms, having made ${fmt(d0!.requests.get)} and ${fmt(d1!.requests.get)} GET-class requests`,
    );
    take(`the attempts that finished, ${reads} of them`);
    take(
      `The run's bound is ${WORDS[e.discards.perRun]} discards and ${WORDS[e.discards.perStage]} in a stage; this run used ${WORDS[e.discards.count]}`,
    );
    take(`Their ${fmt(made)} GET-class requests`);
    take(
      `(${fmt(intersect.requests.get)} GET-class in the \`intersect\` stage against the ${fmt(kept)} of the ${reads} kept reads a shape)`,
    );
    expect(section).toMatch(/discarded/);
    expect(section).toMatch(/dense/);
  });

  it('claims every figure: nothing in the section is left unclaimed', () => {
    work = section;
    for (const fn of steps) fn();
    // A figure is a run of digits (thousands commas, an optional decimal part) not glued to a letter on the left (S3, p99,
    // a commit hash) or followed by "th" (99th); a link target is not read. The test above takes each one it holds.
    const left = work
      .replace(/\]\([^)]*\)/g, ']()')
      .match(/(?<![A-Za-z_\d.,])\d[\d,]*(?:\.\d+)?(?!\d|th\b)/g);
    expect(left ?? []).toEqual([]);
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

describe('the pages that link the run quote only the figures they are held to', () => {
  // The production guide and the bench README carry no figure test of their own, so a figure of the run added to either
  // is caught here: the evidence's distinctive figures (times, totals, the bill, bytes, rates and process marks) that a
  // page holds must be exactly the ones listed. A median request count is not among them: it is a small number that
  // other pages state of other things.
  const distinctive = (): string[] => [
    ...[...intersect.shapes, ...count.shapes].flatMap((v) => [
      ...[v.p50ms, v.p99ms].flatMap((x) => [`${ms(x)} ms`, `${fmt(x)} ms`]),
      fmt(v.bytesReadPerCall),
    ]),
    ...point.shapes.flatMap((p) =>
      [p.count, p.has].flatMap((x) => [`${ms(x.p50ms)} ms`, `${ms(x.p99ms)} ms`]),
    ),
    ...intersect.discarded.map((d) => `${ms(d.failedAfterMs)} ms`),
    fmt(e.cost.ops.get),
    fmt(e.cost.ops.bytesDown),
    fmt(load.requests.bytesUp),
    fmt(intersect.requests.get),
    fmt(count.requests.get),
    fmt(point.requests.get),
    fmt(e.elapsedMs),
    `${(e.elapsedMs / 60000).toFixed(1)} minutes`,
    `${e.cost.totalUSD}`,
    ...[load, intersect, count].map((x) => `${x.peakRssMB} MiB`),
    `${(load.multipart.medianIdsPerSec / 1e6).toFixed(2)} million`,
    `${(load.singlePart.medianIdsPerSec / 1e6).toFixed(2)} million`,
  ];
  const heldBy = (rel: string): string[] => [
    ...new Set(distinctive().filter((f) => holds(flat(rel), f))),
  ];

  it('the production guide quotes none of them', () => {
    expect(heldBy('docs/guide/production.md')).toEqual([]);
  });

  it('the bench README quotes only the process high-water mark after the last stage', () => {
    expect(heldBy('bench/README.md')).toEqual([`${count.peakRssMB} MiB`]);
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
