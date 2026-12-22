#!/usr/bin/env node
/**
 * `export-segments` — the standalone **eject / data-export** CLI (the exit path; see the README's "Your data
 * stays yours"). Dumps every registered segment's current generation to a portable file, so your data is
 * readable **without CloudBitmaps**. A thin filesystem wrapper over `CloudRoaring.exportSegments`.
 *
 * Two formats:
 *   - `roaring` (default) — one portable Roaring bitmap per segment (`<segment>.roaring`), loadable by any
 *     roaring library (Java/Go/Python/Rust/C++/…).
 *   - `ndjson` — newline-delimited ids per segment (`<segment>.ndjson`), zero dependencies to read, streamed.
 *
 * Output layout: `<out>/<namespace|_default>/<segment>.<ext>` + a self-describing `<out>/manifest.json`. A
 * `:` in a name is percent-encoded as `%3A` in the path (a colon cannot go into a Windows filename), so the
 * manifest's names are authoritative and the directory is portable. Files are written to a unique `.part` temp and
 * atomically renamed on completion; the manifest is written last (also atomically), so a directory with a
 * `manifest.json` means the run **finished** (a crash leaves no manifest → re-run). A segment that couldn't be read
 * or written is isolated into the manifest's `failed[]` and the CLI exits non-zero — always check it, because
 * "manifest present" is *the run finished*, not "every segment succeeded". Re-running overwrites the segments it
 * re-exports but does **not** prune files for segments that have since disappeared — **export to a fresh directory**
 * for a clean dump. Within one run a file is never written over: a second segment whose name maps to a file this run
 * already wrote (names that differ only by letter case, on a filesystem that ignores it) lands in `failed[]` and the
 * first file stays byte for byte. The name encoder escapes a space, a `:`, a Windows device name and a trailing dot, so
 * only letter case can map two names to one file. The run tells the file apart by its device and inode, and where
 * the platform gives none it compares the names instead, folded the way Windows and macOS fold them (letter case,
 * Unicode normalization, trailing dots and spaces); folding Unicode normalization and trailing dots and spaces is defence
 * in depth, since no two encoded names differ only that way. It writes segment files only into namespace directories it made
 * (or an earlier run's, owner-only): a symlink, a directory of another user, or one open to group or others in its
 * place is refused. The output directory itself is refused when it is a symlink or not a directory; its mode and
 * owner are not checked. Artifacts are owner-only (decrypted **cleartext** — protect it).
 *
 * It wires no keystore, so an encrypted segment lands in `failed[]`: export an encrypted store with
 * `store.exportSegments` from a store built with its keystore.
 *
 * Ships the **local-filesystem** backend (zero-dependency, the dev/reference target). For a cloud store, wire a
 * short script that builds the backend for the storage you have and calls `store.exportSegments(sink,
 * { format })` with your own sink — the binary stays SDK-free:
 *
 *   new CloudRoaring({ storage: new S3Storage({ bucket }) })
 *
 * One backend object, not a driver pair. Assembling `{ storage, registry }` by hand is refused with a
 * `ValidationError` that names the backend classes.
 *
 * Config is read from the environment (12-factor-friendly):
 *   CR_EXPORT_ROOT       (required) — the local-filesystem root holding storage/ registry/
 *   CR_EXPORT_OUT        (required) — the output directory for the dump
 *   CR_EXPORT_FORMAT     roaring | ndjson                (default: roaring)
 *   CR_EXPORT_NAMESPACE  scope the export to one namespace
 */
