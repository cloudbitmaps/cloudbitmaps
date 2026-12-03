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
 *   str      a string or template literal without substitutions; sh: a quoted word or a URL.
 *   num      a numeric literal (digit separators included); sh: a bare number.
 *   cls      js/ts: a PascalCase name and the built-in type names (`string`, `number`, ...).
 *            sh: a package name (`@scope/name`, or a bare name after `npm i`, `pnpm add`, `yarn add`).
 *   fn       js/ts: a name directly followed by `(`; sh: the command word that starts a command.
 *   comment  `//` and block comments; sh: `#` at the start of a word. Drawn grey and italic.
 *   prompt   sh: the `$` that starts a line.
 *   (none)   everything else, in the frame's own light text.
 *
 * In shell, a line is a command after a `$ ` prompt (a `\` continuation keeps the command's arguments) or, in a
 * sample with no prompt, every line; with a prompt anywhere, the other lines are output and stay plain.
 *
 * A `js` or `ts` sample may hold a `$ command` line (Home's closing card does): a line that starts with `$ ` is read
 * as shell, with the lines its `\` continues, and the lines around it as script.
 *
 * Every `pre` must say what it holds: `data-code`, or `data-plain` for output that is not code. A `pre` that says
 * neither fails the check, so a new sample cannot ship uncoloured.
 *
 * The package-manager tabs on the quickstart swap the install command in a `pre[data-pm-cmd]`. Colouring cannot run
 * in the browser, so this writes the coloured command for each manager after that `pre` as a
 * `<template data-pm-tpl="npm|pnpm|yarn">`, and `site.js` copies the one a visitor picked into the `pre`.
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
 * an error, and so is an entity other than the five this writes back (`&mdash;`, `&nbsp;`, `&#x27;`): the script
 * could not write it again as it found it, so it refuses it and the sample is written with its character instead.
 */
function decode(body) {
  let plain = '';
  for (const m of body.matchAll(/<span class="tok-[a-z]+">|<\/span>|<|[^<]+/g)) {
    if (m[0] === '<') throw new Error('a sample holds markup other than its colour spans');
    if (m[0][0] !== '<') plain += m[0];
  }
  return plain.replace(/&(?:[a-z][a-z0-9]*|#[0-9]+|#x[0-9a-f]+);/gi, (e) => {
    if (!Object.hasOwn(ENTITIES, e))
      throw new Error(`a sample holds the entity ${e}; write the character itself`);
    return ENTITIES[e];
  });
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
      const key =
        prev &&
        next &&
        (prev.kind === ts.SyntaxKind.OpenBraceToken || prev.kind === ts.SyntaxKind.CommaToken) &&
        (next.kind === ts.SyntaxKind.ColonToken ||
          next.kind === ts.SyntaxKind.CommaToken ||
          next.kind === ts.SyntaxKind.CloseBraceToken);
      if (
        KEYWORDS.has(tok.text) &&
        !afterDot &&
        !key &&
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

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn']);
const INSTALL_WORDS = new Set(['i', 'install', 'add']);
const SCOPED_PACKAGE = /^@[a-z0-9][\w.-]*\/[\w.-]+(?:@[\w.^~*<>=-]+)?$/i;
const BARE_PACKAGE = /^[a-z0-9][\w.-]*(?:@[\w.^~*<>=-]+)?$/i;
const URL_WORD = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;
const NUMBER_WORD = /^\d+(?:\.\d+)?$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Where a command is: whether its word comes next, which it is, and whether its arguments are packages to install. */
const freshCommand = () => ({ atCommand: true, cmd: '', sawSub: false, packages: false });

/**
 * One line of a command, read from `state` (a `\` continuation keeps the command's state, so its arguments stay
 * arguments). Words are whole: split on whitespace and quotes, so a `#` inside a word or a URL starts no comment.
 * Returns the tokens and whether the line ends in a `\` that continues the command.
 */
function shellLine(line, state) {
  const out = [];
  const re = /(\s+)|(#.*)|('[^']*'|"[^"]*")|(&&|\|\||[|;])|([^\s'"|;&]+|.)/gy;
  let comment = false;
  for (let m; (m = re.exec(line)) !== null;) {
    if (m[1]) out.push(['', m[1]]);
    else if (m[2]) {
      out.push(['comment', m[2]]);
      comment = true;
    } else if (m[3]) {
      out.push(['str', m[3]]);
      state.atCommand = false;
    } else if (m[4]) {
      out.push(['', m[4]]);
      Object.assign(state, freshCommand());
    } else {
      const w = m[5];
      let role = '';
      if (state.atCommand) {
        if (!ASSIGNMENT.test(w)) {
          role = 'fn';
          Object.assign(state, freshCommand(), { atCommand: false, cmd: w });
        }
      } else if (/^-/.test(w)) role = 'kw';
      else if (URL_WORD.test(w)) role = 'str';
      else if (NUMBER_WORD.test(w)) role = 'num';
      else if (SCOPED_PACKAGE.test(w)) role = 'cls';
      else if (state.packages && BARE_PACKAGE.test(w)) role = 'cls';
      else if (PACKAGE_MANAGERS.has(state.cmd) && !state.sawSub) {
        state.sawSub = true;
        state.packages = INSTALL_WORDS.has(w);
      }
      out.push([role, w]);
    }
  }
  return { tokens: out, continues: !comment && /\\\s*$/.test(line) };
}

/**
 * A sample of shell. A line is a command after a `$ ` prompt, or, when the sample has no prompt at all, every line (a
 * list of commands, which has no output to tell from them). With a prompt anywhere, only the prompt lines are
 * commands, with their `\` continuations; every other line is output and stays plain.
 */
function shellTokens(text) {
  const out = [];
  const lines = text.split('\n');
  const prompted = lines.some((line) => /^\s*\$ /.test(line));
  let state = freshCommand();
  let continued = false;
  lines.forEach((line, i) => {
    const prompt = /^(\s*)\$ /.exec(line);
    let command = continued || !prompted;
    let body = line;
    if (prompt) {
      out.push(['', prompt[1]], ['prompt', '$'], ['', ' ']);
      body = line.slice(prompt[0].length);
      command = true;
    }
    if (command) {
      if (!continued) state = freshCommand();
      const read = shellLine(body, state);
      out.push(...read.tokens);
      continued = read.continues;
    } else {
      out.push(['', line]);
      continued = false;
    }
    if (i < lines.length - 1) out.push(['', '\n']);
  });
  return out;
}

/** Script lines in runs, with each `$ ` line, and the lines its `\` continues, read as shell. */
function mixedTokens(text) {
  const out = [];
  let run = [];
  const flush = () => {
    if (run.length) out.push(...jsTokens(run.join('\n')), ['', '\n']);
    run = [];
  };
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*\$ /.test(lines[i])) {
      run.push(lines[i]);
      continue;
    }
    flush();
    const chunk = [lines[i]];
    while (/\\\s*$/.test(lines[i]) && i + 1 < lines.length) {
      i += 1;
      chunk.push(lines[i]);
    }
    out.push(...shellTokens(chunk.join('\n')), ['', '\n']);
  }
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

/** The languages a `data-code` may name, compared without regard to case. */
const LANGS = ['js', 'ts', 'json', 'sh'];

const lineOf = (html, at) => html.slice(0, at).split('\n').length;

/**
 * The tag that opens at `html[start]`: where it ends and its attributes by lower-case name (a value without one is
 * `''`; the first of a repeated name wins, as in a browser). `null` when a quote or the tag is never closed.
 */
function readTag(html, start) {
  const attrs = new Map();
  const space = /\s*/y;
  const bare = /[^\s>]*/y;
  const word = /[^\s=>/'"]+/y;
  let i = start + 1;
  while (i < html.length && !/[\s/>]/.test(html[i])) i += 1;
  for (;;) {
    while (i < html.length && /[\s/]/.test(html[i])) i += 1;
    if (i >= html.length) return null;
    if (html[i] === '>') return { end: i + 1, attrs };
    word.lastIndex = i;
    const w = word.exec(html);
    if (!w) {
      i += 1;
      continue;
    }
    i += w[0].length;
    let value = '';
    space.lastIndex = i;
    let j = i + space.exec(html)[0].length;
    if (html[j] === '=') {
      j += 1;
      space.lastIndex = j;
      j += space.exec(html)[0].length;
      const quote = html[j];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, j + 1);
        if (close < 0) return null;
        value = html.slice(j + 1, close);
        i = close + 1;
      } else {
        bare.lastIndex = j;
        value = bare.exec(html)[0];
        i = j + value.length;
      }
    }
    const name = w[0].toLowerCase();
    if (!attrs.has(name)) attrs.set(name, value);
  }
}

/**
 * Every `pre` and `code` element that is a code sample, and what is wrong with the others: a `pre` that says neither
 * `data-code` nor `data-plain`, a sample that says both, a language that is not one of `LANGS`, a tag or an element
 * never closed. Tags and attribute names are read in any case, and a value written bare, in single quotes or in
 * double quotes is the same value.
 */
function samplesOf(html) {
  const samples = [];
  const problems = [];
  const open = /<(pre|code)(?=[\s/>])/gi;
  for (let m; (m = open.exec(html)) !== null;) {
    const tag = m[1].toLowerCase();
    const line = lineOf(html, m.index);
    const head = readTag(html, m.index);
    open.lastIndex = m.index + m[0].length;
    if (!head) {
      problems.push(`line ${line}: a ${tag} tag is never closed`);
      continue;
    }
    open.lastIndex = head.end;
    const coded = head.attrs.has('data-code');
    const plain = head.attrs.has('data-plain');
    if (!coded) {
      if (tag === 'pre' && !plain)
        problems.push(`line ${line}: a pre says neither data-code nor data-plain`);
      continue;
    }
    if (plain) problems.push(`line ${line}: a ${tag} says both data-code and data-plain`);
    const asked = head.attrs.get('data-code');
    const lang = asked.toLowerCase();
    if (!LANGS.includes(lang)) {
      problems.push(`line ${line}: unknown data-code language "${asked}"`);
      continue;
    }
    const close = new RegExp(`</${tag}\\s*>`, 'gi');
    close.lastIndex = head.end;
    const c = close.exec(html);
    if (!c) {
      problems.push(`line ${line}: a ${tag} sample is never closed`);
      continue;
    }
    samples.push({
      tag,
      lang,
      line,
      attrs: head.attrs,
      start: m.index,
      bodyStart: head.end,
      bodyEnd: c.index,
      end: c.index + c[0].length,
    });
    open.lastIndex = c.index + c[0].length;
  }
  return { samples, problems };
}

/** `<code>…</code>` inside a `pre`: the wrapper stays, the colours go inside it. */
function splitWrapper(tag, body) {
  const m = tag === 'pre' ? /^<code>([\s\S]*)<\/code>$/.exec(body) : null;
  return m
    ? { open: '<code>', inner: m[1], close: '</code>' }
    : { open: '', inner: body, close: '' };
}

/** The coloured install command for each manager, as the `template` elements written after the command's `pre`. */
function pmExpected() {
  return Object.entries(PM_COMMANDS)
    .map(([pm, cmd]) => `<template data-pm-tpl="${pm}">${render(shellTokens(cmd))}</template>`)
    .join('');
}

/** The run of `template[data-pm-tpl]` elements, whitespace between them allowed, that starts at `at`. */
function templatesAt(html, at) {
  const run = /(?:\s*<template data-pm-tpl="[a-z]+">[\s\S]*?<\/template>)*/y;
  run.lastIndex = at;
  return run.exec(html)[0];
}

const isPmCommand = (s) => s.tag === 'pre' && s.attrs.has('data-pm-cmd');

/** The page as it must be written. */
function colourPage(html) {
  const { samples, problems } = samplesOf(html);
  if (problems.length) throw new Error(problems.join('; '));
  let out = '';
  let last = 0;
  for (const s of samples) {
    const { open, inner, close } = splitWrapper(s.tag, html.slice(s.bodyStart, s.bodyEnd));
    let head = html.slice(s.start, s.bodyStart);
    let after = '';
    let end = s.end;
    if (isPmCommand(s)) {
      head = head.replace(/\s+data-cmd-html-[a-z]+="[^"]*"/g, '');
      if (decode(inner) !== PM_COMMANDS.npm)
        throw new Error('the install command sample must read: ' + PM_COMMANDS.npm);
      after = pmExpected();
      end += templatesAt(html, s.end).length;
    }
    out += html.slice(last, s.start) + head + open + coloured(inner, s.lang) + close;
    out += html.slice(s.bodyEnd, s.end) + after;
    last = end;
  }
  return out + html.slice(last);
}

/** What is wrong with a page, as a list of strings; empty when it is what `colourPage` writes. */
function findings(html) {
  const { samples, problems } = samplesOf(html);
  const bad = [...problems];
  for (const s of samples) {
    const { inner } = splitWrapper(s.tag, html.slice(s.bodyStart, s.bodyEnd));
    let expected;
    try {
      expected = coloured(inner, s.lang);
    } catch (e) {
      bad.push(`line ${s.line}: ${e.message}`);
      continue;
    }
    if (expected !== inner)
      bad.push(`line ${s.line}: a ${s.lang} sample is not coloured as the script would colour it`);
    if (isPmCommand(s)) {
      if ([...s.attrs.keys()].some((name) => name.startsWith('data-cmd-html-')))
        bad.push(`line ${s.line}: the install command carries a data-cmd-html attribute`);
      if (templatesAt(html, s.end) !== pmExpected())
        bad.push(`line ${s.line}: the install command is not followed by its coloured templates`);
    }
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
    samples += samplesOf(html).samples.length;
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
