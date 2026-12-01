/*
 * At-scale load benchmark — MEASURED evidence, at 1K → 10K → 100K segments, for what a reading of the code can
 * only claim: that the reader cache bounds memory however large the fleet grows, and what a fleet-scale admin
 * pass costs. It measures:
 *   M1  Bounded memory (headline)   reading the WHOLE fleet under a fixed reader-cache cap holds the post-GC
 *                                   LIVE HEAP ~flat as the fleet grows — memory is a function of the cap, not the
 *                                   fleet (the answer to "it OOMs a long-running server"). (Process RSS also
 *                                   grows with the in-process seed phase and isn't the bound — see render().)
 *                                   NB: M1's read loop parses `.crbm` INDICES (JS-heap objects) — it does not
 *                                   decode payloads — so JS heap IS the right metric here; external memory
 *                                   (typed arrays, which the decoded bitmaps use) is proved bounded over time by the soak.
 *   M2  Fleet-scan cost             time the one bounded drain of `registry.list()` — what every
 *                                   fleet-wide admin pass (`checkConsistency`, `retireExpired`, `eraseSubject`)
 *                                   pays before it does any work across fleet sizes: the honest O(total)
 *                                   registry-enumeration floor a deferred cursor would bound. No read
 *                                   verb calls it: `has`, `count`, `iterate` and `intersect` address one segment
 *                                   each and never enumerate.
 *   M3  Intersection chunk-skipping two large multi-chunk segments, ~5% overlap: fetchedChunks ≪ total + latency
 *                                   (the crown jewel, on the ids-per-segment axis).
 *   M4  Load throughput             segments/sec while the fleet is loaded through `store.load()` — one published
 *                                   generation per segment, the store's only write path (a coarse write number).
 *
 * Each fleet size is measured in a FRESH CHILD PROCESS so RSS is clean (RSS is monotonic within a process, so
 * running all sizes in one would contaminate the 100K baseline with 1K/10K residue). Run with --expose-gc so
 * the baseline is sampled after a forced GC.
 *
 * Run: `pnpm bench:scale` (builds first). HEAVY + machine-dependent (wall-clock + RSS) — so, exactly like
 * bench/run.cjs, the MEASUREMENT is not a CI gate; measured numbers live here, the deterministic claims are gated
 * in tests/bench/anchors.test.ts. What CI does check is the published table: `pnpm bench:scale:check`
 * (`SCALE_TASK=check`) re-renders it, and the homepage's drawings of the run, from the committed results and fails
 * if any page's copy differs (the footnote prints the run's commit, day and load average at the start and the end, read
 * from the results). With SCALE_INJECT=1 (publish mode) it persists bench/scale-results.json AND injects the
 * table into docs/benchmarks.md, site/benchmarks.html and site-next/benchmarks.html (between BENCH:SCALE markers)
 * and the strip, grid and memory panel into site-next/index.html (BENCH:HOMESTRIP, HOMEGRID, HOMEMEMORY);
 * `SCALE_TASK=inject` does the same from the committed results. A plain run is a dry-run that only prints (so a
 * quick small-scale validation can't clobber the committed 100K results).
 *
 * IMPORTANT on a laptop: the 100K run takes tens of minutes, and `process.hrtime` counts SUSPEND time as
 * elapsed — if the machine sleeps mid-run the wall-clock numbers are silently inflated (memory numbers are
 * unaffected). Prevent sleep for the duration, e.g. macOS `caffeinate -i pnpm bench:scale`.
 *
 * TO RESTYLE THE PUBLISHED TABLE WITHOUT RE-MEASURING: `pnpm bench:scale:render`. It re-renders and re-injects
 * from the committed bench/scale-results.json and takes about a second. Reach for it whenever the change is to
 * the PRESENTATION rather than the measurement — re-running the real thing to pick up a markup fix would burn
 * half an hour and, worse, would silently replace a recorded 100K measurement with a different machine's
 * wall-clock numbers. The committed results file is the record; rendering is separate from measuring.
 *
 * Loads the ESM-only package with `require()`, exactly as bench/run.cjs does (Node's `require(esm)`, from 22.12).
 *
 * Env knobs (for a quick validation run at small scale):
 *   SCALE_FLEETS=1000,10000,100000   fleet sizes to measure       SCALE_CAP=1024        maxOpenSegments
 *   SCALE_IDS_PER_SEG=256            ids seeded per segment        SCALE_INTERSECT_CHUNKS=2000
 *   SCALE_INTERSECT_DENSITY=1000     ids per 65,536-id chunk       SCALE_INTERSECT_OVERLAP=0.05
 *   SCALE_INJECT=1                   inject into docs/site         SCALE_TASK=inject|check   render or verify only
 *                                                                  SCALE_TASK=fleet|intersect, SCALE_N (internal)
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const workFolder = require('./lib/work-folder.cjs');
const { readTailBytes, tailsRead } = require('./lib/tail-bytes.cjs');

/**
 * The built library, loaded only by the modes that measure. Rendering and checking the table read the committed
 * results file and nothing else, so CI can check the table before anything is built.
 */
function library() {
  return require('@cloudbitmaps/roaring');
}

// The library's own default scan ceiling. Core keeps that constant internal, so the bench states the number it
// is measuring against rather than reaching for a name it does not export. If core's default moves, this is a
// deliberate bench parameter and not a silent disagreement.
const SCAN_CEILING = 250_000;