import { randomUUID } from 'node:crypto';
import { realpathSync, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { encodeNameForPath, namespacePathPart } from '@cloudbitmaps/core/driver-kit';
import { CloudRoaring, LocalFsStorage, ValidationError } from '../index';
import type { ExportFormat, ExportManifest, ExportSink, SegmentRef } from '../index';

export interface ExportConfig {
  readonly root: string;
  readonly out: string;
  readonly format: ExportFormat;
  readonly namespace?: string;
}

/** What `export-segments --help` prints. */
export const USAGE = `Usage: export-segments [--help]

Exports every registered segment's current generation from a local-filesystem store to a directory.
Settings come from the environment:

  CR_EXPORT_ROOT       (required) the LocalFsStorage root, holding storage/ and registry/
  CR_EXPORT_OUT        (required) the output directory for the dump: new or existing (never a symlink)
  CR_EXPORT_FORMAT     roaring | ndjson (default: roaring)
  CR_EXPORT_NAMESPACE  (optional) scope the export to one namespace

Example:
  CR_EXPORT_ROOT=./.cloudbitmaps CR_EXPORT_OUT=./dump export-segments
`;

/** How the command line is answered before any export starts: a `--help` request, a stray argument, or neither. */
export function answerArgs(
  args: readonly string[],
):
  | { readonly stream: 'stdout' | 'stderr'; readonly text: string; readonly code: 0 | 2 }
  | undefined {
  // pnpm forwards the `--` of `pnpm run x -- --help`, so one leading `--` is dropped.
  const rest = args[0] === '--' ? args.slice(1) : args;
  if (rest.length === 0) return undefined;
  if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h')) {
    return { stream: 'stdout', text: USAGE, code: 0 };
  }
  return {
    stream: 'stderr',
    text: `export-segments takes no arguments; it reads its settings from the environment\n\n${USAGE}`,
    code: 2,
  };
}

/** The environment variables the command reads. */
const EXPORT_VARIABLES: readonly string[] = [
  'CR_EXPORT_ROOT',
  'CR_EXPORT_OUT',
  'CR_EXPORT_FORMAT',
  'CR_EXPORT_NAMESPACE',
];

/** Parse + validate config from an environment map. Throws a {@link ValidationError} on misconfiguration. */
export function parseConfig(env: Record<string, string | undefined>): ExportConfig {
  // A misspelt `CR_EXPORT_NAMSPACE` would read as no namespace filter and export every namespace.
  const unknown = Object.keys(env).filter(
    (name) => name.startsWith('CR_EXPORT_') && !EXPORT_VARIABLES.includes(name),
  );
  if (unknown.length > 0) {
    const which =
      unknown.length > 1
        ? `${unknown.join(', ')} are not settings export-segments takes.`
        : `${unknown[0]} is not a setting export-segments takes.`;
    throw new ValidationError(
      `${which} It takes ${EXPORT_VARIABLES.join(', ')}; run export-segments --help`,
    );
  }
  const root = env.CR_EXPORT_ROOT;
  if (root === undefined || root === '') {
    throw new ValidationError(
      "CR_EXPORT_ROOT is not set: the directory that holds the store's storage/ and registry/. " +
        'export-segments also needs CR_EXPORT_OUT; run export-segments --help',
    );
  }
  const out = env.CR_EXPORT_OUT;
  if (out === undefined || out === '') {
    throw new ValidationError(
      'CR_EXPORT_OUT is not set: the directory to write the dump to. ' +
        'export-segments also needs CR_EXPORT_ROOT; run export-segments --help',
    );
  }
  const format = env.CR_EXPORT_FORMAT || 'roaring'; // '' (an unset shell var) is the default, as the namespace's is
  if (format !== 'roaring' && format !== 'ndjson') {
    throw new ValidationError(`CR_EXPORT_FORMAT must be "roaring" or "ndjson"; got ${format}`);
  }
  const namespace = env.CR_EXPORT_NAMESPACE || undefined; // treat '' (an unset shell var) as "no filter"
  return { root, out, format, namespace };
}

/**
 * Make `dir` (a namespace directory under `out`) if it is not there, and refuse to write into one the exporter could
 * not have made: a symlink, anything that is not a directory, one owned by another user, or one that group or others
 * can reach (the exporter makes `0o700`). A directory an earlier run of it left passes. Without this a directory
 * planted in a shared output location would receive the dump, or a symlink in it would send the dump elsewhere.
 */
