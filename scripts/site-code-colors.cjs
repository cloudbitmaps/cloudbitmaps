#!/usr/bin/env node
/**
 * Colours the code samples on the site, by role, into the static HTML.
 *
 *   node scripts/site-code-colors.cjs           write the colours into every page under site/
 *   node scripts/site-code-colors.cjs --check   fail when a page is not what this would write
 *
 * A sample is any `pre` or `code` element carrying `data-code="js|ts|json|sh"`. Its text is split into tokens and
 * each token with a role is wrapped in `<span class="tok-ROLE">`; the stylesheet gives each role its `--code-*`
 * colour. Spans add no text, so a page reads, copies and prints exactly as before, and there is no highlighting at
 * page load: the pages stay static and read the same without JavaScript.
 *
 *   source text --decode--> plain text --tokenise by data-code--> tokens --encode--> body with spans
 *
 * Roles (class suffix, then what takes it):
 *   kw       js/ts: reserved words and `from`, `of`, `as`, `async`, `await`, and true/false/null/undefined.
 *            sh: a flag (`-x`, `--long`).
 *   str      a string or template literal without substitutions; sh: a quoted word.
 *   num      a numeric literal (digit separators included); sh: a bare number.
 *   cls      js/ts: a PascalCase name and the built-in type names (`string`, `number`, ...).
 *   fn       js/ts: a name directly followed by `(`; sh: the command word that starts a command.
 *   comment  `//` and block comments; sh: `#` at the start of a word. Drawn grey and italic.
 *   prompt   sh: the `$` that starts a line.
 *   (none)   everything else, in the frame's own light text.
 *
 * A `js` or `ts` sample may hold a `$ command` line (Home's closing card does): a line that starts with `$ ` is read
 * as shell and the lines around it as script.
 *
 * Every `pre` must say what it holds: `data-code`, or `data-plain` for output that is not code. A `pre` that says
 * neither fails the check, so a new sample cannot ship uncoloured.
 *
 * The package-manager tabs on the quickstart swap the install command in a `pre[data-pm-cmd]`. Colouring cannot run
 * in the browser, so this writes the coloured command for each manager into that `pre` as `data-cmd-html-<pm>`, and
 * `site.js` puts the one a visitor picked in place.
 *
 * Limits, each failing loud rather than colouring wrongly: a template literal with `${...}` in a sample, and a
 * sample whose language is not one of the four, throw. A regular expression literal is not told from a division, so
 * a sample that needs one would be coloured by the scanner's guess; none on the site holds one.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const SITE = path.resolve(__dirname, '../site');

/** The one install command the quickstart shows, per package manager; the tabs on `usage.html` offer these. */
const PM_COMMANDS = {
  npm: 'npm i @cloudbitmaps/roaring @cloudbitmaps/s3',
  pnpm: 'pnpm add @cloudbitmaps/roaring @cloudbitmaps/s3',
  yarn: 'yarn add @cloudbitmaps/roaring @cloudbitmaps/s3',
};

const KEYWORDS = new Set(
  (
    'import export from as default const let var function return if else for of in while do new await async yield ' +
    'class extends implements interface enum type typeof instanceof throw try catch finally switch case break ' +
    'continue delete void this super static readonly public private protected abstract declare namespace ' +
    'true false null undefined'
  ).split(' '),
);
/** `type` is a keyword only where it starts a declaration; elsewhere it is a name (`opts.type`). */
const DECLARATION_KEYWORDS = new Set(['type', 'namespace', 'declare']);
const TYPE_NAMES = new Set(
  'string number boolean bigint unknown any never object symbol'.split(' '),
);

const ENTITIES = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&amp;': '&' };

/**
 * The text a body holds: this script's own colour spans removed, entities decoded. Any other markup in a sample is
 * an error, so it is never silently dropped.
 */
