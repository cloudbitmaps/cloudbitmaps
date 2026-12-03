/**
 * The site's layout check: opens every page in a real Chrome at the widths and input types people use, and fails on
 * a box that leaves the box that draws it, text that is cut off or too small, a table or strip that scrolls
 * sideways, and a touch target too small to hit.
 *
 * Nothing about layout can be read from the markup. A card that sits 1.5 px outside its frame, a column that
 * shows two of its three tables' columns, a link 17 px tall: each is a property of the rendered page, and each
 * passes every gate that reads text. So this one renders.
 *
 * **No new dependencies.** Like `site-screenshots.mjs` it drives Chrome over the DevTools Protocol with the
 * `WebSocket` that is global in modern Node, and serves `site/` itself from a `node:http` server on an ephemeral
 * port. Chrome is found by `CHROME_PATH` or at its usual paths.
 *
 * Usage:
 *   node scripts/site-layout.mjs                  check every page in every context
 *   node scripts/site-layout.mjs --selftest       prove the check on its controls (clean, planted, frozen case)
 *   node scripts/site-layout.mjs --pages a.html   only these pages (paths under site/)
 *   node scripts/site-layout.mjs --info           also list touch targets of 24 to 43 px (never a failure)
 * Exit codes: 0 no findings; 1 at least one finding (each is printed with its page, element and size); 2 the check could
 * not run or could not prove its environment, or the self-test failed. Never read a 2 as a pass.
 *
 * Contexts. Touch (a phone or tablet, page zoom 1): widths 320 360 375 390 393 414 430 480 600 768 834 1024 1180
 * 1366, dark; light at 390, 768 and 1180. Mouse (page zoom 0.75): windows 390 700 1024 1280 1440 1920, dark; light at
 * 1024 and 1440. The pages are the files under `site/` that are not redirect stubs, all `details` opened, with
 * reduced motion so the worked-example stepper holds still on its last step.
 *
 * Checks (CSS px, i.e. screen px divided by the page zoom):
 *   escape        an element whose border box leaves the padding box of its nearest ancestor that draws a
 *                 boundary (border, background differing from its parent's, background image, overflow other than
 *                 visible) by more than 1 px; skipped when its parent escapes the same ancestor (the parent is the
 *                 culprit)
 *   escape-text   the same for a run of text
 *   escape-frame  a card whose centre is inside a larger bordered sibling but whose edge is outside it (drawings
 *                 place cards and frames as siblings, so the relation is found by geometry)
 *   clip          an overflow hidden/clip box (or text-overflow) whose content is larger than the box by > 1 px
 *   overlap       sibling boxes or text blocks whose rectangles intersect by more than 2 px in both axes
 *   sideways-scroll  the document scrolls sideways
 *   tiny-text     text rendered under 9.5 px: computed font size times the element's `currentCSSZoom`, the product
 *                 of every zoom above it (the page's and a drawing's fit)
 *   wide-scroll   an element with overflow-x auto/scroll whose content is wider than it by more than 1 px, so
 *                 something is off its edge with no cue (a `pre` may scroll)
 *   low-contrast  text whose WCAG 2.x contrast ratio against what is drawn behind it is under 4.5:1 (3:1 for large
 *                 text: 24 px and up, or 18.66 px and up at weight 700 or more, sizes taken before the page zoom).
 *                 The colour is the computed text colour faded by every ancestor's opacity; the background is the
 *                 ancestors' background colours composited from the page down, with their opacity applied. Text over
 *                 a background image, gradient or video is not measured (its backdrop is not a colour)
 *   tap-target    (touch only) a visible link, button, summary, tab, input or select under 24 x 24 px
 *
 * Known false-positive skips, each with its reason:
 *   1. Table parts are skipped for `escape` while their computed `display` is a `table-*` value: fractional cell
 *      layout rounds by 1 to 2 px.
 *   2. A boundary ancestor whose `display` is `inline` is not a box: a chip that wraps has one box per line.
 *   3. `clip` and `escape-text` ignore a box 2 px or smaller: visually hidden helper text.
 *   4. A scroll container is not an `escape` on its scroll axis; `wide-scroll` reports it instead, except a `pre`.
 *   5. `overlap` ignores absolutely placed elements with no text, fixed elements, `pointer-events: none`, a box
 *      wholly inside another (a label on a box), svg and images.
 *   6. `tap-target` ignores a link inside running text (WCAG 2.5.8's inline exception: its nearest block holds
 *      text outside the link) and a target that is off the screen (the skip link before it is focused).
 *   7. Fixed elements are not measured at all.
 *
 * The worked example on How it works is read in each of its steps for contrast (at a mouse 1440 and a touch 390), not
 * only on its last.
 *
 * Environment proof, before any finding is trusted: in a touch context the page reports `(pointer: coarse)` and a
 * zoom of 1; in a mouse context `(pointer: fine)` and a zoom of 0.75; and `currentCSSZoom` exists. A Chrome that
 * cannot emulate the pointer would otherwise check the wrong layout and pass, so any mismatch exits 2.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, relative, resolve, sep } from 'node:path';
import { URL, fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SITE = join(ROOT, 'site');
const CONTROL = join(HERE, 'site-layout', 'control');
const MIN_FONT = 9.5;
const MOUSE_ZOOM = 0.75;

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const option = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
};

/** An environment or run failure: exit 2, never a pass. */
class CheckError extends Error {}

