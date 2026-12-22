#!/usr/bin/env node
'use strict';

// Links each workspace package to the workspace packages it depends on, with no install.
//
// `pnpm pack` writes the exact version of a `workspace:*` dependency into the packed `package.json`, and it finds
// that version by following the dependency's link in the package's `node_modules`; with no link it stops with
// `ERR_PNPM_CANNOT_RESOLVE_WORKSPACE_PROTOCOL`. An install makes the link, and an install fetches every
// dependency of the repository. The release's `pack` job runs no dependency code, so it makes only the links the
// pack reads: for each package, a symbolic link to each workspace package its manifest names with a `workspace:`
// range. Nothing else is placed in a `node_modules`.
//
// It refuses a package folder that already has a `node_modules` (a fresh checkout has none, and an install
// beside the links would be code from the dependencies), a `workspace:` dependency that names no package of the
// workspace, and a tree with no package. It imports only Node's own modules.
//
// Usage: node scripts/link-workspace-packages.cjs   (from the repository root, or `LINK_WORKSPACE_ROOT=<dir>`)

const { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } = require('node:fs');
const { dirname, join, relative, resolve } = require('node:path');

const FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

/** Every package folder of the workspace, `{ dir, manifest }` each. */
function readWorkspace(root) {
  const base = join(root, 'packages');
  if (!existsSync(base)) return [];
  const found = [];
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = join(base, entry.name, 'package.json');
    if (!existsSync(manifestPath)) continue;
    found.push({
      dir: join(base, entry.name),
      manifest: JSON.parse(readFileSync(manifestPath, 'utf8')),
    });
  }
  return found;
}

/**
 * Make the links. Returns the list of `from -> to` pairs it made, relative to `root`. Throws an `Error` that says
 * what is wrong on a refusal; nothing is linked before every package has been checked.
 */
function linkWorkspacePackages(root) {
  const packages = readWorkspace(root);
  if (packages.length === 0) throw new Error(`no package under ${join(root, 'packages')}`);
  const byName = new Map(packages.map((p) => [p.manifest.name, p]));
  const links = [];
  for (const pkg of packages) {
    if (existsSync(join(pkg.dir, 'node_modules'))) {
      throw new Error(
        `${relative(root, pkg.dir)} already has a node_modules; this runs on a fresh checkout`,
      );
    }
    for (const field of FIELDS) {
      for (const [name, range] of Object.entries(pkg.manifest[field] ?? {})) {
        if (typeof range !== 'string' || !range.startsWith('workspace:')) continue;
        const target = byName.get(name);
        if (target === undefined) {
          throw new Error(
            `${pkg.manifest.name}: ${field}.${name} is "${range}", but no package of the workspace is named ${name}`,
          );
        }
        links.push({ from: join(pkg.dir, 'node_modules', name), to: target.dir });
      }
    }
  }
  const made = new Set();
  for (const { from, to } of links) {
    if (made.has(from)) continue;
    made.add(from);
    mkdirSync(dirname(from), { recursive: true });
    symlinkSync(relative(dirname(from), to), from, 'dir');
  }
  return links.map(({ from, to }) => `${relative(root, from)} -> ${relative(dirname(from), to)}`);
}

if (require.main === module) {
  const root = process.env.LINK_WORKSPACE_ROOT
    ? resolve(process.env.LINK_WORKSPACE_ROOT)
    : resolve(__dirname, '..');
  try {
    const made = linkWorkspacePackages(root);
    for (const line of made) console.log(`linked ${line}`);
    console.log(`link-workspace-packages: ${made.length} link(s)`);
  } catch (err) {
    console.error(`link-workspace-packages: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

module.exports = { linkWorkspacePackages, readWorkspace };
