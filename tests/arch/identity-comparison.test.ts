import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * An encrypted object is named by its size, its footer's CRC and its write id. A comparison of two objects' identity by
 * the footer CRC alone accepts an encrypted object that differs only in its write id, which is the replay the write id
 * exists to stop. This test fails on any comparison (`===`, `!==`, `==`, `!=`) with an operand that reads a name
 * containing `footerCrc` (a variable, a property, or a call's result such as `fingerprintParts(x)?.footerCrc`), unless
 * the function that holds the comparison also names `writeId`: there the write id is compared with it, or the function
 * is the one place that decides it is not needed.
 *
 * The file is parsed, so comments and strings are not read. It passes: a comparison of whole fingerprints, a
 * comparison of another CRC (`indexCrc`, a payload's CRC), a comparison of a size, and a function that compares the
 * CRC and the write id together.
 *
 * Known limits: it reads spellings, not meaning. A CRC copied into a variable with another name before the comparison
 * is not seen, and a function that names `writeId` for another reason passes whatever else it compares. Both are the
 * cost of a gate that never fires on honest code; the encrypted-replay tests carry the meaning.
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

export function findCrcOnlyComparisons(source: string, fileName = 'file.ts'): Finding[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: Finding[] = [];
  const mentions = (node: ts.Node, pattern: RegExp): boolean => {
    let hit = false;
    const walk = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && pattern.test(n.text)) hit = true;
      if (!hit) ts.forEachChild(n, walk);
    };
    walk(node);
    return hit;
  };
  /** The outermost function that holds `node`, so a nested callback shares its parent's write id. */
  const scopeOf = (node: ts.Node): ts.Node => {
    let scope: ts.Node = sf;
    for (let p: ts.Node | undefined = node.parent; p !== undefined; p = p.parent) {
      if (isFunctionLike(p)) scope = p;
    }
    return scope;
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      COMPARISONS.has(node.operatorToken.kind) &&
      (mentions(node.left, /footerCrc/i) || mentions(node.right, /footerCrc/i)) &&
      !mentions(scopeOf(node), /^writeId$/)
    ) {
      found.push({
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        why: 'compares an object identity by its footer CRC, in a function that never names the write id',
      });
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
      findCrcOnlyComparisons(readFileSync(f, 'utf8'), f).map(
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
    ])('fails on %s', (_name, source) => {
      expect(findCrcOnlyComparisons(source).length).toBeGreaterThan(0);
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
        'the CRC and the write id together',
        'function f(a, b) { return a.footerCrc === b.footerCrc && a.writeId === b.writeId; }',
      ],
      [
        'a callback inside a function that compares the write id',
        'function f(xs, e) { return xs.every((x) => x.footerCrc === e.footerCrc && x.writeId === e.writeId); }',
      ],
      ['a comment', '// a.footerCrc === b.footerCrc\nconst x = 1;'],
      ['a string', "const s = 'a.footerCrc === b.footerCrc';"],
      ['an assignment', 'function f(a) { const footerCrc = a.footerCrc; return footerCrc; }'],
    ])('passes %s', (_name, source) => {
      expect(findCrcOnlyComparisons(source)).toEqual([]);
    });
  });
});