// ------------------------------------------------------------------------------------------ the contexts
const TOUCH_WIDTHS = [320, 360, 375, 390, 393, 414, 430, 480, 600, 768, 834, 1024, 1180, 1366];
const TOUCH_LIGHT = [390, 768, 1180];
const MOUSE_WIDTHS = [390, 700, 1024, 1280, 1440, 1920];
const MOUSE_LIGHT = [1024, 1440];

function contextList() {
  const list = [];
  for (const width of TOUCH_WIDTHS) list.push({ touch: true, width, theme: 'dark' });
  for (const width of TOUCH_LIGHT) list.push({ touch: true, width, theme: 'light' });
  for (const width of MOUSE_WIDTHS) list.push({ touch: false, width, theme: 'dark' });
  for (const width of MOUSE_LIGHT) list.push({ touch: false, width, theme: 'light' });
  return list;
}

/** Layout width in CSS px: a mouse window is scaled by the page zoom, a touch screen is not. */
const layoutWidth = (ctx) => (ctx.touch ? ctx.width : ctx.width / MOUSE_ZOOM);
const widthClass = (ctx) => {
  const w = layoutWidth(ctx);
  return w < 600 ? 'phone' : w < 1100 ? 'tablet' : 'wide';
};

/** Every page under `site/` that is not a redirect stub (a stub carries no layout of its own). */
function sitePages() {
  return readdirSync(SITE, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith('.html'))
    .map((e) =>
      relative(SITE, join(e.parentPath ?? e.path, e.name))
        .split(sep)
        .join('/'),
    )
    .filter((p) => !/http-equiv="refresh"/i.test(readFileSync(join(SITE, p), 'utf8')))
    .sort();
}