// `SCALE_ROOT` points `check` and `inject` at a copy of the tree, which is how the check's test mutates the files it reads.
const ROOT = process.env.SCALE_ROOT || path.resolve(__dirname, '..');
const CAP = int(process.env.SCALE_CAP, 1024);
const IDS_PER_SEG = int(process.env.SCALE_IDS_PER_SEG, 256);
const FLEETS = (process.env.SCALE_FLEETS || '1000,10000,100000')
  .split(',')
  .map((s) => int(s.trim(), 0))
  .filter((n) => n > 0);

// ── helpers ────────────────────────────────────────────────────────────────────────────────────────
function int(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
}
function rssMiB() {
  return process.memoryUsage().rss / 1024 / 1024;
}
function gc() {
  if (typeof global.gc === 'function') global.gc();
}
/**
 * Force collections until the heap has stopped moving, and report how many it took. A single collection can read a
 * figure in one of two modes about 1.2 MiB apart on identical code: V8 ages unused compiled bytecode over successive
 * major collections and flushes it, so a reading taken before the flush includes code the run no longer uses. The
 * minimum is the part that does the work: at 10,000 segments the reading falls over the first four collections and
 * is flat from the fourth (12.57, 12.51, 12.39, 12.34 MiB, then 12.34 to 12.37 through the fortieth), so 8 is twice
 * the collections the ageing needs. After the minimum it stops once two consecutive readings differ by less than
 * SETTLE_EPS_BYTES, and gives up at SETTLE_MAX.
 */
const SETTLE_MIN = 8;
const SETTLE_MAX = 40;
const SETTLE_EPS_BYTES = 16 * 1024;
function settledHeapUsed() {
  let prev = Infinity;
  let used = process.memoryUsage().heapUsed;
  let collections = 0;
  let firstGc = 0;
  while (collections < SETTLE_MAX) {
    gc();
    collections++;
    used = process.memoryUsage().heapUsed;
    if (collections === 1) firstGc = used;
    if (collections >= SETTLE_MIN && Math.abs(prev - used) < SETTLE_EPS_BYTES) break;
    prev = used;
  }
  return { heapUsed: used, firstGc, collections };
}
async function ms(fn) {
  const t = process.hrtime.bigint();
  const out = await fn();
  return { ms: Number(process.hrtime.bigint() - t) / 1e6, out };
}
/** Deterministic id set for a loaded segment: IDS_PER_SEG ids spread across a handful of chunks. */
function segmentIds() {
  const CHUNKS = 4;
  const per = Math.max(1, Math.floor(IDS_PER_SEG / CHUNKS));
  const ids = [];
  for (let c = 0; c < CHUNKS; c++) for (let j = 0; j < per; j++) ids.push(c * 65536 + j);
  return ids;
}
function mkTmp(tag) {
  return workFolder.make(os.tmpdir(), `crbm-scale-${tag}-`);
}
function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
}

// ── M1+M2+M4: one fleet size, measured in its own process ────────────────────────────────────────────
async function measureFleet(n) {
  const { CloudRoaring, LocalFsStorage, excludingReservedRows } = library();
  // The budget internals and the `.crbm` source live on core's internal main entry: the flavor is what an application
  // imports, and this is not one.
  const { collectWithinBudget, CrbmStorageChunkSource } = require('@cloudbitmaps/core');
  const dir = mkTmp(`fleet${n}`);
  try {
    const backend = new LocalFsStorage(dir, { now: () => Date.now() });
    const { storage, registry } = backend;
    const ids = segmentIds();

    // M4 — load throughput (build the fleet on disk through `store.load()`: one immutable .crbm generation and one
    // registry row per segment, the store's only write path).
    const writer = new CloudRoaring({ storage: backend });
    const seed = await ms(async () => {
      for (let i = 0; i < n; i++) await writer.load({ segment: `s${i}` }, ids);
    });

    // M1 — bounded memory. Read across the WHOLE fleet through a reader cache capped at CAP ≪ n. Each
    // segment is touched once, so the cache never hits: resident readers rise to CAP then stay there (LRU
    // evicts the oldest). The bound we're proving is about RETAINED live memory, so the headline metric is
    // heapUsed AFTER a forced GC once the sweep ends — that reflects the live reader set, not the transient
    // per-iteration garbage a monotonic RSS high-water would fold in. rssPeak is kept as an informational
    // high-water (including transient garbage), rssAfterGc as the settled resident size.
    gc();
    const heapBaselineMiB = process.memoryUsage().heapUsed / 1024 / 1024;
    const source = new CrbmStorageChunkSource(storage, { registry, maxOpenSegments: CAP });
    let rssPeak = rssMiB();
    const read = await ms(async () => {
      for (let i = 0; i < n; i++) {
        await source.listChunkKeys({ segment: `s${i}` });
        if ((i & 1023) === 0) rssPeak = Math.max(rssPeak, rssMiB());
      }
      rssPeak = Math.max(rssPeak, rssMiB());
    });
    const settled = settledHeapUsed();
    const heapRetainedMiB = settled.heapUsed / 1024 / 1024;
    const rssAfterGcMiB = rssMiB();

    // M2 — fleet-scan cost. Time the one bounded drain of `registry.list()` that every fleet-wide admin pass
    // runs first (`checkConsistency`, `retireExpired`, `eraseSubject`). This isolates the O(total)
    // registry-enumeration floor — the irreducible per-cycle cost a deferred cursor would bound; a quiescent
    // fleet still pays it, which is exactly the concern. No read verb enumerates, so nothing on the hot path
    // pays this.
    //
    // Spelled with the two exported primitives the library composes for this — skip the reserved bookkeeping
    // rows, then collect under a ceiling — which is the same shape a caller writing their own admin pass uses.
    const disc = await ms(() =>
      collectWithinBudget(
        excludingReservedRows(registry.list()),
        { maxRequests: SCAN_CEILING },
        'bench:scale discovery',
      ),
    );
    // Rows the sweep would then act on — those carrying a retention deadline. 0 on a fleet with no policies,
    // which is what makes this a clean read of the enumeration floor rather than of the work it finds.
    const discoveryCandidates = disc.out.filter((r) => r.retention?.expiresAt !== undefined).length;

    return {
      n,
      // What M4 timed, so a render can say so: results without it timed a write and a publish per segment.
      seedVia: 'store.load()',
      seedMs: round(seed.ms, 0),
      seedPerSec: round(n / (seed.ms / 1000), 0),
      readAllMs: round(read.ms, 0),
      heapBaselineMiB: round(heapBaselineMiB, 1),
      heapRetainedMiB: round(heapRetainedMiB, 1), // headline: live memory once collections stop changing it — the bound proof
      heapSettleGcs: settled.collections, // collections that took (this is not rendered into the pages)
      heapFirstGcMiB: round(settled.firstGc / 1024 / 1024, 2), // the reading after the first collection (not rendered)
      rssPeakMiB: round(rssPeak, 1), // informational high-water (including transient garbage)
      rssAfterGcMiB: round(rssAfterGcMiB, 1),
      cap: CAP,
      discoveryMs: round(disc.ms, 1),
      discoveryCandidates,
    };
  } finally {
    rmTmp(dir);
  }
}

