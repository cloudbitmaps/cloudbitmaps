'use strict';
/*
 * The detector behind "nothing in `tests/`, `bench/` or `scripts/` loads the native `roaring` package", kept apart from
 * the test that applies it so `tests/arch/no-roaring-import.test.ts` can fire it at planted inputs, in both directions.
 *
 * Two halves, because each covers what the other cannot:
 *
 *   FILES      a source file's tree (the TypeScript parser, through `js-tokens.cjs`) is searched for a module
 *              specifier that is `roaring` or a subpath of it, in the places a specifier can stand: `import ... from`,
 *              `export ... from`, `import 'roaring'`, `import x = require('roaring')`, `import('roaring')`,
 *              `import('roaring').T` in a type, and a call of a require-shaped function (`require`, `require_`,
 *              `createRequire(...)`'s result, `require.resolve`, `import.meta.resolve`, a test runner's `importActual` and
 *              `requireActual`) whose first argument is that string. A string that
 *              merely holds such code, a comment, and the workspace package's short name (`packageOf('roaring')` names
 *              `packages/roaring`, not the native package) are not imports and are not reported.
 *   MANIFESTS  a `package.json` that names `roaring` as a dependency, an override or a build-script allowance, and a
 *              lockfile that holds a `roaring` package or importer entry. Nothing can load the package without one,
 *              so this half also covers an import hidden behind an alias this detector does not know (`const r =
 *              createRequire(url); r('roaring')`).
 *
 * Out of scope: a specifier built by concatenation, and a package installed outside the repository (the live check
 * installs `roaring` in a throwaway folder, which is why `scripts/oracle/` is not scanned).
 */
const ts = require('typescript');
const { parse } = require('./js-tokens.cjs');

/** Whether `value` is the native package or one of its subpaths. `@cloudbitmaps/roaring` and `./roaring/x` are not. */
function isRoaringSpecifier(value) {
  return value === 'roaring' || value.startsWith('roaring/');
}

const isString = (node) =>
  node !== undefined &&
  (node.kind === ts.SyntaxKind.StringLiteral ||
    node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral);

/** The name a callee ends in: `require` for `require`, `x.require`, and `createRequire` for `module.createRequire`. */
function calleeName(callee) {
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

/** `require`, `require_`, `createRequire`, `requireActual` (a test runner's), and `importActual`. */
const REQUIRE_SHAPED = /^(?:_*(?:create)?require|importActual$)/i;

/**
 * Whether a call's callee is shaped like a loader: `require`, `require_`, `require.resolve`, or the result of a call
 * of a require-shaped function (`createRequire(url)('roaring')`, `createRequire(url).resolve('roaring')`). Any other
 * name (`packageOf`, `includes`, `join`) is not a loader, whatever its argument.
 */
function isLoader(callee) {
  if (ts.isCallExpression(callee)) return REQUIRE_SHAPED.test(calleeName(callee.expression) ?? '');
  if (ts.isParenthesizedExpression(callee)) return isLoader(callee.expression);
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'resolve') {
    return (
      isLoader(callee.expression) ||
      isRequireShapedValue(callee.expression) ||
      ts.isMetaProperty(callee.expression)
    );
  }
  return REQUIRE_SHAPED.test(calleeName(callee) ?? '');
}

/** `require` or `require_` used as a value (the object of `.resolve`). */
function isRequireShapedValue(node) {
  return ts.isIdentifier(node) && REQUIRE_SHAPED.test(node.text);
}

/** The `roaring` specifiers `source` imports or requires. `fileName` only picks the parser's script kind. */
function findRoaringImports(source, fileName = 'input.ts') {
  const kind = /\.tsx$/.test(fileName)
    ? ts.ScriptKind.TSX
    : /\.[cm]?ts$/.test(fileName)
      ? ts.ScriptKind.TS
      : ts.ScriptKind.JS;
  const found = [];
  const note = (node) => {
    if (isString(node) && isRoaringSpecifier(node.text)) found.push(node.text);
  };
  const walk = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) note(node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) note(node.expression);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      note(node.argument.literal);
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || isLoader(node.expression)) {
        note(node.arguments[0]);
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(parse(source, kind));
  return [...new Set(found)];
}

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

/** The places in a `package.json` text that name the native package, each as a short description. */
function manifestRoaringUses(text) {
  const manifest = JSON.parse(text);
  const uses = [];
  for (const field of DEPENDENCY_FIELDS) {
    if (manifest[field] && Object.hasOwn(manifest[field], 'roaring')) uses.push(field);
  }
  const pnpm = manifest.pnpm ?? {};
  for (const key of Object.keys({ ...manifest.overrides, ...pnpm.overrides })) {
    // `roaring`, `roaring@2`, and `roaring>node-gyp` all force something under the native package.
    if (/^roaring(?:[@>]|$)/.test(key)) uses.push(`override ${key}`);
  }
  for (const field of [
    'onlyBuiltDependencies',
    'neverBuiltDependencies',
    'ignoredBuiltDependencies',
  ]) {
    if ((pnpm[field] ?? []).includes('roaring')) uses.push(field);
  }
  return uses;
}

/**
 * The lines of a `pnpm-lock.yaml` text that hold a `roaring` entry: an importer's dependency, a `packages:` or
 * `snapshots:` key. Keys of another package whose name merely ends in `roaring` (`packages/roaring:`,
 * `'@cloudbitmaps/roaring'`) start with something else and are not matched.
 */
function lockfileRoaringLines(text) {
  return text
    .split('\n')
    .filter((line) => /^\s*'?roaring(?:@[^:\s']*)?'?:/.test(line))
    .map((line) => line.trim());
}

module.exports = {
  findRoaringImports,
  isRoaringSpecifier,
  manifestRoaringUses,
  lockfileRoaringLines,
};