// ------------------------------------------------------------------------------------------ in-page detector
/** Runs inside the page. Everything it needs is declared here; it is serialised into Chrome. */
function detectInPage(minFont) {
  // Browser globals, taken from the page's own global object so this function stands alone when it is sent to Chrome.
  const { document, NodeFilter, getComputedStyle, matchMedia, Element, SVGElement } = globalThis;
  const doc = document.documentElement;
  const px = (v) => parseFloat(v) || 0;

  // The applied page zoom: a 100 px probe's rendered width.
  const probe = document.createElement('div');
  probe.style.cssText = 'position:absolute;left:0;top:0;width:100px;height:1px;visibility:hidden';
  document.body.appendChild(probe);
  const z = probe.getBoundingClientRect().width / 100 || 1;
  probe.remove();

  const env = {
    zoom: z,
    coarse: matchMedia('(pointer: coarse)').matches,
    fine: matchMedia('(pointer: fine)').matches,
    currentCSSZoom: 'currentCSSZoom' in Element.prototype,
  };

  const styles = new Map();
  const cs = (el) => {
    let s = styles.get(el);
    if (!s) styles.set(el, (s = getComputedStyle(el)));
    return s;
  };
  const isSvg = (el) => el instanceof SVGElement;
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { l: r.left / z, t: r.top / z, r: r.right / z, b: r.bottom / z };
  };
  const alpha = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return c === 'transparent' ? 0 : 1;
    const p = m[1].split(/[ ,/]+/).filter(Boolean);
    return p.length > 3 ? parseFloat(p[3]) : 1;
  };
  const hasBorder = (s) =>
    ['Top', 'Right', 'Bottom', 'Left'].some(
      (k) =>
        px(s['border' + k + 'Width']) > 0 &&
        s['border' + k + 'Style'] !== 'none' &&
        alpha(s['border' + k + 'Color']) > 0,
    );
  const hasBg = (el) => {
    const s = cs(el);
    if (s.backgroundImage !== 'none') return true;
    if (alpha(s.backgroundColor) === 0) return false;
    const p = el.parentElement;
    return !p || cs(p).backgroundColor !== s.backgroundColor;
  };
  const ovClip = (s) =>
    ['hidden', 'clip'].includes(s.overflowX) || ['hidden', 'clip'].includes(s.overflowY);
  const ovScroll = (s, axis) =>
    ['auto', 'scroll'].includes(axis === 'x' ? s.overflowX : s.overflowY);
  const isBoundary = (el) => {
    const s = cs(el);
    return hasBorder(s) || hasBg(el) || ovClip(s) || ovScroll(s, 'x') || ovScroll(s, 'y');
  };
  const visible = (el) => {
    if (
      isSvg(el) ||
      ['SCRIPT', 'STYLE', 'BR', 'OPTION', 'TEMPLATE', 'NOSCRIPT', 'HEAD'].includes(el.tagName)
    )
      return false;
    const own = cs(el);
    if (
      own.display === 'none' ||
      own.display === 'contents' ||
      own.visibility === 'hidden' ||
      own.position === 'fixed'
    )
      return false;
    for (let p = el.parentElement; p && p !== doc; p = p.parentElement) {
      const s = cs(p);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      if (p.tagName === 'DETAILS' && !p.open && el.tagName !== 'SUMMARY' && !el.closest('summary'))
        return false;
    }
    return true;
  };
  const boundaryAncestor = (start) => {
    for (let p = start; p && p !== document.body && p !== doc; p = p.parentElement)
      if (isBoundary(p)) return p;
    return null;
  };
  const padBox = (el) => {
    const s = cs(el);
    const r = rectOf(el);
    return {
      l: r.l + px(s.borderLeftWidth),
      t: r.t + px(s.borderTopWidth),
      r:
        r.r -
        px(s.borderRightWidth) -
        (el.offsetWidth - el.clientWidth - px(s.borderLeftWidth) - px(s.borderRightWidth)),
      b:
        r.b -
        px(s.borderBottomWidth) -
        (el.offsetHeight - el.clientHeight - px(s.borderTopWidth) - px(s.borderBottomWidth)),
    };
  };
  const ipOf = (el) => {
    const out = [];
    for (let n = el; n && n !== document.body; n = n.parentElement)
      out.unshift(Array.prototype.indexOf.call(n.parentElement.children, n));
    return out.join('.');
  };
  const short = (el) => {
    const parts = [];
    for (let n = el, i = 0; n && n !== document.body && i < 3; n = n.parentElement, i++) {
      let t = n.tagName.toLowerCase();
      if (n.id) {
        parts.unshift(t + '#' + n.id);
        break;
      }
      const cls = [...n.classList].slice(0, 2).join('.');
      if (cls) t += '.' + cls;
      parts.unshift(t);
    }
    return parts.join(' > ');
  };
  const textOf = (el, n = 60) => {
    const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
  };
  const label = (el) => ({ ip: ipOf(el), sel: short(el), text: textOf(el) });

  const out = [];
  const all = [...document.body.querySelectorAll('*')].filter(visible);

  // ---- escape (elements)
  const escapedBy = new Map();
  const overhang = (r, box, a) => {
    const sides = [];
    if (!ovScroll(a, 'x')) {
      if (box.l - r.l > 1) sides.push(['left', box.l - r.l]);
      if (r.r - box.r > 1) sides.push(['right', r.r - box.r]);
    }
    if (!ovScroll(a, 'y')) {
      if (box.t - r.t > 1) sides.push(['top', box.t - r.t]);
      if (r.b - box.b > 1) sides.push(['bottom', r.b - box.b]);
    }
    return sides;
  };
  for (const el of all) {
    if (cs(el).display.startsWith('table-')) continue;
    const r = rectOf(el);
    if (r.r - r.l <= 1 || r.b - r.t <= 1) continue;
    const A = boundaryAncestor(el.parentElement);
    if (!A) continue;
    const sides = overhang(r, padBox(A), cs(A));
    if (!sides.length) continue;
    escapedBy.set(el, A);
    if (el.parentElement && escapedBy.get(el.parentElement) === A) continue;
    sides.sort((x, y) => y[1] - x[1]);
    out.push({
      kind: 'escape',
      side: sides[0][0],
      m: +sides[0][1].toFixed(1),
      el: label(el),
      box: label(A),
    });
  }

  // ---- contrast (WCAG 2.x relative luminance)
  const pixel = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgba = (css) => {
    pixel.clearRect(0, 0, 1, 1);
    pixel.fillStyle = '#000';
    pixel.fillStyle = css;
    pixel.fillRect(0, 0, 1, 1);
    const d = pixel.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  };
  const over = (back, c) => [0, 1, 2].map((i) => c[i] * c[3] + back[i] * (1 - c[3])).concat(1);
  const mix = (a, b, t) => [0, 1, 2].map((i) => a[i] * (1 - t) + b[i] * t).concat(1);
  const lum = (c) => {
    const f = (v) => {
      const x = v / 255;
      return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a, b) => {
    const x = lum(a);
    const y = lum(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  /** The contrast of an element's text against its backdrop, or null when the backdrop is not a colour. */
  const contrastOf = (el) => {
    const chain = [];
    for (let p = el; p; p = p.parentElement) chain.unshift(p);
    let shown = [255, 255, 255, 1]; // the backdrop as drawn
    let bare = shown; // the backdrop with nothing of the faded subtree drawn
    let plain = shown; // the backdrop with no opacity applied at all
    let fade = 1;
    let fadeStarted = false;
    for (const p of chain) {
      const s = cs(p);
      if (s.backgroundImage !== 'none') return null;
      const o = parseFloat(s.opacity);
      const bg = rgba(s.backgroundColor);
      plain = over(plain, bg);
      if (o < 1 && !fadeStarted) {
        fadeStarted = true;
        bare = shown;
      }
      shown = mix(shown, over(shown, bg), Number.isNaN(o) ? 1 : o);
      fade *= Number.isNaN(o) ? 1 : o;
    }
    const color = rgba(cs(el).color);
    if (color[3] === 0) return null;
    const text = mix(fadeStarted ? bare : plain, over(plain, color), fade);
    return { ratio: ratio(text, shown), text, shown };
  };
  const isLarge = (el) => {
    const s = cs(el);
    const size = (px(s.fontSize) * (el.currentCSSZoom || z)) / z;
    return size >= 24 || (size >= 18.66 && parseInt(s.fontWeight, 10) >= 700);
  };
  const contrastSeen = new Set();

  // ---- escape (text runs) and tiny text
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const fontSeen = new Set();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.nodeValue.trim()) continue;
    const el = n.parentElement;
    if (!el || !visible(el)) continue;
    if (!fontSeen.has(el)) {
      fontSeen.add(el);
      const eff = px(cs(el).fontSize) * (el.currentCSSZoom || z);
      if (eff < minFont) out.push({ kind: 'tiny-text', m: +eff.toFixed(2), el: label(el) });
    }
    if (!contrastSeen.has(el)) {
      contrastSeen.add(el);
      const r2 = el.getBoundingClientRect();
      const got = r2.width > 2 && r2.height > 2 ? contrastOf(el) : null;
      if (got && got.ratio < (isLarge(el) ? 3 : 4.5))
        out.push({ kind: 'low-contrast', m: +got.ratio.toFixed(2), el: label(el) });
    }
    range.selectNodeContents(n);
    const rects = [...range.getClientRects()].filter((q) => q.width > 0 && q.height > 0);
    if (!rects.length) continue;
    const r = {
      l: Math.min(...rects.map((q) => q.left)) / z,
      t: Math.min(...rects.map((q) => q.top)) / z,
      r: Math.max(...rects.map((q) => q.right)) / z,
      b: Math.max(...rects.map((q) => q.bottom)) / z,
    };
    const A = boundaryAncestor(el);
    if (!A) continue;
    if (cs(A).display === 'inline') continue;
    if (A.clientWidth <= 2 || A.clientHeight <= 2) continue;
    const sides = overhang(r, padBox(A), cs(A));
    if (!sides.length) continue;
    let explained = false;
    for (let p = el; p && p !== A; p = p.parentElement)
      if (escapedBy.get(p) === A) explained = true;
    if (explained) continue;
    sides.sort((x, y) => y[1] - x[1]);
    out.push({
      kind: 'escape-text',
      side: sides[0][0],
      m: +sides[0][1].toFixed(1),
      el: label(el),
      box: label(A),
    });
  }

  // ---- clip
  for (const el of all) {
    const s = cs(el);
    if (!(ovClip(s) || s.textOverflow === 'ellipsis')) continue;
    if (el.clientWidth <= 2 || el.clientHeight <= 2) continue;
    const dx = el.scrollWidth - el.clientWidth;
    const dy = el.scrollHeight - el.clientHeight;
    const cx = ['hidden', 'clip'].includes(s.overflowX) && dx > 1;
    const cy = ['hidden', 'clip'].includes(s.overflowY) && dy > 1;
    if (cx || cy) out.push({ kind: 'clip', m: Math.max(cx ? dx : 0, cy ? dy : 0), el: label(el) });
  }

  // ---- wide-scroll
  for (const el of all) {
    if (el.tagName === 'PRE' || !ovScroll(cs(el), 'x')) continue;
    const dx = el.scrollWidth - el.clientWidth;
    if (dx > 1) out.push({ kind: 'wide-scroll', m: dx, el: label(el) });
  }

  // ---- overlap and escape-frame
  const isCandidate = (el) => {
    const s = cs(el);
    if (!visible(el) || ['IMG', 'CANVAS', 'VIDEO', 'PICTURE'].includes(el.tagName)) return false;
    if (
      s.pointerEvents === 'none' ||
      (s.display.startsWith('inline') &&
        s.display !== 'inline-block' &&
        s.display !== 'inline-flex')
    )
      return false;
    const r = rectOf(el);
    if (r.r - r.l <= 1 || r.b - r.t <= 1) return false;
    const hasText = !!el.textContent.trim();
    const abs = s.position === 'absolute';
    if (abs && !hasText) return false;
    if (hasText) return true;
    return !abs && (hasBorder(s) || hasBg(el)) && Math.min(r.r - r.l, r.b - r.t) > 3;
  };
  const parents = new Set(all.map((e) => e.parentElement).filter(Boolean));
  parents.add(document.body);
  for (const p of parents) {
    const kids = [...p.children].filter(isCandidate).slice(0, 600);
    if (kids.length < 1) continue;
    const rs = kids.map(rectOf);
    const frames = [...p.children]
      .filter((f) => visible(f) && cs(f).pointerEvents !== 'none' && (hasBorder(cs(f)) || hasBg(f)))
      .slice(0, 600)
      .map((f) => [f, rectOf(f)])
      .filter(([, r]) => r.r - r.l > 20 && r.b - r.t > 20);
    for (let i = 0; i < kids.length; i++) {
      const a = rs[i];
      const area = (a.r - a.l) * (a.b - a.t);
      for (const [f, fr] of frames) {
        if (f === kids[i]) continue;
        const cx = (a.l + a.r) / 2;
        const cy = (a.t + a.b) / 2;
        if (cx <= fr.l || cx >= fr.r || cy <= fr.t || cy >= fr.b) continue;
        if ((fr.r - fr.l) * (fr.b - fr.t) < area * 1.3) continue;
        const sides = [];
        if (fr.l - a.l > 1) sides.push(['left', fr.l - a.l]);
        if (a.r - fr.r > 1) sides.push(['right', a.r - fr.r]);
        if (fr.t - a.t > 1) sides.push(['top', fr.t - a.t]);
        if (a.b - fr.b > 1) sides.push(['bottom', a.b - fr.b]);
        if (!sides.length) continue;
        sides.sort((x, y) => y[1] - x[1]);
        const fl = label(f);
        if (!fl.text) {
          const j = kids.findIndex(
            (k, n) =>
              k !== kids[i] &&
              rs[n].l >= fr.l - 2 &&
              rs[n].r <= fr.r + 2 &&
              rs[n].t >= fr.t - 2 &&
              rs[n].t < fr.t + 60,
          );
          fl.text = j >= 0 ? '[frame titled] ' + textOf(kids[j]) : '[frame, no text]';
        }
        out.push({
          kind: 'escape-frame',
          side: sides[0][0],
          m: +sides[0][1].toFixed(1),
          el: label(kids[i]),
          box: fl,
        });
      }
    }
    for (let i = 0; i < kids.length; i++)
      for (let j = i + 1; j < kids.length; j++) {
        const a = rs[i];
        const b = rs[j];
        const w = Math.min(a.r, b.r) - Math.max(a.l, b.l);
        const h = Math.min(a.b, b.b) - Math.max(a.t, b.t);
        if (w <= 2 || h <= 2) continue;
        const inside = (x, y) =>
          x.l >= y.l - 2 && x.r <= y.r + 2 && x.t >= y.t - 2 && x.b <= y.b + 2;
        if (inside(a, b) || inside(b, a)) continue;
        out.push({
          kind: 'overlap',
          m: +Math.min(w, h).toFixed(1),
          el: label(kids[i]),
          box: label(kids[j]),
        });
      }
  }

  // ---- sideways scroll of the document
  const sw = doc.scrollWidth;
  if (sw - doc.clientWidth > 1) {
    const vw = doc.clientWidth;
    const culprit = all
      .map((el) => [el, rectOf(el).r * z])
      .filter(
        ([el, r]) =>
          r > vw + 1 &&
          !(
            boundaryAncestor(el.parentElement) &&
            cs(boundaryAncestor(el.parentElement)).overflowX !== 'visible'
          ),
      )
      .sort((a, b) => b[1] - a[1])[0];
    out.push({
      kind: 'sideways-scroll',
      m: sw - vw,
      el: culprit ? label(culprit[0]) : { ip: '', sel: 'html', text: '' },
    });
  }

  // ---- tap targets (touch only)
  const info = [];
  if (env.coarse) {
    const targets = document.body.querySelectorAll(
      'a[href], button, summary, [role="tab"], input:not([type="hidden"]), select',
    );
    for (const el of targets) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 1 && r.height <= 1) continue;
      if (r.bottom <= 0 || r.right <= 0 || r.left >= doc.clientWidth) continue;
      // a link inside running text: its nearest block holds text outside the link
      if (el.tagName === 'A' && cs(el).display === 'inline') {
        let b = el.parentElement;
        while (b && b !== document.body && cs(b).display.startsWith('inline')) b = b.parentElement;
        if (
          b &&
          (b.textContent || '').replace(/\s+/g, '').length >
            (el.textContent || '').replace(/\s+/g, '').length
        )
          continue;
      }
      const m = Math.min(r.width, r.height);
      if (r.width < 24 || r.height < 24)
        out.push({ kind: 'tap-target', m: +m.toFixed(1), el: label(el) });
      else if (r.width < 44 || r.height < 44)
        info.push({ kind: 'tap-target-small', m: +m.toFixed(1), el: label(el) });
    }
  }
  return { env, findings: out, info };
}