// ── M3: intersection chunk-skipping on two large multi-chunk segments (ids-per-segment axis) ───────────
async function measureIntersect() {
  const { MemoryStorage, CloudRoaring, CountingMetricsSink } = library();
  const CHUNKS = int(process.env.SCALE_INTERSECT_CHUNKS, 2000);
  const DENSITY = int(process.env.SCALE_INTERSECT_DENSITY, 1000);
  const OVERLAP = Number(process.env.SCALE_INTERSECT_OVERLAP || '0.05');
  const sharedChunks = Math.max(1, Math.round(CHUNKS * OVERLAP));
  // The ids of a chunk are spread across its 65,536-id range, `STRIDE` apart, so each chunk is an array container of
  // about 2 bytes an id (about 2 KB at 1,000 ids), not a run of a few bytes. Contiguous ids would make a segment's
  // object a few tens of KB, which a reader keeps whole after its first read, so the run would send no range request.
  const STRIDE = Math.floor(65536 / DENSITY);

  const backend = new MemoryStorage({ now: () => 0 });
  // Segment A: chunks [0, CHUNKS). Segment B: `sharedChunks` chunks shared with A, the rest disjoint (offset
  // past A's range) — so exactly `sharedChunks` chunk keys align, and intersect must fetch only those.
  const idsA = [];
  for (let c = 0; c < CHUNKS; c++)
    for (let j = 0; j < DENSITY; j++) idsA.push(c * 65536 + j * STRIDE);
  const idsB = [];
  for (let c = 0; c < CHUNKS; c++) {
    const chunk = c < sharedChunks ? c : c + CHUNKS; // shared prefix, then a disjoint tail
    for (let j = 0; j < DENSITY; j++) idsB.push(chunk * 65536 + j * STRIDE);
  }
  const writer = new CloudRoaring({ storage: backend });
  await writer.load({ segment: 'A' }, idsA);
  await writer.load({ segment: 'B' }, idsB);

  // Each stored object's size, read from the driver before the timed reader exists (a size-only tail read).
  const objectBytes = {};
  for (const name of ['A', 'B']) {
    const keys = [];
    for await (const key of backend.storage.list({ segment: name })) keys.push(key);
    objectBytes[name] = (await backend.storage.getTail(keys[keys.length - 1], 0)).size;
  }

  const metrics = new CountingMetricsSink();
  // A second store over the same backend: a fresh reader with its own cold cache, so the intersect below starts
  // with nothing cached.
  const client = new CloudRoaring({ storage: backend, metrics });
  metrics.reset();
  let resultCount = 0;
  const run = await ms(async () => {
    for await (const id of client.segment('A').intersect([client.segment('B')])) {
      void id; // draining the stream; we only need the count + the metrics snapshot
      resultCount++;
    }
  });
  const snap = metrics.snapshot();
  return {
    chunksPerSegment: CHUNKS,
    idsPerSegment: CHUNKS * DENSITY,
    sharedChunks,
    intersectMs: round(run.ms, 1),
    resultCount,
    fetchedChunks: snap.intersect.fetchedChunks,
    skippedChunks: snap.intersect.skippedChunks,
    objectBytes,
    storageBytesRead: snap.storage.bytes,
    // What that counter counts, recorded beside it: the bytes of range requests that were sent. A read served from the
    // copy of a small object that a reader keeps whole sends none and adds nothing, so 0 would mean "no request was
    // sent for these reads", not "no bytes were read"; the tail read each reader makes first is not counted either.
    storageBytesReadMeans:
      'bytes of the range requests sent to the storage driver; a read served from a small object a reader keeps whole sends none, and the first tail read of each object is not counted',
  };
}

