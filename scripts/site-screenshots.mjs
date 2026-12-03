/**
 * Capture full-page screenshots of `site/` — the attachments for the design brief.
 *
 * Screenshots taken by hand drift: they go on showing an older version badge, or a page before it gained rows.
 * A brief is only as good as the artefacts attached to it, so this makes them reproducible —
 * `pnpm site:screenshots` and they are current by construction.
 *
 * **No new dependencies.** It drives Chrome over the DevTools Protocol using the `WebSocket` that is global in
 * modern Node, rather than pulling in Playwright or Puppeteer (~300 MB of browser download) for a set of PNGs
 * regenerated a couple of times a year. Chrome's `--screenshot` CLI flag would be simpler still, but it captures
 * the viewport only; a design brief needs the whole page, which this gets by sizing the viewport to the document
 * over the protocol.
 *
 * Two devices, so the brief shows what each reader sees: a mouse at 1440 px, where the site renders at its 0.75 desktop
 * scale, and a touch screen at 390 px, at 100%. Every image is the whole page down to the end of the footer, and the
 * run fails if an image's height is not the page's rendered height: a capture that stops short, or runs past the
 * end, is an error and never a quietly wrong picture.
 *
 * Usage:  node scripts/site-screenshots.mjs [outDir]
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(process.argv[2] ?? `${ROOT}/.site-screenshots`);
const SITE = `${ROOT}/site`;
/**
 * Every page under `site/`, derived from the directory — never a hand-kept list.
 *
 * A literal array drifts the moment a page is added: a page it does not name — say `demo.html`, the one carrying
 * the product's only animation — becomes the one page no brief shows. A list beside the thing it lists goes
 * stale silently, which is the whole failure this script exists to stop, so it walks the directory the way
 * `site-figures.cjs` does rather than naming the files.
 */
const PAGES = readdirSync(SITE, { withFileTypes: true, recursive: true })
  .filter((e) => e.isFile() && e.name.endsWith('.html'))
  .map((e) => relative(SITE, join(e.parentPath ?? e.path, e.name)).replace(/\.html$/, ''))
  .sort();
/**
 * Both themes, every time.
 *
 * Light is a designed theme rather than an inversion, so a change that looks right on the graphite ground can
 * be unreadable on paper — and nobody would notice from a dark-only screenshot set. Captured by seeding
 * `localStorage` before the page loads, which is the same path a returning visitor takes.
 */
const THEMES = ['dark', 'light'];
/**
 * The two devices. A mouse window is 1440 px wide and the page renders at the site's desktop scale (the page's own
 * zoom of 0.75, applied because the pointer is fine); a touch screen is 390 px wide at a zoom of 1. Height only seeds
 * the viewport before the full-page override.
 */
const DEVICES = [
  { name: 'mouse', width: 1440, touch: false },
  { name: 'touch', width: 390, touch: true },
];
const PORT = 9222;

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