// ------------------------------------------------------------------------------------------ static server
/** Serves the first root that holds the requested file, so a control page can borrow the site's fonts. */
function serve(roots) {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css',
    '.js': 'text/javascript',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
    '.json': 'application/json',
    '.txt': 'text/plain',
  };
  const server = createServer((req, res) => {
    const rel = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(
      /^[/\\]+/,
      '',
    );
    for (const root of roots) {
      const file = join(root, rel);
      if (!file.startsWith(root + sep) || !existsSync(file) || !readdirSafe(file)) continue;
      res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
      res.end(readFileSync(file));
      return;
    }
    res.writeHead(404).end('not found');
  });
  return new Promise((ok) =>
    server.listen(0, '127.0.0.1', () =>
      ok({ server, base: `http://127.0.0.1:${server.address().port}/` }),
    ),
  );
}
const readdirSafe = (f) => {
  try {
    readFileSync(f);
    return true;
  } catch {
    return false;
  }
};

// ------------------------------------------------------------------------------------------ Chrome over CDP
const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Minimal CDP client: send(method, params) -> Promise<result>, once(event) -> Promise<params>. */
function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  const listeners = new Map();
  let nextId = 1;
  const ready = new Promise((res, rej) => {
    ws.addEventListener('open', () => res());
    ws.addEventListener('error', (e) =>
      rej(new CheckError(`CDP socket error: ${String(e.message ?? e.type)}`)),
    );
  });
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data !== 'string') return;
    const msg = JSON.parse(ev.data);
    if (msg.id === undefined) {
      const cb = listeners.get(msg.method);
      if (typeof cb === 'function') {
        listeners.delete(msg.method);
        cb(msg.params);
      }
      return;
    }
    const slot = pending.get(msg.id);
    if (slot === undefined) return;
    pending.delete(msg.id);
    if (msg.error) slot.reject(new CheckError(`${msg.error.message}`));
    else slot.resolve(msg.result);
  });
  return {
    ready,
    close: () => ws.close(),
    once(method, timeoutMs = 20_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(method);
          reject(new CheckError(`timed out waiting for ${method}`));
        }, timeoutMs);
        listeners.set(method, (params) => {
          clearTimeout(timer);
          resolve(params);
        });
      });
    },
    send(method, params = {}, timeoutMs = 30_000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new CheckError(`CDP timeout: ${method}`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => (clearTimeout(timer), resolve(v)),
          reject: (e) => (clearTimeout(timer), reject(e)),
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

async function launchChrome() {
  const bin = process.env.CHROME_PATH ?? CHROME_CANDIDATES.find((p) => existsSync(p));
  if (bin === undefined)
    throw new CheckError('No Chrome/Chromium found. Set CHROME_PATH to the binary.');
  const dir = mkdtempSync(join(tmpdir(), 'site-layout-'));
  const proc = spawn(
    bin,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${dir}`,
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      // A headless Chrome with no input device reports no pointer at all (as the CI runner's does). The mouse contexts
      // are meant to see a fine pointer that can hover; the touch contexts' emulation overrides this for them.
      `--blink-settings=${process.env.SITE_LAYOUT_POINTER ?? 'primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2'}`,
      // The runner's sandbox profile can refuse Chrome's own; the pages are this repo's own files.
      ...(process.env.CI ? ['--no-sandbox'] : []),
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  let exited = false;
  proc.on('exit', () => (exited = true));
  const stop = async () => {
    if (!exited) proc.kill('SIGTERM');
    for (let i = 0; i < 40 && !exited; i++) await sleep(100);
    if (!exited) proc.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  };
  const deadline = Date.now() + 20_000;
  let port;
  while (Date.now() < deadline && port === undefined) {
    try {
      port = Number(readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
    } catch {
      await sleep(150);
    }
  }
  if (!port) {
    await stop();
    throw new CheckError('Chrome DevTools endpoint never came up');
  }
  const version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).Browser;
  return { port, version, stop };
}

/** Open one page target configured as `ctx`: touch (coarse pointer, zoom 1) or mouse (fine pointer, zoom 0.75). */
async function openContext(chrome, ctx) {
  const target = await (
    await fetch(`http://127.0.0.1:${chrome.port}/json/new`, { method: 'PUT' })
  ).json();
  const cdp = connect(target.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: ctx.width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: ctx.touch,
  });
  await cdp.send(
    'Emulation.setTouchEmulationEnabled',
    ctx.touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false },
  );
  // The stepper plays by itself; reduced motion holds it on its last step so a run measures the same page every time.
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('cb-theme', '${ctx.theme}'); } catch (e) {}`,
  });
  return {
    cdp,
    async close() {
      cdp.close();
      await fetch(`http://127.0.0.1:${chrome.port}/json/close/${target.id}`).catch(() => {});
    },
  };
}

