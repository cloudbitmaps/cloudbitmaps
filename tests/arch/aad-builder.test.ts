import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * The associated data of an encrypted object (its chunks, index and metadata) and of a registry row's sealed summary is
 * built in one place, `packages/core/src/core/seal-context.ts`. A file anywhere else under
 * `packages/<package>/src` that builds it itself, however it spells that, can drift from the builder: an object sealed
 * with one layout and opened with another fails as an authentication error that looks like corruption.
 *
 * The file is parsed, so comments and strings are not read. It fails when a file:
 *
 *   - calls `aadFor(...)` as a bare function, or imports `aadFor` from a module named `crypto` (the old builder, whose
 *     signature was `(ref, generation, scope)`);
 *   - calls `.encode(...)` on a value that is or reads a `namespace` or `segment`, destructured or not (the
 *     length-framed namespace and segment);
 *   - names the version byte or a scope byte (`AAD_VERSION`, `SCOPE_CHUNK`, `SCOPE_INDEX`, `SCOPE_METADATA`,
 *     `SCOPE_SUMMARY`).
 *
 * It passes: the builder module itself; `crypto.aadFor('index')`, a method of the built context; and a comment that
 * names `aadFor`.
 *
 * Known limits: it reads spellings, not meaning. A layout assembled without encoding a namespace or segment value (a
 * name copied into another variable first, `Buffer.from(...)`, a hand-written byte loop, a copy of the prefix under
 * other names) is not seen. The other way, an encode of a namespace or segment for another purpose (a hash input, a
 * JSON text) fails it: none exists today, and the first one goes beside the builder or adds an exact exemption here,
 * with its reason.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BUILDER = 'packages/core/src/core/seal-context.ts';
const BYTE_NAMES = /^(AAD_VERSION|SCOPE_(CHUNK|INDEX|METADATA|SUMMARY))$/;

export interface Finding {
  readonly line: number;
  readonly why: string;
}

export function findAadBuilding(source: string, fileName = 'file.ts'): Finding[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: Finding[] = [];
  const at = (node: ts.Node, why: string): void => {
    found.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, why });
  };
  const readsRefName = (node: ts.Node): boolean => {
    let hit = false;
    const walk = (n: ts.Node): void => {
      // `ref.segment`, or a bare `segment` or `namespace` (one destructured from a ref); not a key of an object literal.
      if (
        ts.isIdentifier(n) &&
        /^(namespace|segment)$/.test(n.text) &&
        !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)
      ) {
        hit = true;
      }
      ts.forEachChild(n, walk);
    };
    walk(node);
    return hit;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && callee.text === 'aadFor') {
        at(node, 'calls the old builder `aadFor(...)`');
      }
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === 'encode' &&
        node.arguments.some(readsRefName)
      ) {
        at(node, 'encodes a namespace or segment, which is the length-framed part of the builder');
      }
    }
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === 'aadFor') {
      const decl = node.parent.parent.parent;
      if (
        ts.isImportDeclaration(decl) &&
        ts.isStringLiteral(decl.moduleSpecifier) &&
        /(^|\/)crypto$/.test(decl.moduleSpecifier.text)
      ) {
        at(node, 'imports `aadFor` from the crypto module');
      }
    }
    if (ts.isIdentifier(node) && BYTE_NAMES.test(node.text)) {
      at(node, `names the version or scope byte \`${node.text}\``);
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

describe('associated data is built in one module', () => {
  it('finds no file under packages/*/src that builds it outside the builder', () => {
    const files = readdirSync(join(ROOT, 'packages')).flatMap((pkg) => {
      const src = join(ROOT, 'packages', pkg, 'src');
      try {
        return sourceFiles(src);
      } catch {
        return [];
      }
    });
    expect(files.length).toBeGreaterThan(50);
    const offenders = files
      .map((f) => relative(ROOT, f))
      .filter((f) => f !== BUILDER)
      .flatMap((f) =>
        findAadBuilding(readFileSync(join(ROOT, f), 'utf8'), f).map(
          (x) => `${f}:${x.line} ${x.why}`,
        ),
      );
    expect(offenders).toEqual([]);
  });

  it('control: the builder module itself is what the gate would catch elsewhere', () => {
    const builder = readFileSync(join(ROOT, BUILDER), 'utf8');
    expect(findAadBuilding(builder, BUILDER).length).toBeGreaterThan(0);
  });

  it('fails on a copy of a real source file with one planted call, and passes the file as it is', () => {
    const load = readFileSync(join(ROOT, 'packages/core/src/core/load.ts'), 'utf8');
    expect(findAadBuilding(load, 'load.ts')).toEqual([]);
    const planted = `${load}\nexport const planted = aadFor(ref, 0, 'index');\n`;
    expect(findAadBuilding(planted, 'load.ts')).toHaveLength(1);
  });

  describe('planted inputs', () => {
    it.each([
      ['a call of the old builder', "const a = aadFor(ref, generation, 'index');"],
      ['an import of the old builder', "import { aadFor } from './crypto';"],
      ['an aliased import of the old builder', "import { aadFor as aad } from '../core/crypto';"],
      ['an encoded namespace', "const ns = new TextEncoder().encode(ref.namespace ?? '');"],
      ['an encoded segment', 'const seg = UTF8.encode(key.segment);'],
      ['a destructured segment', 'const { segment } = ref;\nconst seg = UTF8.encode(segment);'],
      [
        'a destructured namespace',
        "const { namespace } = ref;\nconst ns = UTF8.encode(namespace ?? '');",
      ],
      ['the version byte', 'const AAD_VERSION = 1;'],
      ['a scope byte', 'out[o] = SCOPE_INDEX;'],
    ])('fails on %s', (_name, source) => {
      expect(findAadBuilding(source).length).toBeGreaterThan(0);
    });

    it.each([
      ['a method of the built context', "const a = crypto.aadFor('index');"],
      [
        'a comment naming aadFor',
        '// aadFor(ref, generation, scope) was built here before\nconst x = 1;',
      ],
      [
        'a doc comment naming the scope bytes',
        '/** SCOPE_INDEX and AAD_VERSION are in the builder */\nconst x = 1;',
      ],
      ['an import of another crypto name', "import { sameKeys } from './crypto';"],
      ['an encode of something else', 'const bytes = UTF8.encode(label);'],
      [
        'a key named segment in an encoded object',
        'const b = UTF8.encode(JSON.stringify({ segment: label }));',
      ],
      ['a segment read that is not encoded', 'const name = ref.segment;'],
      ['the builder import', "import { forWrite, summaryAad } from './seal-context';"],
    ])('passes %s', (_name, source) => {
      expect(findAadBuilding(source)).toEqual([]);
    });
  });
});