const chrome = process.env.CHROME_PATH ?? CHROME_CANDIDATES.find((p) => existsSync(p));
if (chrome === undefined) {
  console.error('No Chrome/Chromium found. Set CHROME_PATH to the binary.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A PNG's height, read from the header chunk that follows its 8-byte signature (the height field is at byte 20). */
function pngHeight(png) {
  if (png.length < 24 || png.toString('latin1', 1, 4) !== 'PNG') throw new Error('not a PNG');
  return png.readUInt32BE(20);
}

/** Poll the DevTools endpoint rather than guessing a startup delay. */
async function waitForDevtools(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(150);
  }
  throw new Error('Chrome DevTools endpoint never came up');
}

/** Minimal CDP client: send(method, params) -> Promise<result>. */
function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let nextId = 1;
  const ready = new Promise((res, rej) => {
    ws.addEventListener('open', () => res());
    ws.addEventListener('error', (e) =>
      rej(new Error(`CDP socket error: ${String(e.message ?? e.type)}`)),
    );
  });
  const listeners = new Map();
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data !== 'string') return;
    const msg = JSON.parse(ev.data);
    if (msg.id === undefined) {
      // An event. `once`-style: fire and forget the handler.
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
    if (msg.error) slot.reject(new Error(`${msg.error.message} (${msg.method ?? ''})`));
    else slot.resolve(msg.result);
  });
  return {
    ready,
    close: () => ws.close(),
    /** Resolve the next time `method` fires, or reject after `timeoutMs` rather than hanging forever. */
    once(method, timeoutMs = 20_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(method);
          reject(new Error(`timed out waiting for ${method}`));
        }, timeoutMs);
        listeners.set(method, (params) => {
          clearTimeout(timer);
          resolve(params);
        });
      });
    },
    send(method, params = {}, timeoutMs = 20_000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        // A CDP call that never replies must fail loudly. `Page.getLayoutMetrics` does exactly that on
        // Chrome 150 — no reply, no error — and without a deadline the whole script simply wedges.
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

mkdirSync(OUT, { recursive: true });

const proc = spawn(
  chrome,
  [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    // A headless Chrome with no input device reports no pointer, so the site's mouse scale would not apply. This
    // gives it a fine pointer that can hover; a touch device's emulation overrides it.
    '--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

try {
  await waitForDevtools();
  const RUNS = PAGES.flatMap((page) =>
    DEVICES.flatMap((device) => THEMES.map((theme) => ({ page, device, theme }))),
  );
  for (const { page, device, theme } of RUNS) {
    // Open a BLANK target and navigate over CDP rather than passing the URL to `/json/new?<url>`. That query
    // form does not reliably honour a `file://` URL, and the failure is silent: the target exists, the socket
    // opens, `Page.enable` succeeds, and then `Page.getLayoutMetrics` simply never returns because the page is
    // stuck mid-navigation. Navigating explicitly also gives a real `Page.loadEventFired` to wait on instead of
    // a guessed sleep.
    const target = await (
      await fetch(`http://127.0.0.1:${PORT}/json/new`, { method: 'PUT' })
    ).json();
    const cdp = connect(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: device.width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: device.touch,
    });
    await cdp.send(
      'Emulation.setTouchEmulationEnabled',
      device.touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false },
    );
    // The stepper plays by itself; reduced motion holds it on its last step so a run captures the same page every time.
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    // Seed the stored preference before any document loads, so the page's own head script picks it up and
    // paints the right theme first time — exactly as it would for a returning visitor.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('cb-theme', '${theme}'); } catch (e) {}`,
    });
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: `file://${ROOT}/site/${page}.html` });
    await loaded;
    await sleep(400); // let webfonts and the logo SVG paint before capturing

    const evaluate = async (expression) =>
      (await cdp.send('Runtime.evaluate', { expression, returnByValue: true })).result.value;
    // The page's rendered height, in the screenshot's own units: screen pixels, from where the root element's box
    // ends. `scrollHeight` is not that: under the page's 0.75 zoom it is measured in the element's own, unzoomed
    // pixels, so a viewport sized from it is the wrong size (the capture stops short of the footer). Chrome 150 also
    // never answers `Page.getLayoutMetrics`, so the measure is taken from the DOM.
    const renderedHeight = () =>
      evaluate(
        'Math.ceil(document.documentElement.getBoundingClientRect().bottom + window.scrollY)',
      );
    const height = await renderedHeight();
    // Resize the viewport to the full document, so `captureBeyondViewport` has nothing left to stitch.
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: device.width,
      height,
      deviceScaleFactor: 1,
      mobile: device.touch,
    });
    await sleep(250);
    // A layout that depends on the viewport's height can move the end of the page when the viewport grows, so the
    // height is measured again, and the zoom the page really ran at is read, to name it in the output.
    const settled = await renderedHeight();
    const zoom = await evaluate('document.documentElement.currentCSSZoom ?? 1');

    // The viewport override above already spans the whole document, so `captureBeyondViewport` has nothing to
    // add — and asking for both makes `Page.captureScreenshot` hang on a tall page. Generous deadline because a
    // ~5,000px surface genuinely takes a few seconds to encode.
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, 60_000);
    const png = Buffer.from(data, 'base64');
    // A nested page (`flavors/roaring`) flattens into the filename: written as a path, it would throw ENOENT on
    // a directory nobody created and kill the run.
    const label = `${page.replace(/\//g, '-')}-${device.name}-${device.width}-${theme}`;
    const file = `${OUT}/${label}.png`;
    writeFileSync(file, png);
    // The check: the image is exactly as tall as the page, measured with the viewport at its final size.
    const imageHeight = pngHeight(png);
    if (imageHeight !== settled || settled !== height) {
      throw new Error(
        `${label}: the image is ${imageHeight} px tall but the page renders ${settled} px tall (${height} px before the resize)`,
      );
    }
    console.log(`${label.padEnd(34)} ${device.width}x${imageHeight} zoom ${zoom}  →  ${file}`);
    cdp.close();
    await fetch(`http://127.0.0.1:${PORT}/json/close/${target.id}`);
  }
} finally {
  proc.kill();
}