function proveEnvironment(ctx, env, where) {
  const want = ctx.touch
    ? { coarse: true, fine: false, zoom: 1 }
    : { coarse: false, fine: true, zoom: MOUSE_ZOOM };
  const bad = [];
  if (!env.currentCSSZoom) bad.push('Element.currentCSSZoom is missing');
  if (env.coarse !== want.coarse)
    bad.push(`(pointer: coarse) is ${env.coarse}, wanted ${want.coarse}`);
  if (env.fine !== want.fine) bad.push(`(pointer: fine) is ${env.fine}, wanted ${want.fine}`);
  if (Math.abs(env.zoom - want.zoom) > 0.001)
    bad.push(`page zoom is ${env.zoom}, wanted ${want.zoom}`);
  if (bad.length)
    throw new CheckError(
      `environment proof failed in ${ctx.touch ? 'touch' : 'mouse'} ${ctx.width} ${ctx.theme} on ${where}: ${bad.join('; ')}`,
    );
}

/** Measure one page in one context. Returns the raw findings with where they were seen. */
async function measure(opened, ctx, base, page, sanity) {
  const { cdp } = opened;
  const loaded = cdp.once('Page.loadEventFired');
  await cdp.send('Page.navigate', { url: new URL(page, base).href });
  await loaded;
  const run = async (expression) => {
    const r = await cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails)
      throw new CheckError(
        `page script failed on ${page}: ${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ''}`.slice(
          0,
          300,
        ),
      );
    return r.result.value;
  };
  await run(
    'document.fonts.ready.then(() => document.querySelectorAll("details").forEach((d) => (d.open = true)))',
  );
  await sleep(200);
  const got = await run(`(${detectInPage.toString()})(${MIN_FONT})`);
  proveEnvironment(ctx, got.env, page);
  const extra = sanity ? await run(`(${sanity.toString()})()`) : undefined;
  const cls = widthClass(ctx);
  // The worked example holds still on its last step; the other steps dim rows and light others, so each is also
  // read for contrast (only contrast: the layout of a step is the same box).
  // Read in the two contexts the contrast bar names (a mouse 1440 and a touch 390), in each theme, to keep the run short.
  const stepContext = ctx.touch ? ctx.width === 390 : ctx.width === 1440;
  const steps = stepContext ? await run('document.querySelectorAll("[data-d1-go]").length') : 0;
  for (let i = 0; i < steps; i++) {
    await run(`document.querySelectorAll("[data-d1-go]")[${i}].click()`);
    await sleep(450);
    const again = await run(`(${detectInPage.toString()})(${MIN_FONT})`);
    got.findings.push(...again.findings.filter((f) => f.kind === 'low-contrast'));
  }
  const seen = got.findings.map((f) => ({
    ...f,
    page,
    cls,
    width: ctx.width,
    touch: ctx.touch,
    theme: ctx.theme,
  }));
  const info = got.info.map((f) => ({
    ...f,
    page,
    cls,
    width: ctx.width,
    touch: ctx.touch,
    theme: ctx.theme,
  }));
  return { seen, info, extra };
}

