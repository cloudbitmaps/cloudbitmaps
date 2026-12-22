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
    const root = tree({
      core: { name: '@x/core' },
      a: { name: 'a', dependencies: { '@x/core': 'workspace:*' } },
      b: { name: 'b', dependencies: { ghost: 'workspace:*' } },
    });
    expect(() => linkWorkspacePackages(root)).toThrow(
      /b: dependencies\.ghost is "workspace:\*", but no package/,
    );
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
    // Five packages depend on core, and none on another.
    expect(made).toHaveLength(5);
    for (const line of made) expect(line).toMatch(/@cloudbitmaps\/core -> \.\.\/\.\.\/\.\.\/core$/);
  });
});
