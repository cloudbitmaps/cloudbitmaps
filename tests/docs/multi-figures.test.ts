import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The multi suite's published figures are held to the evidence files under `bench/calibration/multi/`. Nothing here
 * measures: it holds the prose to the files, so a figure retyped by hand, or a newer run committed without the page,
 * fails here.
 *
 * WHICH RUN IS WHICH. The latest run is the newest by `startedAt`. The benchmarks page has one section headed
 * `## The multi-operand suite — run `<run id>`` for the latest run; an earlier run keeps its row in the multi README.
 *
 * HELD, each against the run it names:
 *  - docs/benchmarks.md, the section of the latest run: the run id, date, version, round-trip floor, the stage rows
 *    (the loads', each read stage's and the whole run's requests), the bill and the projected bound (derived from the
 *    bill's own price per request), and, for each of the seven shapes, both verbs' median and 99th percentile, the
 *    median GET-class, the bytes read against the objects' bytes, in one table row; every millisecond figure, request
 *    count and byte count the section states with a unit is one the run recorded;
 *  - docs/ROADMAP.md: the run id with its anchor, in both of the places the roadmap names the measurement;
 *  - bench/calibration/multi/README.md: each run's row (found by its run id): date, version, harness, the floor,
 *    the requests and the bill;
 *  - CHANGELOG.md: the entry that names the latest run (each run adds one, newest first): run id, version, the requests,
 *    the bill, the bound, the fastest and slowest median `intersect` and the bytes read of the two objects' sets it names.
 * What a later run must update, and in which files, is in bench/calibration/multi/README.md, "A later run".
 * Numbers are matched whole: no digit, comma or point beside them, so 118.80 does not satisfy 18.80.
 *
 * KNOWN LIMITS. It reads figures, not the sentences around them: the prose about what was not measured, and the
 * order words, are not held. Not held: bench/README.md and the site page, which state no figure of the run. A count
 * kept beside a unit this file does not list is not seen.
 */
const ROOT = join(__dirname, '..', '..');
const DIR = join(ROOT, 'bench', 'calibration', 'multi');

interface Shape {
  shape: string;
  k: number;
  objectBytes: number;
  p50ms: number;
  p99ms: number;
  medianGets: number;
  bytesReadPerCall: number;
}
interface Evidence {
  runId: string;
  startedAt: string;
  measured: { packageVersion: string; harness: string };
  network: { rttFloorMs: number };
  projected: { put: number; get: number };
  cost: { putUSD: number; totalUSD: number; ops: { put: number; get: number } };
  phases: {
    multiLoad: { requests: { put: number; get: number } };
    multiIntersect: { shapes: Shape[]; requests: { put: number; get: number } };
    multiCount: { shapes: Shape[]; requests: { put: number; get: number } };
  };
}

const read = (f: string): Evidence => JSON.parse(readFileSync(join(DIR, f), 'utf8')) as Evidence;
const files = readdirSync(DIR).filter((f) => /^\d{4}-\d{2}-\d{2}-[0-9a-f]+\.json$/.test(f));
const runs = files.map(read).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
const latest = runs[runs.length - 1]!;
const fmt = (n: number): string => Math.round(n).toLocaleString('en-US');
const ms = (n: number): string => n.toFixed(1);
const day = (e: Evidence): string => e.startedAt.slice(0, 10);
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

/** The bound the harness projected, priced at the bill's own price per PUT-class and GET-class request (derived). */
function projectedUSD(e: Evidence): string {
  const put = e.cost.putUSD / e.cost.ops.put;
  const get = (e.cost.totalUSD - e.cost.putUSD) / e.cost.ops.get;
  return (e.projected.put * put + e.projected.get * get).toFixed(6);
}
const bill = (e: Evidence): string => `$${e.cost.totalUSD.toFixed(6)}`;

/** One shape's table row on the page, in the order the page states it. */
function shapeRow(i: Shape, c: Shape): string {
  return `${ms(i.p50ms)} / ${ms(i.p99ms)} | ${ms(c.p50ms)} / ${ms(c.p99ms)} | ${i.medianGets} | ${fmt(i.bytesReadPerCall)} of ${fmt(i.objectBytes)} |`;
}

const HEADING = '## The multi-operand suite — run';
const raw = readFileSync(join(ROOT, 'docs/benchmarks.md'), 'utf8');
const page = flat('docs/benchmarks.md');
function section(e: Evidence): string {
  const start = page.indexOf(`${HEADING} \`${e.runId}\``);
  if (start < 0) return '';
  const end = page.indexOf(' ## ', start + 4);
  return page.slice(start, end < 0 ? undefined : end);
}

/** Every figure of a run the section must state. */
function figures(e: Evidence): string[] {
  const p = e.phases;
  const out = [
    e.runId,
    e.measured.packageVersion,
    `on ${day(e)} (UTC)`,
    `published \`${e.measured.packageVersion}\` packages`,
    `round-trip floor of ${e.network.rttFloorMs.toFixed(2)} ms`,
    `${fmt(p.multiLoad.requests.put)} PUT-class, ${fmt(p.multiLoad.requests.get)} GET-class`,
    `exactly ${fmt(p.multiIntersect.requests.put)} PUT-class and ${fmt(p.multiIntersect.requests.get)} GET-class`,
    `${fmt(p.multiCount.requests.put)} PUT-class and ${fmt(p.multiCount.requests.get)} GET-class`,
    `${fmt(e.cost.ops.put)} PUT-class and ${fmt(e.cost.ops.get)} GET-class`,
    `${e.cost.totalUSD.toFixed(6)} USD`,
    `${projectedUSD(e)} USD`,
  ];
  p.multiIntersect.shapes.forEach((i, n) => {
    out.push(`\`${i.shape}\``, shapeRow(i, p.multiCount.shapes[n]!));
  });
  return out;
}

/** The stated numbers (by unit) that are not in `known`. */
function stray(text: string, unitPattern: string, known: Set<string>): string[] {
  const stated = [...text.matchAll(new RegExp(`(\\d[\\d,]*(?:\\.\\d+)?)${unitPattern}`, 'g'))].map(
    (m) => m[1]!,
  );
  return stated.filter((n) => !known.has(n));
}
/** Every request count, byte count and millisecond figure a run records. */
function known(e: Evidence): { ms: Set<string>; counts: Set<string> } {
  const p = e.phases;
  const msSet = new Set<string>([e.network.rttFloorMs.toFixed(2)]);
  const counts = new Set<string>();
  for (const r of [p.multiLoad.requests, p.multiIntersect.requests, p.multiCount.requests]) {
    counts.add(fmt(r.put));
    counts.add(fmt(r.get));
  }
  counts.add(fmt(e.cost.ops.put));
  counts.add(fmt(e.cost.ops.get));
  for (const s of [...p.multiIntersect.shapes, ...p.multiCount.shapes]) {
    msSet.add(ms(s.p50ms));
    msSet.add(ms(s.p99ms));
    counts.add(fmt(s.medianGets));
    counts.add(fmt(s.bytesReadPerCall));
    counts.add(fmt(s.objectBytes));
  }
  return { ms: msSet, counts };
}
const COUNT_UNITS = ' (?:GET-class|PUT-class|bytes)';

describe('the multi suite figures', () => {
  it('takes the latest run by when it started, and finds its section on the benchmarks page', () => {
    expect(
      runs.length,
      'bench/calibration/multi/ holds no finished run file',
    ).toBeGreaterThanOrEqual(1);
    expect(
      section(latest),
      'docs/benchmarks.md has no section headed with the latest run id',
    ).not.toBe('');
    const at = raw.indexOf(`${HEADING} \`${latest.runId}\``);
    expect(raw.slice(at, raw.indexOf('\n', at))).toBe(`${HEADING} \`${latest.runId}\``);
  });

  it("the benchmarks page states every figure of the latest run's evidence, both verbs of every shape", () => {
    expect(latest.phases.multiIntersect.shapes).toHaveLength(7);
    const missing = lacking(section(latest), figures(latest));
    expect(missing, `docs/benchmarks.md lacks: ${missing.join(' | ')}`).toEqual([]);
  });

  it('every millisecond figure, request count and byte count the section states is one the run recorded', () => {
    const k = known(latest);
    const bad = [
      ...stray(section(latest), ' ms\\b', k.ms),
      ...stray(section(latest), COUNT_UNITS, k.counts),
    ];
    expect(bad, `figures the run did not record: ${bad.join(', ')}`).toEqual([]);
  });

  it("the roadmap names the latest run, with the section's anchor, wherever it states the measurement", () => {
    const road = flat('docs/ROADMAP.md');
    const anchor = `benchmarks.md#the-multi-operand-suite--run-${latest.runId}`;
    const count = road.split(anchor).length - 1;
    expect(
      count,
      `docs/ROADMAP.md must link ${anchor} in both its sentences`,
    ).toBeGreaterThanOrEqual(2);
    expect(road).toContain(`run \`${latest.runId}\``);
  });

  it("the multi README's row for each run holds that run's figures", () => {
    const rows = readFileSync(join(DIR, 'README.md'), 'utf8').split('\n');
    for (const e of runs) {
      const row = rows.find((r) => r.startsWith('|') && r.includes(`[\`${e.runId}.json\`]`));
      expect(row, `bench/calibration/multi/README.md has no row for ${e.runId}`).toBeDefined();
      const p = e.phases;
      const need = [
        `${day(e)} (UTC)`,
        `\`${e.measured.packageVersion}\` packages, harness \`${e.measured.harness}\``,
        `round-trip floor ${e.network.rttFloorMs.toFixed(2)} ms`,
        `${fmt(p.multiLoad.requests.put)} PUT-class and ${fmt(p.multiLoad.requests.get)} GET-class`,
        `${fmt(p.multiIntersect.requests.put)} PUT-class and ${fmt(p.multiIntersect.requests.get)} GET-class`,
        `${fmt(e.cost.ops.put)} PUT-class and ${fmt(e.cost.ops.get)} GET-class`,
        bill(e),
        `$${projectedUSD(e)}`,
        `#the-multi-operand-suite--run-${e.runId}`,
      ];
      const byMedian = [...p.multiIntersect.shapes].sort((a, b) => a.p50ms - b.p50ms);
      need.push(
        `${ms(byMedian[0]!.p50ms)} ms (\`${byMedian[0]!.shape}\`)`,
        `${ms(byMedian[byMedian.length - 1]!.p50ms)} ms (\`${byMedian[byMedian.length - 1]!.shape}\`)`,
        `${ms(Math.min(...p.multiIntersect.shapes.map((s) => s.p99ms)))} to ${ms(Math.max(...p.multiIntersect.shapes.map((s) => s.p99ms)))} ms`,
      );
      const missing = lacking(row!, need);
      expect(missing, `the row of ${e.runId} lacks: ${missing.join(' | ')}`).toEqual([]);
      const k = known(e);
      const bad = [...stray(row!, ' ms\\b', k.ms), ...stray(row!, COUNT_UNITS, k.counts)];
      expect(bad, `the row of ${e.runId} states what its file does not: ${bad.join(', ')}`).toEqual(
        [],
      );
    }
  });

  it("the changelog's entry on the latest run holds the run's figures", () => {
    const log = flat('CHANGELOG.md');
    const at = log.indexOf(latest.runId);
    expect(
      at,
      `CHANGELOG.md has no entry naming the latest run, ${latest.runId}: each run adds one (bench/calibration/multi/README.md, "A later run")`,
    ).toBeGreaterThanOrEqual(0);
    const start = log.lastIndexOf('- **', at);
    expect(
      start,
      `the CHANGELOG line naming ${latest.runId} is not an entry ("- **…")`,
    ).toBeGreaterThanOrEqual(0);
    const stop = log.indexOf(' - **', at);
    const entry = log.slice(start, stop < 0 ? undefined : stop);
    const p = latest.phases;
    const byMedian = [...p.multiIntersect.shapes].sort((a, b) => a.p50ms - b.p50ms);
    const byK = (name: string): Shape => p.multiIntersect.shapes.find((s) => s.shape === name)!;
    const need = [
      latest.runId,
      `\`${latest.measured.packageVersion}\` packages`,
      `${fmt(p.multiIntersect.requests.put)} PUT-class and ${fmt(p.multiIntersect.requests.get)} GET-class`,
      `${fmt(latest.cost.ops.put)} PUT-class and ${fmt(latest.cost.ops.get)} GET-class`,
      bill(latest),
      `$${projectedUSD(latest)}`,
      `${ms(byMedian[0]!.p50ms)} ms`,
      `${ms(byMedian[byMedian.length - 1]!.p50ms)} ms`,
      `${fmt(byK('k3').bytesReadPerCall)} of the ${fmt(byK('k3').objectBytes)} bytes`,
      `${fmt(byK('k10').bytesReadPerCall)} of ${fmt(byK('k10').objectBytes)}`,
    ];
    const missing = lacking(entry, need);
    expect(missing, `the CHANGELOG entry lacks: ${missing.join(' | ')}`).toEqual([]);
    const k = known(latest);
    const bad = [...stray(entry, ' ms\\b', k.ms), ...stray(entry, COUNT_UNITS, k.counts)];
    expect(
      bad,
      `the CHANGELOG entry states what the run did not record: ${bad.join(', ')}`,
    ).toEqual([]);
  });
});

describe('the number matching', () => {
  it('matches a figure whole, so a longer number does not satisfy a shorter one', () => {
    expect(holds('took 118.8 ms', '18.8')).toBe(false);
    expect(holds('took 18.8 ms', '18.8')).toBe(true);
    expect(holds('1,109.5 ms', '109.5')).toBe(false);
    expect(holds('109.55 ms', '109.5')).toBe(false);
  });
  it('refuses a count with a unit that no run recorded', () => {
    expect(stray('made 2,381 GET-class', COUNT_UNITS, new Set(['2,380']))).toEqual(['2,381']);
    expect(stray('made 2,380 GET-class', COUNT_UNITS, new Set(['2,380']))).toEqual([]);
  });
});