// ── child mode: run one task, print its JSON, exit (fresh process ⇒ clean RSS) ─────────────────────────
async function child() {
  const task = process.env.SCALE_TASK;
  let out;
  if (task === 'fleet') out = await measureFleet(int(process.env.SCALE_N, 0));
  else if (task === 'intersect') out = await measureIntersect();
  else throw new Error(`unknown SCALE_TASK ${task}`);
  process.stdout.write(`SCALE_RESULT:${JSON.stringify(out)}\n`);
}

// ── parent mode: orchestrate children, aggregate, write + (optionally) inject ──────────────────────────
function runChild(env) {
  const stdout = execFileSync(process.execPath, ['--expose-gc', __filename], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const line = stdout.split('\n').find((l) => l.startsWith('SCALE_RESULT:'));
  if (!line) throw new Error('child produced no SCALE_RESULT');
  return JSON.parse(line.slice('SCALE_RESULT:'.length));
}

function localDate() {
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** The commit measured, with `-dirty` when the library or this bench differs from it. */
function gitCommit() {
  try {
    const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
    const sha = git(['rev-parse', 'HEAD']).trim();
    const dirty = git(['status', '--porcelain', '--', 'packages', 'bench/scale.cjs']).trim() !== '';
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return 'unknown';
  }
}

async function parent() {
  const loadStart = os.loadavg();
  const fleets = [];
  for (const n of FLEETS) {
    console.log(`  measuring fleet n=${n} (fresh process)…`);
    fleets.push(runChild({ SCALE_TASK: 'fleet', SCALE_N: String(n) }));
  }
  console.log('  measuring intersection (large segments)…');
  const intersect = runChild({ SCALE_TASK: 'intersect' });

  const results = {
    note: 'Generated by `pnpm bench:scale`. Measured (wall-clock + RSS) — machine-dependent, not a gate. Do not edit by hand.',
    measuredOn: localDate(),
    env: {
      node: process.version,
      arch: process.arch,
      platform: process.platform,
      cpu: (os.cpus()[0] || {}).model || 'unknown',
      cpus: os.cpus().length,
      totalMemMiB: Math.round(os.totalmem() / 1024 / 1024),
      commit: gitCommit(),
      loadavgStart: loadStart.map((n) => round(n, 1)),
      loadavgEnd: os.loadavg().map((n) => round(n, 1)),
    },
    cap: CAP,
    idsPerSegment: IDS_PER_SEG,
    fleets,
    intersect,
  };
  const { mdTable, htmlTable, summary } = render(results);
  console.log('\n' + summary + '\n');
  // Persist + inject ONLY in publish mode (SCALE_INJECT=1). A plain run is a safe dry-run that just prints —
  // so a quick small-scale validation can't clobber the committed bench/scale-results.json (the 100K record).
  if (process.env.SCALE_INJECT === '1') {
    write('bench/scale-results.json', JSON.stringify(results, null, 2) + '\n');
    inject('docs/benchmarks.md', mdTable);
    for (const [page, markup] of SITE_PAGES) inject(page, htmlTable(markup));
    for (const [name, body] of Object.entries(homeRegions(results)))
      injectNamed(HOME_PAGE, name, body);
  } else {
    console.log(
      '  (dry run — set SCALE_INJECT=1 to persist bench/scale-results.json + inject the docs)',
    );
  }
}

// ── rendering ──────────────────────────────────────────────────────────────────────────────────────
function render(r) {
  const memFlat = r.fleets
    .map((f) => `${f.heapRetainedMiB} MiB @ ${f.n.toLocaleString('en-US')}`)
    .join(' · ');

  // The claim the table cannot make about itself, computed rather than asserted: the band the heap stayed in
  // (highest minus lowest) while the fleet grew by a factor of N. Restating the heap column under the table
  // (which is what `memFlat` does) is fine in markdown, where the table and the note read as separate blocks;
  // directly under a bordered panel it is the same three numbers twice. This is the derived line the panel
  // gets instead.
  const heaps = r.fleets.map((f) => f.heapRetainedMiB);
  const fleetLo = Math.min(...r.fleets.map((f) => f.n));
  const fleetHi = Math.max(...r.fleets.map((f) => f.n));
  const heapSpread = round(Math.max(...heaps) - Math.min(...heaps), 1);
  const fleetFactor = Math.round(fleetHi / fleetLo);

  // One decimal everywhere, so the .num columns line up on the decimal point. A bare `7` beside `7.9` breaks
  // the tabular alignment that is the entire reason those columns are right-aligned.
  const mib = (n) => `${n.toFixed(1)} MiB`;
  const rows = r.fleets.map((f) => [
    f.n.toLocaleString('en-US') + ' segments',
    mib(f.heapRetainedMiB),
    mib(f.rssPeakMiB),
    `${f.discoveryMs.toLocaleString('en-US')} ms`,
  ]);
  // "Retained heap" rather than "Live heap": it matches the `heapRetainedMiB` field it comes from AND the
  // word the site's own prose uses beside the table. Three names for one column is how a legend stops
  // agreeing with its figure.
  const header = ['Fleet', 'Retained heap (cap ' + r.cap + ')', 'Peak RSS', 'Discovery scan'];
  const seedLo = Math.min(...r.fleets.map((f) => f.seedPerSec));
  const seedHi = Math.max(...r.fleets.map((f) => f.seedPerSec));
  const throughLoad = r.fleets.every((f) => f.seedVia === 'store.load()');
  const seededBy = throughLoad
    ? 'through `store.load()`'
    : 'by writing and publishing each generation';
  const seededByHtml = throughLoad
    ? 'through <code>store.load()</code>'
    : 'by writing and publishing each generation';
  // The run's own label, from what the results file records: the commit, the day and the 1-minute load average
  // at the start and the end of the run.
  const provenance = `commit ${r.env.commit.slice(0, 8)}${r.env.commit.endsWith('-dirty') ? ' (dirty tree)' : ''}, ${r.measuredOn}, load ${r.env.loadavgStart[0]} at the start and ${r.env.loadavgEnd[0]} at the end`;
  // What the discovery column shows between steps, from the figures: how many times longer each larger fleet's scan took.
  const discSteps = r.fleets
    .slice(1)
    .map((f, i) => {
      const prev = r.fleets[i];
      return `${(f.discoveryMs / prev.discoveryMs).toFixed(1)}x for ${Math.round(f.n / prev.n)}x the segments`;
    })
    .join(', then ');
  const rssFigures = r.fleets.map((f) => f.rssPeakMiB).join(', ');
  const perSeg = `fetched only ${r.intersect.fetchedChunks} of the ${r.intersect.chunksPerSegment.toLocaleString('en-US')} chunks per segment`;
  // The bytes of the range requests the run sent, against the bytes of the two objects (each stored object's size,
  // recorded by the run). The share is derived: bytes sent divided by bytes held.
  const heldBytes = r.intersect.objectBytes.A + r.intersect.objectBytes.B;
  // Each reader's first read is the object's last DEFAULT_TAIL_BYTES (read from the format source, not imported); it emits
  // no range-request event, so the counter is a floor. The total read adds one such read per object, or the whole object
  // where it is smaller than that.
  const TAIL_BYTES = readTailBytes(path.resolve(__dirname, '..'));
  const totalRead = r.intersect.storageBytesRead + tailsRead(TAIL_BYTES, r.intersect.objectBytes);
  const share = (n) => ((100 * n) / heldBytes).toFixed(1);
  const bytesSentence =
    `The run's range requests carried ${r.intersect.storageBytesRead.toLocaleString('en-US')} bytes, against the ` +
    `${heldBytes.toLocaleString('en-US')} bytes of the two stored objects ` +
    `(${r.intersect.objectBytes.A.toLocaleString('en-US')} and ${r.intersect.objectBytes.B.toLocaleString('en-US')}): ` +
    `${share(r.intersect.storageBytesRead)}% (derived), a floor, because the counter leaves out each reader's first read, ` +
    `the object's last ${TAIL_BYTES.toLocaleString('en-US')} bytes. With those two reads the run read about ` +
    `${totalRead.toLocaleString('en-US')} bytes, about ${share(totalRead)}% (derived).`;
  const mdTable =
    `| ${header.join(' | ')} |\n| ${header.map(() => '---').join(' | ')} |\n` +
    rows.map((row) => `| ${row.join(' | ')} |`).join('\n') +
    `\n\nIntersection of two ${r.intersect.idsPerSegment.toLocaleString('en-US')}-id segments on in-memory storage ` +
    `(${r.intersect.chunksPerSegment.toLocaleString('en-US')} chunks each, ${r.intersect.sharedChunks} shared): ` +
    `**${perSeg}** — the shared keys; the rest skipped by key alignment — in ${r.intersect.intersectMs} ms, ` +
    `which times the engine rather than object storage. ${bytesSentence}\n\n` +
    `_Measured on ${r.env.cpu} (${r.env.arch}, node ${r.env.node}, ${provenance}). **The bound is the retained heap** (post-GC): ` +
    `${memFlat} — the reader cache holds bounded live data regardless of fleet. Process **peak RSS** ` +
    `(${rssFigures} MiB, shown for context) is a high-water that may also fold in the benchmark's own fleet-*seeding* ` +
    `allocations and isn't returned to the OS after GC, so it is not a clean read-path footprint ` +
    `(isolating read-path RSS in a reader-only process is a follow-up). Fleet seeded ${seededBy} at ~${seedLo}–${seedHi} ` +
    `durable segments/s (fsync-bound); discovery is LocalFs-filesystem-bound, and its scan took ${discSteps} — ` +
    `read the milliseconds as this run's, not as a law._`;
  // The site's own markup, which site/cloudbitmaps.css styles: a table class the stylesheet does not define
  // renders as a bare unstyled table, with nothing complaining.
  // Numeric columns take `.num` (tabular, right-aligned) so the fleet sizes and MiB figures line up.
  //
  // The footnote here is deliberately SHORTER than the markdown one: the page already carries a three-row
  // list explaining what is bounded, what is not, and what degrades. Repeating those explanations under the
  // table would say the same thing twice in two voices. What only the run knows — the machine, the node
  // version, the seed rate, the intersect result — stays.
  //
  // `a11y` is `site-next/`'s markup: each row's fleet is its row header, and the scroll frame is a named region a
  // keyboard can reach. `site/` keeps the markup it publishes until the two converge.
  const htmlTable = ({ a11y }) =>
    `<div class="tpanel">` +
    // The cap is already in the heap column's own header, where it qualifies the column it applies to —
    // repeating it here would say "1024" twice on one panel. The head carries the axis instead.
    `<div class="tpanel-head"><span class="label">Memory at fleet scale</span>` +
    `<span class="label">Measured &middot; ${fleetLo.toLocaleString('en-US')} &rarr; ` +
    `${fleetHi.toLocaleString('en-US')} segments</span></div>` +
    (a11y
      ? `<div class="tscroll" tabindex="0" role="region" aria-label="Memory at fleet scale">`
      : `<div class="tscroll">`) +
    `<table><thead><tr>` +
    header.map((h, i) => `<th${i > 0 ? ' class="num"' : ''}>${esc(h)}</th>`).join('') +
    `</tr></thead><tbody>` +
    rows
      .map(
        (row) =>
          (a11y ? `<tr><th scope="row">${row[0]}</th>` : `<tr><td>${row[0]}</td>`) +
          `<td class="num">${row[1]}</td><td class="num">${row[2]}</td><td class="num">${row[3]}</td></tr>`,
      )
      .join('') +
    `</tbody></table></div>` +
    `<p class="tpanel-foot">Across a <strong>${fleetFactor}&times;</strong> larger fleet, retained heap stayed ` +
    `inside a <strong>${heapSpread} MiB</strong> band. Intersection of two ` +
    `${r.intersect.idsPerSegment.toLocaleString('en-US')}-id segments ` +
    `(${r.intersect.chunksPerSegment.toLocaleString('en-US')} chunks each, ${r.intersect.sharedChunks} shared) ` +
    `<strong>${perSeg}</strong>, in ${r.intersect.intersectMs} ms against the in-memory drivers. ${bytesSentence} Fleet seeded ` +
    `${seededByHtml} at ~${seedLo}&ndash;${seedHi} ` +
    `durable segments/s (fsync-bound). Measured on ${esc(r.env.cpu)} (${r.env.arch}, node ` +
    `${r.env.node}, ${esc(provenance)}) &mdash; discovery is filesystem-bound here, and its scan took ` +
    `${esc(discSteps)}; read the milliseconds as this run's.</p>` +
    `</div>`;
  const summary =
    `scale: ` +
    r.fleets
      .map(
        (f) =>
          `n=${f.n} heap=${f.heapRetainedMiB}MiB rssPeak=${f.rssPeakMiB}MiB disc=${f.discoveryMs}ms seed=${f.seedPerSec}/s`,
      )
      .join(' | ') +
    ` || intersect fetched=${r.intersect.fetchedChunks}/${r.intersect.chunksPerSegment} in ${r.intersect.intersectMs}ms, ${r.intersect.storageBytesRead} bytes by range of ${heldBytes}`;
  return { mdTable, htmlTable, summary };
}

// ── the display-tier homepage's drawings of the run, for site-next/ ─────────────────────────────────────
// The hero's chunk strip, the chunk band's grid and the memory panel draw this file's figures, so they are rendered
// from it, as the at-scale table is, and held byte for byte by `pnpm bench:scale:check`. A drawing written by hand
// can render something other than what its markup appears to say (a pattern transform, a clipped viewBox, a hidden
// group); one rendered here cannot. The lit cells are the first ones because the intersect run shares a prefix of
// chunk keys (measureIntersect above), so the drawing's claim that keys 0 to k-1 are fetched is the run's.
const HOME_PAGE = 'site-next/index.html';
function homeRegions(r) {
  const {
    chunksPerSegment,
    fetchedChunks,
    skippedChunks,
    sharedChunks,
    storageBytesRead,
    intersectMs,
  } = r.intersect;
  if (fetchedChunks !== sharedChunks) {
    throw new Error(
      `the run fetched ${fetchedChunks} chunks but shares ${sharedChunks}: the drawings assume they agree`,
    );
  }
  const n = (x) => x.toLocaleString('en-US');
  const perOperand = skippedChunks / 2;
  const unit = (per, what) => {
    if (chunksPerSegment % per !== 0 || fetchedChunks % per !== 0) {
      throw new Error(
        `${what}: ${per} chunks a cell does not divide ${chunksPerSegment} and ${fetchedChunks}`,
      );
    }
    return [chunksPerSegment / per, fetchedChunks / per];
  };
  const PITCH = 29; // each cell 24 wide, 5 apart

  const SQUARE = 50;
  const [squares, litSquares] = unit(SQUARE, 'the chunk strip');
  const stripW = squares * PITCH - 5;
  const strip = [
    `<div class="cb-strip">`,
    `  <div class="cb-strip-head">`,
    `    <p class="label is-hot">${n(fetchedChunks)} chunks fetched</p>`,
    `    <p class="label">${n(perOperand)} never requested, per operand · one square is ${SQUARE} chunks</p>`,
    `  </div>`,
    `  <svg class="cb-svg" viewBox="0 0 ${stripW} 24" role="img" aria-label="The key space of one operand, one square per ${SQUARE} chunks: ${squares} squares, of which the first ${litSquares}, the ${n(fetchedChunks)} chunks whose keys both operands share, are fetched.">`,
    `    <defs><pattern id="sq" width="${PITCH}" height="24" patternUnits="userSpaceOnUse"><rect class="idle" width="24" height="24" rx="3" /></pattern></defs>`,
    `    <rect x="0" y="0" width="${stripW}" height="24" fill="url(#sq)" />`,
    ...Array.from(
      { length: litSquares },
      (_, i) => `    <rect class="hot" x="${i * PITCH}" y="0" width="24" height="24" rx="3" />`,
    ),
    `  </svg>`,
    `  <p class="label">Keys compared before any chunk is requested · ${n(storageBytesRead)} chunk bytes read · ${intersectMs} <span class="u">ms</span> on the in-memory drivers · one recorded run</p>`,
    `</div>`,
  ];

  const CELL = 10;
  const COLS = 40;
  const [cells, litCells] = unit(CELL, 'the chunk grid');
  if (cells % COLS !== 0 || litCells > COLS) {
    throw new Error(
      `the chunk grid: ${cells} cells do not fill ${COLS} columns, or ${litCells} lit cells pass one row`,
    );
  }
  const gridW = COLS * PITCH - 5;
  const gridH = (cells / COLS) * 21 - 5;
  const litW = litCells * PITCH - 5;
  const grid = [
    `<div class="cb-grid-head">`,
    `  <p class="label">Chunk-key space · ${n(chunksPerSegment)} keys · one cell per ${CELL} chunks</p>`,
    `  <div class="cb-phase" aria-hidden="true">`,
    `    <p class="label k-ph1">01 Comparing keys · no chunk requested</p>`,
    `    <p class="label k-ph2">02 Fetched ${n(fetchedChunks)} · ${n(perOperand)} never requested</p>`,
    `  </div>`,
    `</div>`,
    `<div class="cb-grid-body">`,
    `  <div class="cb-grid-key" style="--lit: ${litW}; --all: ${gridW}" aria-hidden="true">`,
    `    <p class="label is-hot">${n(fetchedChunks)} fetched · keys 0–${sharedChunks - 1}</p>`,
    `    <p class="label">${n(perOperand)} never requested, never billed</p>`,
    `  </div>`,
    `  <svg class="cb-svg" viewBox="0 -4 ${gridW} ${gridH + 8}" role="img" aria-label="The key space of one operand, one cell per ${CELL} chunks: ${cells} cells, of which the first ${litCells}, the ${n(fetchedChunks)} chunks whose keys both operands share, are fetched. The other ${n(perOperand)} chunks are never requested.">`,
    `    <defs><pattern id="ci" width="${PITCH}" height="21" patternUnits="userSpaceOnUse"><rect class="idle" width="24" height="16" rx="2" /></pattern></defs>`,
    `    <rect x="0" y="0" width="${gridW}" height="${gridH}" fill="url(#ci)" />`,
    `    <g class="k-hot">`,
    ...Array.from(
      { length: litCells },
      (_, i) =>
        `      <rect class="hot" x="${i * PITCH}" y="0" width="24" height="16" rx="2" style="--i: ${i}" />`,
    ),
    `    </g>`,
    `    <rect class="k-scan scanbar" x="0" y="-4" width="3" height="${gridH + 8}" style="--sweep: ${gridW - 3}px" />`,
    `  </svg>`,
    `</div>`,
  ];

  const HEAP_AXIS = 10;
  const TRACK = 140;
  const scan = (ms) => (ms < 1000 ? `${ms.toFixed(1)} ms` : `${(ms / 1000).toPrecision(3)} s`);
  const bars = r.fleets.map((f) => {
    if (f.heapRetainedMiB > HEAP_AXIS) {
      throw new Error(
        `the ${f.n}-segment fleet's heap, ${f.heapRetainedMiB} MiB, is past the ${HEAP_AXIS} MiB axis`,
      );
    }
    const h = Math.max(1, Math.round((f.heapRetainedMiB / HEAP_AXIS) * TRACK));
    return [
      `      <div class="cb-hbar">`,
      `        <p class="cb-figure-m">${f.heapRetainedMiB.toFixed(1)} MiB</p>`,
      `        <svg class="cb-vbar" viewBox="0 0 96 ${TRACK}" preserveAspectRatio="none" aria-hidden="true"><rect class="idle" width="96" height="${TRACK}" /><rect class="heap" y="${TRACK - h}" width="96" height="${h}" /></svg>`,
      `        <p class="label">${n(f.n)} segments</p>`,
      `      </div>`,
    ].join('\n');
  });
  const memory = [
    `<div class="cb-seam cb-cols-2 cb-memory">`,
    `  <div>`,
    `    <p class="label">Retained heap · measured · 0–${HEAP_AXIS} <span class="u">MiB</span> axis</p>`,
    `    <div class="cb-hbars">`,
    ...bars,
    `    </div>`,
    `  </div>`,
    `  <div>`,
    `    <p class="label">The two that do grow</p>`,
    `    <table class="cb-ftable" aria-label="Discovery scan and peak RSS, per fleet">`,
    `      <thead>`,
    `        <tr><th scope="col">Fleet</th><th scope="col">Discovery scan</th><th scope="col">Peak RSS, <span class="u">MiB</span></th></tr>`,
    `      </thead>`,
    `      <tbody>`,
    ...r.fleets.map(
      (f) =>
        `        <tr><th scope="row">${n(f.n)} segments</th><td>${scan(f.discoveryMs)}</td><td>${f.rssPeakMiB.toFixed(1)}</td></tr>`,
    ),
    `      </tbody>`,
    `    </table>`,
    `  </div>`,
    `</div>`,
  ];
  return { HOMESTRIP: strip.join('\n'), HOMEGRID: grid.join('\n'), HOMEMEMORY: memory.join('\n') };
}

// ── write / inject (same markers convention as bench/run.cjs) ─────────────────────────────────────────
const SCALE_START = '<!-- BENCH:SCALE:START -->';
const SCALE_END = '<!-- BENCH:SCALE:END -->';

/** A page's text, split around one named BENCH region: what comes before, the region itself, and what follows. */
function namedRegion(rel, name) {
  const s = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const start = `<!-- BENCH:${name}:START -->`;
  const end = `<!-- BENCH:${name}:END -->`;
  const i = s.indexOf(start);
  const j = s.indexOf(end);
  if (i === -1 || j === -1 || j < i) throw new Error(`missing BENCH:${name} markers in ${rel}`);
  if (s.indexOf(start, i + 1) !== -1 || s.indexOf(end, j + 1) !== -1) {
    throw new Error(`more than one BENCH:${name} region in ${rel}`);
  }
  return {
    before: s.slice(0, i + start.length),
    region: s.slice(i + start.length, j),
    after: s.slice(j),
  };
}
function injectNamed(rel, name, body) {
  const { before, after } = namedRegion(rel, name);
  fs.writeFileSync(path.join(ROOT, rel), before + '\n' + body + '\n' + after);
  log(`${rel} (${name})`);
}

/** A page's text, split around its at-scale region: what comes before, the region itself, and what follows. */
function scaleRegion(rel) {
  const s = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const i = s.indexOf(SCALE_START);
  const j = s.indexOf(SCALE_END);
  if (i === -1 || j === -1 || j < i) throw new Error(`missing BENCH:SCALE markers in ${rel}`);
  // Exactly one region: a second copy would be one the check never compared.
  if (s.indexOf(SCALE_START, i + 1) !== -1 || s.indexOf(SCALE_END, j + 1) !== -1) {
    throw new Error(`more than one BENCH:SCALE region in ${rel}`);
  }
  return {
    before: s.slice(0, i + SCALE_START.length),
    region: s.slice(i + SCALE_START.length, j),
    after: s.slice(j),
  };
}
// The benchmarks pages that carry the table: `site/`, and `site-next/`, the display-tier rebuild beside it until it
// replaces it.
const SITE_PAGES = [
  ['site/benchmarks.html', { a11y: false }],
  ['site-next/benchmarks.html', { a11y: true }],
];
function inject(rel, body) {
  const { before, after } = scaleRegion(rel);
  fs.writeFileSync(path.join(ROOT, rel), before + '\n' + body + '\n' + after);
  log(rel);
}
function write(rel, body) {
  fs.writeFileSync(path.join(ROOT, rel), body);
  log(rel);
}
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function round(n, d) {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}
function log(rel) {
  console.log(`  wrote ${rel}`);
}

// ── inject-only: re-render + inject from an existing scale-results.json (no re-measuring) ──────────────
function doInject() {
  const results = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench/scale-results.json'), 'utf8'));
  const { mdTable, htmlTable, summary } = render(results);
  console.log('\n' + summary + '\n');
  inject('docs/benchmarks.md', mdTable);
  for (const [page, markup] of SITE_PAGES) inject(page, htmlTable(markup));
  for (const [name, body] of Object.entries(homeRegions(results)))
    injectNamed(HOME_PAGE, name, body);
}

// ── check-only: the published table is exactly what the committed results render ─────────────────────
// The at-scale table is a measured figure on two pages, and without a check nothing holds it to the file it is
// rendered from: a hand edit to either page, or a new results file rendered into one page and not the other,
// would ship. `pnpm bench:scale:check` re-renders both copies from bench/scale-results.json and fails on
// any difference, the way `site-replay.cjs --check` holds the demo's figures to the same file.
function doCheck() {
  const results = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench/scale-results.json'), 'utf8'));
  const { mdTable, htmlTable } = render(results);
  const stale = [
    ['docs/benchmarks.md', mdTable],
    ...SITE_PAGES.map(([page, markup]) => [page, htmlTable(markup)]),
  ].filter(([rel, body]) => scaleRegion(rel).region !== '\n' + body + '\n');
  const staleHome = Object.entries(homeRegions(results)).filter(
    ([name, body]) => namedRegion(HOME_PAGE, name).region !== '\n' + body + '\n',
  );
  if (staleHome.length > 0) {
    console.error(
      `bench:scale:check: ${staleHome.map(([name]) => name).join(', ')} in ${HOME_PAGE} ` +
        'is not what bench/scale-results.json renders. Run `pnpm bench:scale:render` rather than editing it by hand.',
    );
    process.exit(1);
  }
  if (stale.length > 0) {
    console.error(
      `bench:scale:check: the at-scale table in ${stale.map(([rel]) => rel).join(' and ')} is not what ` +
        'bench/scale-results.json renders. Run `pnpm bench:scale:render` rather than editing it by hand.',
    );
    process.exit(1);
  }
  console.log(
    "bench:scale:check: every at-scale table, and the homepage's drawings of the run, are what bench/scale-results.json renders.",
  );
}

// ── entry ────────────────────────────────────────────────────────────────────────────────────────────
(async () => {
  if (process.env.SCALE_TASK === 'inject') doInject();
  else if (process.env.SCALE_TASK === 'check') doCheck();
  else if (process.env.SCALE_TASK) await child();
  else await parent();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