async function ensureOwnDirectory(out: string, part: string, madeHere: Set<string>): Promise<void> {
  const dir = join(out, part);
  await checkOutDirectory(out);
  await mkdir(out, { recursive: true, mode: 0o700 });
  try {
    await mkdir(dir, { mode: 0o700 });
    madeHere.add(part);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  // The path exists. A directory of exactly this name is this run's or an earlier run's. When none is, the filesystem
  // opened another namespace's folder for this name (letter case), and the two would share it.
  if (!madeHere.has(part) && !(await readdir(out)).includes(part)) {
    throw new ValidationError(
      `the namespace folder for ${JSON.stringify(part)} is another namespace's folder on this filesystem ` +
        '(names that differ only by letter case are one folder here): ' +
        'its segments are refused rather than written into it',
    );
  }
  madeHere.add(part);
  const found = await lstat(dir);
  const refuse = (why: string): never => {
    throw new ValidationError(`the export directory is not one this tool made: ${why}`);
  };
  if (found.isSymbolicLink()) refuse('a namespace directory is a symbolic link');
  if (!found.isDirectory()) refuse('a namespace path is not a directory');
  if (process.getuid !== undefined) {
    if (found.uid !== process.getuid()) refuse('a namespace directory belongs to another user');
    if ((found.mode & 0o077) !== 0) refuse('a namespace directory is open to group or others');
  }
}

/**
 * The output directory itself, when it already exists: refused when it is a symlink (it would send the dump, which holds
 * every id in the clear, wherever it points) or not a directory. `lstat` of the resolved path, so `link/` and `link/.`
 * are caught too. Its mode and owner are not checked: the files in it are `0o600` and the namespace directories `0o700`.
 * A path that does not exist yet is made by the export, and passes.
 */
async function checkOutDirectory(out: string): Promise<void> {
  let found: Stats;
  try {
    found = await lstat(resolve(out));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const refuse = (why: string): never => {
    throw new ValidationError(`the output directory is refused: ${why}`);
  };
  if (found.isSymbolicLink()) refuse('it is a symbolic link');
  if (!found.isDirectory()) refuse('it is not a directory');
}

/** The manifest's file name, at the top of the output directory. */
const MANIFEST_NAME = 'manifest.json';

/**
 * A file's identity on its filesystem, `device:inode`: the same for every name the filesystem opens it by. An inode
 * of 0 (or any identity the platform cannot give) is `null`, unknown: it would name unrelated files alike.
 */
const identityOf = (stat: { dev?: bigint; ino?: bigint }): string | null =>
  typeof stat.dev === 'bigint' && typeof stat.ino === 'bigint' && stat.ino !== 0n
    ? `${stat.dev}:${stat.ino}`
    : null;

/**
 * A path in the form Windows and macOS compare it by, per segment: Unicode NFC, letter case folded, and trailing dots
 * and spaces dropped. Two paths with one folded form may be one file.
 */
const foldedPath = (path: string): string =>
  path
    .split(sep)
    .map((part) =>
      part
        .normalize('NFC')
        .toLowerCase()
        .replace(/[. ]+$/, ''),
    )
    .join(sep);

/**
 * A filesystem {@link ExportSink}. Writes each segment to a **unique** `<segment><ext>.<uuid>.part` temp
 * (`O_EXCL` create, mode `0o600`) and atomically renames it into `<out>/<namespace>/<segment><ext>` on `close()`, so a
 * half-written file never masquerades as complete and concurrent exports to the same dir can't clobber one another
 * mid-write. The commit overwrites a file an earlier run left, as documented, but never one this run wrote: each temp's
 * device and inode are recorded when it is opened (a rename keeps the inode), and a commit whose target is one of them
 * is another segment of this run that the filesystem maps to the same file, so it is refused with a `ValidationError`
 * (the segment goes to `failed`, its temp is removed and the first file stays as written). Where the platform gives no
 * identity (an inode of 0), the run compares names instead: it keeps the path of every file it committed in a folded
 * form (see `foldedPath`) and refuses a target whose folded form it already took. Commits run one at a time, so the
 * look at the target and the rename of one never interleave with another's. What remains is another process writing
 * the same directory at the same moment, which this check cannot see. Uses a `FileHandle` (not `createWriteStream`) so
 * an I/O fault **rejects the write** rather than emitting an unhandled `'error'` event that would crash the process,
 * and loops on short writes so a partial `write()` never truncates the output. Artifacts are **owner-only** (dir
 * `0o700`, files `0o600`) — cleartext.
 *
 * A namespace named `manifest.json`, in any letter case, is refused with a `ValidationError`, so each of its segments
 * lands in `failed`: its directory would take the manifest's path. A namespace whose folder is another namespace's on
 * this filesystem (a letter-case variant) is refused the same way. Aborting a segment also
 * removes its namespace directory when that leaves it empty.
 */
export function fsSink(out: string): ExportSink {
  // The namespace folders this sink made or found, by exact name, so a later name that opens one of them is told apart.
  const madeHere = new Set<string>();
  // The identity of every file this run created, kept after its commit, and the tail of the commit queue.
  const owned = new Set<string>();
  // The folded path of every file this run committed: the check where the platform gives no identity.
  const committedNames = new Set<string>();
  let commits: Promise<unknown> = Promise.resolve();
  return {
    async open(ref: SegmentRef, ext: string) {
      // Names may contain `:`; a path may not. On Windows `dedup:2026-08-01.roaring` names an NTFS alternate
      // data stream on a file called `dedup` — the rename SUCCEEDS, the segment is recorded in the manifest
      // rather than `failed[]`, and `readdir` never lists it. A dump whose whole value is being a faithful
      // copy would then assert success over data an ordinary file copy will not carry. Same encoding the
      // LocalFs drivers use, so an export is diffable against the store it came from.
      // `namespacePathPart`, not `encodeNameForPath(ns ?? '_default')`: the sentinel is emitted literally
      // while a caller's namespace is encoded, so a segment in a namespace actually named `_default`
      // does not land in the same directory as the un-namespaced ones.
      const part = namespacePathPart(ref.namespace);
      // The manifest is a file at the top of `out`, so a namespace directory of that name would take its place.
      if (part.toLowerCase() === MANIFEST_NAME) {
        throw new ValidationError(
          `a namespace named ${MANIFEST_NAME} (in any letter case) cannot be exported to a directory: its folder would be the manifest's path`,
        );
      }
      const dir = join(out, part);
      await ensureOwnDirectory(out, part, madeHere);
      const finalPath = join(dir, `${encodeNameForPath(ref.segment)}${ext}`);
      const tmpPath = `${finalPath}.${randomUUID()}.part`;
      const handle = await open(tmpPath, 'wx', 0o600); // wx = create-exclusive; unique name ⇒ no collision
      let identity: string | null;
      try {
        identity = identityOf(await handle.stat({ bigint: true }));
      } catch (err) {
        await handle.close().catch(() => {});
        await rm(tmpPath, { force: true });
        throw err;
      }
      if (identity !== null) owned.add(identity);
      const forget = (): void => {
        if (identity !== null) owned.delete(identity);
      };
      return {
        async write(bytes: Uint8Array): Promise<void> {
          // Loop until every byte lands — FileHandle.write may do a short write; it rejects on I/O error (no
          // stray 'error' event → no process crash).
          let off = 0;
          while (off < bytes.length) {
            const { bytesWritten } = await handle.write(bytes, off, bytes.length - off);
            if (bytesWritten === 0) throw new Error('export write made no progress');
            off += bytesWritten;
          }
        },
        async close(): Promise<void> {
          try {
            await handle.close();
          } catch (err) {
            // The caller records the fault and does not abort this segment, so nothing else removes the temp.
            forget();
            await rm(tmpPath, { force: true });
            throw err;
          }
          const commit = async (): Promise<void> => {
            let committed = false;
            try {
              const taken = await lstat(finalPath, { bigint: true }).catch(() => null);
              const takenIdentity = taken === null ? null : identityOf(taken);
              // With an identity on both sides the inodes decide; otherwise the names do, even when nothing is at
              // the target yet (the identity of the file on the other side cannot be told).
              const byName = identity === null || (taken !== null && takenIdentity === null);
              const sameFile = byName
                ? committedNames.has(foldedPath(finalPath))
                : takenIdentity !== null && owned.has(takenIdentity);
              if (sameFile) {
                throw new ValidationError(
                  'another segment of this run is already at the path of this segment (names that differ only by ' +
                    'letter case are one file on some filesystems): it is left as ' +
                    'written, and this segment is refused rather than written over it',
                );
              }
              await rename(tmpPath, finalPath);
              committed = true;
              committedNames.add(foldedPath(finalPath));
            } finally {
              if (!committed) forget(); // its temp is removed below, and the inode may be reused
              await rm(tmpPath, { force: true }); // the temp goes on every path: a refusal or a fault
            }
          };
          const turn = commits.then(commit, commit);
          commits = turn.catch(() => undefined);
          await turn;
        },
        async abort(): Promise<void> {
          // Discard the partial; best-effort so a failing cleanup never masks the caller's original fault.
          await handle.close().catch(() => {});
          await rm(tmpPath, { force: true });
          forget();
          // Only an empty directory goes; one holding files is left alone, and any other fault is the caller's to see.
          // A folder removed is no longer this run's: the filesystem may give its name to another namespace's folder.
          await rmdir(dir).then(
            () => {
              madeHere.delete(part);
            },
            (err: NodeJS.ErrnoException) => {
              if (err.code === 'ENOENT') madeHere.delete(part);
              else if (err.code !== 'ENOTEMPTY' && err.code !== 'EEXIST') throw err;
            },
          );
        },
      };
    },
  };
}

/**
 * Refuse a root that is not a store's: one that does not exist (a typo) or holds nothing (a mount point whose volume is
 * not mounted) would export nothing and report a finished run with no data in it.
 */
async function requireStoreRoot(root: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    throw new ValidationError('CR_EXPORT_ROOT does not name a directory that can be read');
  }
  if (entries.length === 0) {
    throw new ValidationError(
      'CR_EXPORT_ROOT is empty: it holds no store (an unmounted volume, or the wrong directory)',
    );
  }
}

const log = (obj: unknown): void => {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
};

/** CLI entry: build a LocalFs store, export every enumerated segment, then write the manifest. */
export async function main(
  env: Record<string, string | undefined> = process.env,
  now: () => number = () => Date.now(),
): Promise<ExportManifest> {
  const config = parseConfig(env);
  await requireStoreRoot(config.root);
  const storage = new LocalFsStorage(config.root);
  const store = new CloudRoaring({ storage });
  // Before anything is removed or written: the manifest removal below would otherwise follow a symlinked output path.
  await checkOutDirectory(config.out);

  // An earlier run's manifest goes before anything of this run is written: its presence marks a finished run, and one
  // left in place would mark this run finished, with the earlier run's counts, if this one stopped part way.
  const priorManifest = await lstat(join(config.out, MANIFEST_NAME)).catch(() => null);
  if (priorManifest?.isDirectory() === true) {
    // Not removed here: it is a directory of someone's files, and only a person can say it holds nothing they want.
    throw new ValidationError(
      `${join(config.out, MANIFEST_NAME)} is a directory, so the manifest cannot be written there: ` +
        'remove or rename it, or export to a fresh directory',
    );
  }
  await rm(join(config.out, MANIFEST_NAME), { force: true });
  const manifest = await store.exportSegments(fsSink(config.out), {
    format: config.format,
    namespace: config.namespace,
  });

  // The manifest is written LAST (after every segment file is committed), so its presence marks a finished run —
  // and it's written the same atomic (temp→rename) way, so the marker itself can't be torn by a crash mid-write.
  // Owner-only (0o600) — the dump is cleartext. (A finished run may still have skipped unreadable segments — see
  // `manifest.failed`.)
  await mkdir(config.out, { recursive: true, mode: 0o700 });
  const manifestPath = join(config.out, 'manifest.json');
  const manifestTmp = `${manifestPath}.${randomUUID()}.part`;
  await writeFile(
    manifestTmp,
    `${JSON.stringify({ generatedAt: new Date(now()).toISOString(), ...manifest }, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600, flag: 'wx' },
  );
  try {
    await rename(manifestTmp, manifestPath);
  } catch (err) {
    await rm(manifestTmp, { force: true });
    throw err;
  }
  // Log AGGREGATES only — never per-segment names/counts (a segment name can encode sensitive purpose, and stdout
  // is captured by CI/journald/docker, which don't honor the 0o600 boundary). The detail lives in the manifest.
  log({
    event: 'export',
    out: config.out,
    version: manifest.version,
    format: manifest.format,
    totalSegments: manifest.totalSegments,
    totalIds: manifest.totalIds,
    failed: manifest.failed.length,
    skipped: manifest.skipped.length,
  });
  return manifest;
}

/**
 * Was this module executed as the CLI, rather than imported?
 *
 * Compared as URLs because `process.argv[1]` is a path and `import.meta.url` is a `file:` URL, so a string
 * compare would never match — and through `realpathSync`, which is the part that was missing.
 *
 * Node resolves a module's `import.meta.url` through symlinks but leaves `process.argv[1]` exactly as it was
 * typed. Every normal installation puts a SYMLINK at `node_modules/.bin/export-segments`, and that is the
 * path `npx` and every npm script invoke, so the two sides disagreed and the guard was false: the CLI exited
 * 0 having done nothing at all. Running the real file worked, which is why it looked fine here — pnpm writes
 * shell shims that exec the real path, so the repo's own package manager hid it while npm and yarn-classic
 * users got silence.
 *
 * BOTH comparisons are kept, because `--preserve-symlinks-main` inverts which one holds. That flag tells
 * Node not to resolve the main entry, so `import.meta.url` becomes the symlink path while `realpathSync`
 * still returns the real one — the same mismatch, the other way round, and the same silent exit-0 no-op.
 * Some monorepo and bundler setups put it in `NODE_OPTIONS` globally. The literal comparison is the original
 * condition, which was only ever too NARROW: it matches when this module IS the unresolved entry, so adding
 * it back as a disjunct widens without creating a way to run on import.
 *
 * `realpathSync` can throw, and none of those cases mean "run the CLI", so they resolve to false. The one
 * that genuinely reaches the catch is `node -` (a script on stdin), where `argv[1]` is the literal string
 * `"-"` and resolving it raises `ENOENT`. (Under `node --eval` there is no `argv[1]` at all, so the early
 * return above handles that one.)
 */
function invokedAsCli(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return (
      import.meta.url === pathToFileURL(entry).href ||
      import.meta.url === pathToFileURL(realpathSync(entry)).href
    );
  } catch {
    return false;
  }
}

if (invokedAsCli()) {
  const answer = answerArgs(process.argv.slice(2));
  if (answer !== undefined) {
    process[answer.stream].write(answer.text);
    process.exitCode = answer.code;
  } else {
    runCli();
  }
}

function runCli(): void {
  main()
    .then((manifest) => {
      if (manifest.failed.length > 0) {
        // The run finished and the manifest is written, but some segments couldn't be read — signal it non-zero.
        process.stderr.write(
          `${manifest.failed.length} segment(s) failed to export; see manifest.json "failed"\n`,
        );
        process.exitCode = 1;
      }
    })
    .catch((err: unknown) => {
      process.stderr.write(`${(err as Error).message}\n`);
      process.exit(1);
    });
}
