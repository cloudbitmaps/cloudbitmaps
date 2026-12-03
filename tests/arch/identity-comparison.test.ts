import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * An encrypted object is named by its size, its footer's CRC and its write id. A comparison of two objects' identity by
 * the footer CRC alone accepts an encrypted object that differs only in its write id, which is the replay the write id
 * exists to stop. This test fails on any comparison (`===`, `!==`, `==`, `!=`) with an operand that reads a name
 * containing `footerCrc` (a variable, a property, or a call's result such as `fingerprintParts(x)?.footerCrc`), and on
 * a membership lookup (`has`, `includes`, `indexOf`, `get`) or a destructuring rename of such a name, unless the
 * function that holds it is one of two named ones, each in its own file: `sameIdentity` in `crbm/fingerprint.ts`, which
 * compares the CRC and the write id together, and `checkedFooter` in `crbm/reader.ts`, which checks a footer's stored
 * CRC against the bytes it covers. The allowance is the file and the function's own name, never what else it mentions,
 * so a function that merely names `writeId`, or one of those names in another file, is still checked.
 *
 * The file is parsed, so comments and strings are not read. It passes: a comparison of whole fingerprints, a
 * comparison of another CRC (`indexCrc`, a payload's CRC), a comparison of a size, and the two allowed functions.
 *
 * Known limits: it reads spellings, not meaning. A CRC copied into a variable with another name by assignment
 * (`const crc = entry.footerCrc`) is not seen once the copy is compared; a destructuring rename is. Both are the cost
 * of a gate that never fires on honest code; the encrypted-replay tests carry the meaning.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

export interface Finding {
  readonly line: number;
  readonly why: string;
}

const isFunctionLike = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isArrowFunction(n) ||
  ts.isFunctionExpression(n) ||
  ts.isConstructorDeclaration(n) ||
  ts.isGetAccessorDeclaration(n);

/** The functions that may compare a footer CRC, each in its own file (relative to the repo root): see the test's header. */
export interface AllowedFunction {
  readonly file: string;
  readonly name: string;
}
export const ALLOWED_FUNCTIONS: readonly AllowedFunction[] = [
  { file: 'packages/core/src/core/crbm/fingerprint.ts', name: 'sameIdentity' },
  { file: 'packages/core/src/core/crbm/reader.ts', name: 'checkedFooter' },
];

const MEMBERSHIP = new Set(['has', 'includes', 'indexOf', 'get']);

export function findCrcOnlyComparisons(
  source: string,
  fileName = 'file.ts',
  allowed: readonly AllowedFunction[] = ALLOWED_FUNCTIONS,
): Finding[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: Finding[] = [];
  /** Whether `node` is itself a footer CRC: a name, or a property of something, that contains `footerCrc`. */
  const isCrc = (node: ts.Node): boolean => {
    let n = node;
    while (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n)) n = n.expression;
    if (ts.isIdentifier(n)) return /footerCrc/i.test(n.text);
    if (ts.isPropertyAccessExpression(n)) return /footerCrc/i.test(n.name.text);
    return false;
  };
  /** An absent value (`undefined`, `null`): a presence check is not an identity comparison. */
  const isAbsent = (node: ts.Node): boolean =>
    node.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(node) && node.text === 'undefined');
  /** The name of the nearest function that holds `node`: its declaration's, or the variable or property it is assigned to. */
  const functionNameOf = (node: ts.Node): string | undefined => {
    for (let p: ts.Node | undefined = node.parent; p !== undefined; p = p.parent) {
      if (!isFunctionLike(p)) continue;
      if (p.name !== undefined && ts.isIdentifier(p.name)) return p.name.text;
      const holder = p.parent;
      if (
        holder !== undefined &&
        ts.isVariableDeclaration(holder) &&
        ts.isIdentifier(holder.name)
      ) {
        return holder.name.text;
      }
      if (holder !== undefined && ts.isPropertyAssignment(holder) && ts.isIdentifier(holder.name)) {
        return holder.name.text;
      }
      // An anonymous function (a callback) belongs to the named one around it.
    }
    return undefined;
  };
  const report = (node: ts.Node, why: string): void => {
    const name = functionNameOf(node);
    if (name !== undefined && allowed.some((a) => a.file === fileName && a.name === name)) return;
    found.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, why });
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      COMPARISONS.has(node.operatorToken.kind) &&
      (isCrc(node.left) || isCrc(node.right)) &&
      !isAbsent(node.left) &&
      !isAbsent(node.right)
    ) {
      report(
        node,
        'compares an object identity by its footer CRC outside the functions that hold it to its write id',
      );
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      MEMBERSHIP.has(node.expression.name.text) &&
      node.arguments.some(isCrc)
    ) {
      report(node, 'looks an object identity up by its footer CRC alone');
    } else if (
      ts.isBindingElement(node) &&
      node.propertyName !== undefined &&
      ts.isIdentifier(node.propertyName) &&
      /footerCrc/i.test(node.propertyName.text) &&
      ts.isIdentifier(node.name) &&
      node.name.text !== node.propertyName.text
    ) {
      report(node, 'renames a footer CRC on destructuring, which hides it from this gate');
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

describe('an object identity is never compared by its footer CRC alone', () => {
  const files = readdirSync(join(ROOT, 'packages')).flatMap((pkg) => {
    try {
      return sourceFiles(join(ROOT, 'packages', pkg, 'src'));
    } catch {
      return [];
    }
  });

  it('finds no such comparison under packages/*/src', () => {
    expect(files.length).toBeGreaterThan(50);
    const offenders = files.flatMap((f) =>
      findCrcOnlyComparisons(readFileSync(f, 'utf8'), relative(ROOT, f).split(sep).join('/')).map(
        (x) => `${relative(ROOT, f)}:${x.line} ${x.why}`,
      ),
    );
    expect(offenders).toEqual([]);
  });

  describe('planted inputs', () => {
    it.each([
      ['a ledger compare', 'function same(a, b) { return a.footerCrc === b.footerCrc; }'],
      ['an inequality', 'const bad = (e, crc) => crc !== e.footerCrc;'],
      [
        'a parsed fingerprint',
        'if (fingerprintParts(s.fingerprint)?.footerCrc !== last.footerCrc) x();',
      ],
      ['a loose equality', 'function f(a, b) { return a.footerCrc == b; }'],
      [
        'a callback of a function that never names the write id',
        'function f(xs, e) { return xs.every((x) => x.footerCrc === e.footerCrc); }',
      ],
      [
        'a CRC-only compare in a function that names the write id elsewhere',
        'function rollback(a, b) { const id = b.writeId; return a.footerCrc === b.footerCrc && id !== undefined; }',
      ],
      [
        'a CRC-only compare in a function that compares the write id elsewhere',
        'function f(a, b) { if (a.writeId !== b.writeId) return false; return a.footerCrc === b.footerCrc; }',
      ],
      ['a membership lookup', 'function f(seen, e) { return seen.has(e.footerCrc); }'],
      ['an includes lookup', 'function f(crcs, e) { return crcs.includes(e.footerCrc); }'],
      [
        'a destructuring rename',
        'function f(e, x) { const { footerCrc: crc } = e; return crc === x; }',
      ],
    ])('fails on %s', (_name, source) => {
      expect(findCrcOnlyComparisons(source).length).toBeGreaterThan(0);
    });

    it('fails on sameIdentity compared by CRC alone in a file that is not the allowed one', () => {
      const source = 'function sameIdentity(a, b) { return a.footerCrc === b.footerCrc; }';
      expect(
        findCrcOnlyComparisons(source, 'packages/core/src/core/other.ts').length,
      ).toBeGreaterThan(0);
      expect(findCrcOnlyComparisons(source, ALLOWED_FUNCTIONS[0]!.file)).toEqual([]);
    });

    it.each([
      [
        'a whole-fingerprint comparison',
        'function f(a, b) { return a.fingerprint === b.fingerprint; }',
      ],
      ['a size comparison', 'function f(a, b) { return a.size === b.size; }'],
      ['another CRC', 'function f(a, b) { return a.indexCrc === b.indexCrc; }'],
      ['a payload CRC against its stored value', 'const ok = crc32c(bytes) === stored;'],
      [
        'sameIdentity, which compares the CRC and the write id together',
        'export function sameIdentity(a, b) { return a.footerCrc === b.footerCrc && a.writeId === b.writeId; }',
      ],
      [
        'a callback inside sameIdentity',
        'function sameIdentity(xs, e) { return xs.every((x) => x.footerCrc === e.footerCrc && x.writeId === e.writeId); }',
      ],
      [
        'checkedFooter verifying the stored CRC',
        'function checkedFooter(footer) { if (crc32c(footer) !== storedFooterCrc) throw new Error(); }',
      ],
      ['a comment', '// a.footerCrc === b.footerCrc\nconst x = 1;'],
      ['a string', "const s = 'a.footerCrc === b.footerCrc';"],
      ['an assignment', 'function f(a) { const footerCrc = a.footerCrc; return footerCrc; }'],
      [
        'a destructuring that keeps the name',
        'function f(e) { const { footerCrc } = e; return footerCrc; }',
      ],
    ])('passes %s', (_name, source) => {
      const file = /checkedFooter/.test(source)
        ? ALLOWED_FUNCTIONS[1]!.file
        : ALLOWED_FUNCTIONS[0]!.file;
      expect(findCrcOnlyComparisons(source, file)).toEqual([]);
    });
  });
});
