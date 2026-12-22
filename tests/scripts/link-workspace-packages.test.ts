import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Guards `scripts/link-workspace-packages.cjs`, which gives the release's `pack` job the one thing `pnpm pack` reads
// from `node_modules` (the link to a workspace package a `workspace:*` range names) without an install. Each
// refusal is planted, and the real workspace is the look-alike that must link as an install would.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = join(ROOT, 'scripts', 'link-workspace-packages.cjs');
const { linkWorkspacePackages } = createRequire(import.meta.url)(SCRIPT) as {
  linkWorkspacePackages: (root: string) => string[];
};

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tree(manifests: Record<string, Record<string, unknown>>): string {
  const root = mkdtempSync(join(tmpdir(), 'cbm-link-'));
  dirs.push(root);
  for (const [dir, manifest] of Object.entries(manifests)) {
    mkdirSync(join(root, 'packages', dir), { recursive: true });
    writeFileSync(join(root, 'packages', dir, 'package.json'), JSON.stringify(manifest));
  }
  return root;
}

describe('link-workspace-packages', () => {
  it('links a dependent to the package its workspace range names, by a relative link', () => {
    const root = tree({
      core: { name: '@x/core' },
      s3: { name: '@x/s3', dependencies: { '@x/core': 'workspace:*', other: '^1.0.0' } },
    });
    expect(linkWorkspacePackages(root)).toEqual([
      'packages/s3/node_modules/@x/core -> ../../../core',
    ]);
    const link = join(root, 'packages', 's3', 'node_modules', '@x', 'core');
    expect(readlinkSync(link)).toBe('../../../core');
    expect(JSON.parse(readFileSync(join(link, 'package.json'), 'utf8')).name).toBe('@x/core');
  });

  it('places nothing but the links: no registry dependency, no other folder', () => {
    const root = tree({
      core: { name: '@x/core' },
      s3: { name: '@x/s3', dependencies: { '@x/core': 'workspace:*', other: '^1.0.0' } },
    });
    linkWorkspacePackages(root);
    expect(readdirSync(join(root, 'packages', 's3', 'node_modules'))).toEqual(['@x']);
    expect(existsSync(join(root, 'packages', 'core', 'node_modules'))).toBe(false);
    expect(existsSync(join(root, 'packages', 's3', 'node_modules', 'other'))).toBe(false);
  });

  it('links every field a pack rewrites, once per dependency', () => {
    const root = tree({
      core: { name: '@x/core' },
      tools: {
        name: '@x/tools',
        peerDependencies: { '@x/core': 'workspace:^' },
        devDependencies: { '@x/core': 'workspace:*' },
      },
    });
    expect(linkWorkspacePackages(root)).toHaveLength(2);
    expect(readdirSync(join(root, 'packages', 'tools', 'node_modules', '@x'))).toEqual(['core']);
  });

  it('links nothing when no manifest has a workspace range', () => {
    const root = tree({ a: { name: 'a' }, b: { name: 'b', dependencies: { a: '^1.0.0' } } });
    expect(linkWorkspacePackages(root)).toEqual([]);
    expect(existsSync(join(root, 'packages', 'b', 'node_modules'))).toBe(false);
  });

  it('refuses a workspace range that names no package of the workspace, and links nothing', () => {
    // `b` lists a good range before the bad one, so a script that linked as it went would have made `b`'s link
    // before it reached the ghost, whatever order the folders are read in.
    const root = tree({
      core: { name: '@x/core' },
      a: { name: 'a', dependencies: { '@x/core': 'workspace:*' } },
      b: { name: 'b', dependencies: { '@x/core': 'workspace:*', ghost: 'workspace:*' } },
    });
    expect(() => linkWorkspacePackages(root)).toThrow(
      /b: dependencies\.ghost is "workspace:\*", but no package/,
    );
    expect(existsSync(join(root, 'packages', 'b', 'node_modules'))).toBe(false);
    expect(existsSync(join(root, 'packages', 'a', 'node_modules'))).toBe(false);
  });

  it('refuses a package folder that already has a node_modules', () => {
    const root = tree({
      core: { name: '@x/core' },
      s3: { name: '@x/s3', dependencies: { '@x/core': 'workspace:*' } },
    });
    mkdirSync(join(root, 'packages', 'core', 'node_modules'));
    expect(() => linkWorkspacePackages(root)).toThrow(/packages\/core already has a node_modules/);
  });

  it('refuses a tree with no package', () => {
    const root = mkdtempSync(join(tmpdir(), 'cbm-link-empty-'));
    dirs.push(root);
    expect(() => linkWorkspacePackages(root)).toThrow(/no package under/);
    mkdirSync(join(root, 'packages'));
    expect(() => linkWorkspacePackages(root)).toThrow(/no package under/);
  });

  it('runs as a command: exit 0 with one line per link, exit 1 with the reason on a refusal', () => {
    const root = tree({
      core: { name: '@x/core' },
      s3: { name: '@x/s3', dependencies: { '@x/core': 'workspace:*' } },
    });
    const ok = spawnSync('node', [SCRIPT], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', LINK_WORKSPACE_ROOT: root },
    });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain('linked packages/s3/node_modules/@x/core -> ../../../core');
    // A second run finds the first run's node_modules and refuses.
    const again = spawnSync('node', [SCRIPT], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', LINK_WORKSPACE_ROOT: root },
    });
    expect(again.status).toBe(1);
    expect(again.stderr).toMatch(/link-workspace-packages: .*already has a node_modules/);
  });

  it("links the repository's own workspace the way an install would", () => {
    const root = mkdtempSync(join(tmpdir(), 'cbm-link-real-'));
    dirs.push(root);
    for (const d of readdirSync(join(ROOT, 'packages'))) {
      mkdirSync(join(root, 'packages', d), { recursive: true });
      writeFileSync(
        join(root, 'packages', d, 'package.json'),
        readFileSync(join(ROOT, 'packages', d, 'package.json')),
      );
    }
    const made = linkWorkspacePackages(root);
    // One link per workspace dependency the manifests declare, and each is to core.
    const declared = readdirSync(join(root, 'packages')).flatMap((d) => {
      const manifest = JSON.parse(
        readFileSync(join(root, 'packages', d, 'package.json'), 'utf8'),
      ) as Record<string, Record<string, string> | undefined>;
      const found: string[] = [];
      for (const field of [
        'dependencies',
        'devDependencies',
        'peerDependencies',
        'optionalDependencies',
      ]) {
        for (const [name, range] of Object.entries(manifest[field] ?? {}))
          if (range.startsWith('workspace:')) found.push(`${d}:${name}`);
      }
      return found;
    });
    expect(declared.length).toBeGreaterThan(1);
    expect(declared.every((d) => d.endsWith(':@cloudbitmaps/core'))).toBe(true);
    expect(made).toHaveLength(declared.length);
    for (const line of made) expect(line).toMatch(/@cloudbitmaps\/core -> \.\.\/\.\.\/\.\.\/core$/);
  });

  describe('with the real pnpm and no install', () => {
    // These run the very tool the release runs, so they run only under the pnpm the root manifest pins (CI
    // installs that one); another pnpm on PATH would test a different resolver.
    const pinned = (
      JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { packageManager: string }
    ).packageManager.replace(/^pnpm@/, '');
    const found = spawnSync('pnpm', ['--version'], { encoding: 'utf8' });
    const hasPnpm = found.status === 0 && found.stdout.trim() === pinned;
    // The flags the release's pack step gives `pnpm pack`, read from the workflow so this runs what the release runs.
    const workflow = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
    const packFlags = /pnpm pack ((?:--config\.\S+ )+)--pack-destination/
      .exec(workflow)?.[1]
      ?.trim()
      .split(' ');

    /**
     * A two-package workspace (`b` depends on `a` by `workspace:*`, and has a `prepack`), linked by the script
     * unless `link` is false.
     */
    function packB(
      withWorkspaceFile: boolean,
      link = true,
    ): {
      status: number | null;
      out: string;
      root: string;
      dependencies?: Record<string, string>;
    } {
      const root = mkdtempSync(join(tmpdir(), 'cbm-link-pack-'));
      dirs.push(root);
      if (withWorkspaceFile) {
        writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
      }
      const write = (name: string, manifest: Record<string, unknown>) => {
        mkdirSync(join(root, 'packages', name, 'dist'), { recursive: true });
        writeFileSync(
          join(root, 'packages', name, 'dist', 'index.js'),
          `module.exports = '${name}';\n`,
        );
        writeFileSync(
          join(root, 'packages', name, 'package.json'),
          JSON.stringify({ name, version: '2.3.4', files: ['dist'], ...manifest }),
        );
      };
      write('a', {});
      write('b', {
        dependencies: { a: 'workspace:*' },
        // A build that would run the dependencies: with scripts off it must not run.
        scripts: { prepack: "node -e \"require('fs').writeFileSync('prepack-ran', 'yes')\"" },
      });
      const env = {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? tmpdir(),
        COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
        LINK_WORKSPACE_ROOT: root,
      };
      if (link) {
        const linked = spawnSync('node', [SCRIPT], { encoding: 'utf8', env });
        expect(linked.status, linked.stderr).toBe(0);
      }
      const dest = join(root, 'out');
      mkdirSync(dest);
      const pack = spawnSync('pnpm', ['pack', ...(packFlags ?? []), '--pack-destination', dest], {
        encoding: 'utf8',
        env,
        cwd: join(root, 'packages', 'b'),
      });
      const out = `${pack.stdout}${pack.stderr}`;
      const [tarball] = readdirSync(dest);
      if (pack.status !== 0 || tarball === undefined) return { status: pack.status, out, root };
      const manifest = JSON.parse(
        spawnSync('tar', ['-xzOf', join(dest, tarball), 'package/package.json'], {
          encoding: 'utf8',
        }).stdout,
      ) as { dependencies: Record<string, string> };
      return { status: pack.status, out, root, dependencies: manifest.dependencies };
    }

    it('reads the pack flags from the release workflow', () => {
      expect(packFlags).toContain('--config.ignore-scripts=true');
    });

    // Skipped unless `pnpm --version` equals the pinned `packageManager` version (reason above).
    it.skipIf(!hasPnpm)(
      'packs a package whose dependency is a workspace range at the exact version, running no script',
      () => {
        const r = packB(true);
        expect(r.status, r.out).toBe(0);
        expect(r.dependencies).toEqual({ a: '2.3.4' });
        expect(existsSync(join(r.root, 'packages', 'b', 'prepack-ran'))).toBe(false);
      },
      60_000,
    );

    it.skipIf(!hasPnpm)(
      'with no workspace file, the links are what let the range resolve and the package pack',
      () => {
        const r = packB(false);
        expect(r.status, r.out).toBe(0);
        expect(r.dependencies).toEqual({ a: '2.3.4' });
      },
      60_000,
    );

    it.skipIf(!hasPnpm)(
      'with no workspace file and no links, the pack fails: the links are needed',
      () => {
        const r = packB(false, false);
        expect(r.status, r.out).not.toBe(0);
        expect(r.out).toContain('ERR_PNPM_CANNOT_RESOLVE_WORKSPACE_PROTOCOL');
      },
      60_000,
    );

    // Observed under the pinned pnpm: a workspace file alone resolves the range without the links.
    it.skipIf(!hasPnpm)(
      'with the workspace file present, the pack succeeds even with no links',
      () => {
        const r = packB(true, false);
        expect(r.status, r.out).toBe(0);
        expect(r.dependencies).toEqual({ a: '2.3.4' });
      },
      60_000,
    );
  });
});