function decode(body) {
  const plain = body.replace(/<span class="tok-[a-z]+">|<\/span>/g, '');
  if (plain.includes('<')) throw new Error('a sample holds markup other than its colour spans');
  return plain.replace(/&(?:lt|gt|quot|#39|amp);/g, (e) => ENTITIES[e]);
}

/**
 * A page with only this script's colour spans removed: every other tag, entity and character stays, at the same
 * line, so a check that reads code text out of a page reads what it read before the colours were written. A
 * `<span>` that is not a colour span keeps its own closing tag.
 */
function uncolour(html) {
  let out = '';
  let last = 0;
  const colour = [];
  for (const m of html.matchAll(/<span\b[^>]*>|<\/span\s*>/gi)) {
    const open = m[0][1] !== '/';
    const isColour = open ? /^<span class="tok-[a-z]+">$/.test(m[0]) : colour.pop() === true;
    if (open) colour.push(isColour);
    if (!isColour) continue;
    out += html.slice(last, m.index);
    last = m.index + m[0].length;
  }
  return out + html.slice(last);
}

function encode(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** A list of `[role, text]`; role is `''` for text left in the frame's own colour. */
function jsTokens(text) {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    text,
  );
  const raw = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    raw.push({ kind, text: scanner.getTokenText() });
  }
  const significant = (from, step) => {
    for (let j = from; j >= 0 && j < raw.length; j += step) {
      const k = raw[j].kind;
      if (
        k !== ts.SyntaxKind.WhitespaceTrivia &&
        k !== ts.SyntaxKind.NewLineTrivia &&
        k !== ts.SyntaxKind.SingleLineCommentTrivia &&
        k !== ts.SyntaxKind.MultiLineCommentTrivia
      )
        return raw[j];
    }
    return null;
  };
  const out = [];
  raw.forEach((tok, i) => {
    const k = tok.kind;
    let role = '';
    if (k === ts.SyntaxKind.SingleLineCommentTrivia || k === ts.SyntaxKind.MultiLineCommentTrivia)
      role = 'comment';
    else if (k === ts.SyntaxKind.StringLiteral || k === ts.SyntaxKind.NoSubstitutionTemplateLiteral)
      role = 'str';
    else if (k === ts.SyntaxKind.TemplateHead)
      throw new Error('a template literal with a substitution is not supported: ' + tok.text);
    else if (k === ts.SyntaxKind.NumericLiteral || k === ts.SyntaxKind.BigIntLiteral) role = 'num';
    else if (/^[A-Za-z_$][\w$]*$/.test(tok.text)) {
      const prev = significant(i - 1, -1);
      const next = significant(i + 1, 1);
      const afterDot = prev && prev.kind === ts.SyntaxKind.DotToken;
      const followsName = next && next.kind === ts.SyntaxKind.Identifier;
      if (
        KEYWORDS.has(tok.text) &&
        !afterDot &&
        (!DECLARATION_KEYWORDS.has(tok.text) || followsName)
      )
        role = 'kw';
      else if (/^[A-Z][A-Za-z0-9]*$/.test(tok.text) && /[a-z]/.test(tok.text)) role = 'cls';
      else if (TYPE_NAMES.has(tok.text) && !afterDot) role = 'cls';
      else if (next && next.kind === ts.SyntaxKind.OpenParenToken) role = 'fn';
    }
    out.push([role, tok.text]);
  });
  return out;
}

/** One line of shell. `start` is whether a command word comes first. */
function shellLine(line) {
  const out = [];
  const re = /(\s+)|(#.*)|('[^']*'|"[^"]*")|(&&|\|\||[|;])|([^\s'"|;&]+|.)/gy;
  let atCommand = true;
  for (let m; (m = re.exec(line)) !== null;) {
    if (m[1]) out.push(['', m[1]]);
    else if (m[2]) out.push(['comment', m[2]]);
    else if (m[3]) {
      out.push(['str', m[3]]);
      atCommand = false;
    } else if (m[4]) {
      out.push(['', m[4]]);
      atCommand = true;
    } else {
      const w = m[5];
      let role = '';
      if (atCommand) role = 'fn';
      else if (/^-/.test(w)) role = 'kw';
      else if (/^\d+$/.test(w)) role = 'num';
      out.push([role, w]);
      atCommand = false;
    }
  }
  return out;
}

function shellTokens(text) {
  const out = [];
  text.split('\n').forEach((line, i, lines) => {
    const prompt = /^(\s*)\$ /.exec(line);
    if (prompt) {
      out.push(['', prompt[1]], ['prompt', '$'], ['', ' ']);
      out.push(...shellLine(line.slice(prompt[0].length)));
    } else out.push(...shellLine(line));
    if (i < lines.length - 1) out.push(['', '\n']);
  });
  return out;
}

/** Script lines in runs, with each `$ ` line read as shell. */
function mixedTokens(text) {
  const out = [];
  let run = [];
  const flush = () => {
    if (run.length) out.push(...jsTokens(run.join('\n')), ['', '\n']);
    run = [];
  };
  text.split('\n').forEach((line) => {
    if (/^\s*\$ /.test(line)) {
      flush();
      out.push(...shellTokens(line), ['', '\n']);
    } else run.push(line);
  });
  flush();
  out.pop();
  return out;
}

const LANGUAGES = { js: mixedTokens, ts: mixedTokens, json: mixedTokens, sh: shellTokens };

/** Adjacent tokens of one role become one span. */
function render(tokens) {
  const merged = [];
  for (const [role, text] of tokens) {
    const last = merged[merged.length - 1];
    if (last && last[0] === role) last[1] += text;
    else merged.push([role, text]);
  }
  return merged
    .map(([role, text]) =>
      role ? `<span class="tok-${role}">${encode(text)}</span>` : encode(text),
    )
    .join('');
}

/** The body of a sample as it must be written. */
function coloured(body, lang) {
  const tokenise = LANGUAGES[lang];
  if (!tokenise) throw new Error(`unknown data-code language "${lang}"`);
  const text = decode(body);
  const html = render(tokenise(text));
  if (decode(html) !== text) throw new Error('colouring changed the text of a sample');
  return html;
}

const ATTR = String.raw`(?:[^>"']|"[^"]*"|'[^']*')`;
const SAMPLE = new RegExp(
  String.raw`<(pre|code)\b(${ATTR}*?\bdata-code="([a-z]+)"${ATTR}*)>([\s\S]*?)</\1>`,
  'g',
);
const PRE = new RegExp(String.raw`<pre\b(${ATTR}*)>`, 'g');

/** `<code>…</code>` inside a `pre`: the wrapper stays, the colours go inside it. */
function splitWrapper(tag, body) {
  const m = tag === 'pre' ? /^<code>([\s\S]*)<\/code>$/.exec(body) : null;
  return m
    ? { open: '<code>', inner: m[1], close: '</code>' }
    : { open: '', inner: body, close: '' };
}

function pmAttributes(openTag) {
  const have = {};
  for (const m of openTag.matchAll(/\bdata-cmd-html-([a-z]+)="([^"]*)"/g)) have[m[1]] = m[2];
  return have;
}

function pmExpected() {
  const want = {};
  for (const [pm, cmd] of Object.entries(PM_COMMANDS))
    want[pm] = encode(render(shellTokens(cmd))).replace(/"/g, '&quot;');
  return want;
}

/** The page as it must be written. */
function colourPage(html) {
  const want = pmExpected();
  return html.replace(SAMPLE, (whole, tag, attrs, lang, body) => {
    const { open, inner, close } = splitWrapper(tag, body);
    let head = `<${tag}${attrs}>`;
    if (tag === 'pre' && /\bdata-pm-cmd\b/.test(attrs)) {
      head = head.replace(/\s+data-cmd-html-[a-z]+="[^"]*"/g, '');
      const extra = Object.entries(want)
        .map(([pm, v]) => ` data-cmd-html-${pm}="${v}"`)
        .join('');
      head = head.slice(0, -1) + extra + '>';
      const text = decode(inner);
      if (text !== PM_COMMANDS.npm)
        throw new Error('the install command sample must read: ' + PM_COMMANDS.npm);
    }
    return `${head}${open}${coloured(inner, lang)}${close}</${tag}>`;
  });
}

/** What is wrong with a page, as a list of strings; empty when it is what `colourPage` writes. */
function findings(html) {
  const bad = [];
  const want = pmExpected();
  for (const m of html.matchAll(SAMPLE)) {
    const [, tag, attrs, lang, body] = m;
    const { inner } = splitWrapper(tag, body);
    const line = html.slice(0, m.index).split('\n').length;
    let expected;
    try {
      expected = coloured(inner, lang);
    } catch (e) {
      bad.push(`line ${line}: ${e.message}`);
      continue;
    }
    if (expected !== inner)
      bad.push(`line ${line}: a ${lang} sample is not coloured as the script would colour it`);
    if (tag === 'pre' && /\bdata-pm-cmd\b/.test(attrs)) {
      const have = pmAttributes(`<pre${attrs}>`);
      for (const pm of Object.keys(want))
        if (have[pm] !== want[pm])
          bad.push(`line ${line}: data-cmd-html-${pm} is not the coloured command`);
    }
  }
  for (const m of html.matchAll(PRE)) {
    if (!/\bdata-(code|plain)\b/.test(m[1]))
      bad.push(
        `line ${html.slice(0, m.index).split('\n').length}: a pre says neither data-code nor data-plain`,
      );
  }
  return bad;
}

function pages(dir = SITE) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory()
        ? pages(path.join(dir, e.name))
        : e.name.endsWith('.html')
          ? [path.join(dir, e.name)]
          : [],
    )
    .sort();
}

function main(argv) {
  const check = argv.includes('--check');
  let failed = 0;
  let samples = 0;
  for (const file of pages()) {
    const html = fs.readFileSync(file, 'utf8');
    samples += [...html.matchAll(SAMPLE)].length;
    const rel = path.relative(path.resolve(SITE, '..'), file);
    if (check) {
      for (const f of findings(html)) {
        process.stderr.write(`${rel}: ${f}\n`);
        failed += 1;
      }
    } else {
      const next = colourPage(html);
      if (next !== html) fs.writeFileSync(file, next);
    }
  }
  if (check) {
    if (failed) {
      process.stderr.write(
        `site-code-colors: ${failed} finding(s); run node scripts/site-code-colors.cjs, then prettier\n`,
      );
      return 1;
    }
    process.stdout.write(
      `site-code-colors: ${samples} samples coloured as the script writes them\n`,
    );
  }
  return 0;
}

module.exports = {
  colourPage,
  findings,
  coloured,
  jsTokens,
  shellTokens,
  pages,
  uncolour,
  PM_COMMANDS,
};

if (require.main === module) process.exit(main(process.argv.slice(2)));