// ------------------------------------------------------------------------------------------ grouping
const ident = (x) => (x ? `${x.sel} "${x.text.slice(0, 40)}"${x.text ? '' : ` @${x.ip}`}` : '');

/** One finding = same page, kind, context class, element and box, across every width and theme that shows it. */
function group(seen) {
  const map = new Map();
  for (const f of seen) {
    const key = [f.page, f.kind, f.cls, ident(f.el), ident(f.box)].join(' | ');
    let g = map.get(key);
    if (!g) {
      g = {
        key,
        page: f.page,
        kind: f.kind,
        class: f.cls,
        el: ident(f.el),
        box: ident(f.box) || undefined,
        max: 0,
        min: Infinity,
        widths: new Set(),
        themes: new Set(),
        touch: new Set(),
      };
      map.set(key, g);
    }
    g.max = Math.max(g.max, f.m);
    g.min = Math.min(g.min, f.m);
    g.widths.add(f.width);
    g.themes.add(f.theme);
    g.touch.add(f.touch ? 'touch' : 'mouse');
  }
  return [...map.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
}
const range = (g) =>
  `${[...g.touch].join('+')} ${[...g.widths].sort((a, b) => a - b).join(',')} ${[...g.themes].join('+')}`;
const describe = (g) =>
  `${g.page}  ${g.kind}  ${g.class}  ${g.el}${g.box ? `  in  ${g.box}` : ''}  (${g.kind === 'tiny-text' ? `${g.min} px` : g.kind === 'low-contrast' ? `${g.min}:1` : `${g.max} px`}; ${range(g)})`;

// ------------------------------------------------------------------------------------------ the full run
async function sweep(chrome, base, pages, contexts, sanity) {
  const seen = [];
  const info = [];
  const extras = [];
  for (const ctx of contexts) {
    const opened = await openContext(chrome, ctx);
    try {
      for (const page of pages) {
        const r = await measure(opened, ctx, base, page, sanity);
        seen.push(...r.seen);
        info.push(...r.info);
        if (r.extra !== undefined) extras.push({ page, ctx, ...r.extra });
      }
    } finally {
      await opened.close();
    }
    process.stderr.write(
      `  ${ctx.touch ? 'touch' : 'mouse'} ${String(ctx.width).padStart(4)} ${ctx.theme}\n`,
    );
  }
  return { seen, info, extras };
}

async function check() {
  const only = option('pages')?.split(',');
  const all = sitePages();
  const pages = only ?? all;
  for (const p of pages)
    if (!all.includes(p))
      throw new CheckError(`no such page under site/: ${p} (pages are ${all.join(', ')})`);
  const { server, base } = await serve([SITE]);
  const chrome = await launchChrome();
  console.log(
    `site-layout: ${chrome.version}; ${pages.length} pages x ${contextList().length} contexts`,
  );
  let result;
  try {
    result = await sweep(chrome, base, pages, contextList());
  } finally {
    await chrome.stop();
    server.close();
  }
  console.log('environment proof: passed in every context (pointer, page zoom, currentCSSZoom)');
  const groups = group(result.seen);
  const byKind = {};
  for (const g of groups) byKind[g.kind] = (byKind[g.kind] ?? 0) + 1;
  console.log(`findings: ${groups.length} ${JSON.stringify(byKind)}`);
  if (flag('info')) {
    const small = group(result.info.map((f) => ({ ...f, kind: 'tap-target-small' })));
    console.log(`touch targets of 24 to 43 px (information): ${small.length}`);
    for (const g of small) console.log(`  ${describe(g)}`);
  }
  for (const g of groups) console.log(`FOUND  ${describe(g)}`);
  if (groups.length) {
    console.log(`FAILED: ${groups.length} finding(s).`);
    return 1;
  }
  console.log('ok: no findings');
  return 0;
}

// ------------------------------------------------------------------------------------------ the self-test
/** Page-side checks that a control really contains the look-alike it claims to (a control that does not bites nothing). */
function cleanSanity() {
  const { document, getComputedStyle } = globalThis;
  const pre = document.querySelector('pre');
  const link = document.querySelector('p a');
  const glyph = document.querySelector('.k4 b');
  const grey = document.querySelector('.grey');
  return {
    greyIsLarge: parseFloat(getComputedStyle(grey).fontSize) >= 24,
    preScrolls: pre.scrollWidth - pre.clientWidth > 1,
    linkIsShort: link.getBoundingClientRect().height < 24,
    glyphIsOne: glyph.textContent.length === 1,
    glyphSmallLayout: parseFloat(getComputedStyle(glyph).fontSize) >= 15,
  };
}

async function selftest() {
  const { server, base } = await serve([CONTROL, SITE]);
  const chrome = await launchChrome();
  console.log(`site-layout selftest: ${chrome.version}`);
  let bad = 0;
  const fail = (msg) => (console.log(`FAIL ${msg}`), bad++);
  const touch = (width) => ({ touch: true, width, theme: 'dark' });
  const mouse = (width) => ({ touch: false, width, theme: 'dark' });
  try {
    const clean = await sweep(
      chrome,
      base,
      ['clean.html'],
      [touch(320), touch(390), touch(768), mouse(1280)],
      cleanSanity,
    );
    const cg = group(clean.seen);
    console.log(`clean control findings: ${cg.length}`);
    for (const g of cg) fail(`clean control reported ${describe(g)}`);
    for (const x of clean.extras)
      for (const [k, v] of Object.entries(x))
        if (typeof v === 'boolean' && !v)
          fail(
            `clean control lost its look-alike: ${k} (${x.ctx.touch ? 'touch' : 'mouse'} ${x.ctx.width})`,
          );

    const planted = await sweep(chrome, base, ['planted.html'], [touch(390), mouse(1280)]);
    const pg = group(planted.seen);
    const kinds = new Set(pg.map((g) => g.kind));
    console.log(`planted control kinds: ${[...kinds].sort().join(', ')}`);
    for (const k of [
      'escape',
      'escape-frame',
      'clip',
      'overlap',
      'sideways-scroll',
      'tiny-text',
      'wide-scroll',
      'tap-target',
      'low-contrast',
    ])
      if (!kinds.has(k)) fail(`planted control: no ${k} reported`);
    const plant = (kind, re, what) => {
      if (!pg.some((g) => g.kind === kind && re.test(g.el)))
        fail(`planted control: ${what} not reported as ${kind}`);
    };
    plant('wide-scroll', /scroller/, 'the scrolling table');
    plant('tap-target', /standalone/, 'the 20 px standalone link');
    plant('tiny-text', /"x"/, 'the one-glyph tiny text');
    plant('low-contrast', /faint/, 'the 2.3:1 text');
    plant('low-contrast', /dimmed/, 'the text dimmed by opacity');
    if (pg.some((g) => g.kind === 'tap-target' && /inline-in-sentence/.test(g.el)))
      fail('planted control: the link in a sentence was reported');

    const v6 = await sweep(chrome, base, ['version6.html'], [touch(390)]);
    const hit = group(v6.seen).find(
      (g) =>
        g.kind === 'escape-frame' && /version 6/.test(g.el) && /In your bucket/i.test(g.box ?? ''),
    );
    console.log(
      `frozen case (the version 6 card leaves the "In your bucket" box): ${hit ? `reported, ${hit.max} px` : 'NOT reported'}`,
    );
    if (!hit) fail('frozen case not reported');
  } finally {
    await chrome.stop();
    server.close();
  }
  console.log(bad ? 'SELFTEST FAILED' : 'SELFTEST OK');
  return bad ? 2 : 0;
}

// ------------------------------------------------------------------------------------------ main
try {
  process.exitCode = flag('selftest') ? await selftest() : await check();
} catch (e) {
  if (e instanceof CheckError) {
    console.error(`site-layout: ${e.message}`);
    process.exitCode = 2;
  } else throw e;
}
