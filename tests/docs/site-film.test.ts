import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { beforeEach, describe, expect, it } from 'vitest';

/**
 * The film's start logic, its Sound and Pause buttons and the announcements are state logic in `site/site.js`, which
 * nothing else runs. This file runs the real script in `node:vm` against a small hand-written page (no DOM library):
 * the fake records every URL the script asks for, runs timers on a manual clock, and lets each case decide how
 * `play()` answers. It proves the script's logic, not a browser's behaviour.
 *
 * A second block reads the pages and the stylesheet as text and holds the markup the behaviour depends on.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SITE = resolve(ROOT, 'site');
const SCRIPT = readFileSync(resolve(SITE, 'site.js'), 'utf8');

const WEBP = 'assets/video/how-it-works.webp';
const GIF = 'assets/video/how-it-works.gif';
const POSTER = 'assets/video/how-it-works-poster.jpg';

interface FakeEvent {
  type: string;
  target: El;
}
interface Listener {
  type: string;
  fn: (e: FakeEvent) => void;
  capture: boolean;
  once: boolean;
}

/** Every URL the page asks for: an image's `src`, a `<source>`'s `srcset`. Reset for each page. */
let requested: string[] = [];

function matches(el: El, selector: string): boolean {
  const m = /^([a-z]*)((?:\[[^\]]+\])*)$/.exec(selector);
  if (m === null) throw new Error(`unsupported selector ${selector}`);
  if (m[1] !== '' && el.tag !== m[1]) return false;
  for (const a of m[2]!.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
    const value = el.attrs.get(a[1]!);
    if (value === undefined) return false;
    if (a[2] !== undefined && value !== a[2]) return false;
  }
  return true;
}

class El {
  readonly attrs = new Map<string, string>();
  hidden = false;
  textContent = '';
  innerText = '';
  style: Record<string, string> = {};
  parentNode: El | null = null;
  children: El[] = [];
  listeners: Listener[] = [];
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  alt = '';
  type = '';
  decoding = '';

  /** As in a browser, the tag name is upper case. */
  readonly tagName: string;
  readonly tag: string;

  constructor(tag: string, attrs: Record<string, string> = {}, children: El[] = []) {
    this.tag = tag;
    this.tagName = tag.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'hidden') this.hidden = true;
      else this.attrs.set(k, v);
    }
    for (const c of children) this.appendChild(c);
  }

  get id(): string {
    return this.attrs.get('id') ?? '';
  }
  get src(): string {
    return this.attrs.get('src') ?? '';
  }
  set src(v: string) {
    this.attrs.set('src', v);
    if (v !== '') requested.push(v);
  }
  get srcset(): string {
    return this.attrs.get('srcset') ?? '';
  }
  set srcset(v: string) {
    this.attrs.set('srcset', v);
    if (v !== '') requested.push(v);
  }

  getAttribute(n: string): string | null {
    return this.attrs.get(n) ?? null;
  }
  setAttribute(n: string, v: string): void {
    this.attrs.set(n, String(v));
  }
  hasAttribute(n: string): boolean {
    return this.attrs.has(n);
  }
  removeAttribute(n: string): void {
    this.attrs.delete(n);
  }
  appendChild(c: El): El {
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  replaceChild(next: El, old: El): El {
    const i = this.children.indexOf(old);
    if (i < 0) throw new Error('replaceChild: not a child');
    this.children[i] = next;
    next.parentNode = this;
    old.parentNode = null;
    return old;
  }
  querySelectorAll(selector: string): El[] {
    const out: El[] = [];
    for (const c of this.children) {
      if (matches(c, selector)) out.push(c);
      out.push(...c.querySelectorAll(selector));
    }
    return out;
  }
  querySelector(selector: string): El | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  closest(tag: string): El | null {
    if (this.tag === tag) return this;
    return this.parentNode === null ? null : this.parentNode.closest(tag);
  }
  addEventListener(
    type: string,
    fn: (e: FakeEvent) => void,
    options?: boolean | { once?: boolean; capture?: boolean },
  ): void {
    const o = typeof options === 'object' ? options : { capture: options === true };
    this.listeners.push({
      type,
      fn,
      capture: o.capture === true,
      once: 'once' in o && o.once === true,
    });
  }
  run(ev: FakeEvent, capture: boolean): void {
    for (const l of [...this.listeners]) {
      if (l.type !== ev.type || l.capture !== capture) continue;
      if (l.once) this.listeners.splice(this.listeners.indexOf(l), 1);
      l.fn(ev);
    }
  }
}

/** Run an event the way a browser does for one that does not bubble: capture on the ancestors, then the target. */
function dispatch(target: El, type: string): void {
  const chain: El[] = [];
  for (let n = target.parentNode; n !== null; n = n.parentNode) chain.unshift(n);
  const ev = { type, target };
  for (const n of chain) n.run(ev, true);
  target.run(ev, true);
  target.run(ev, false);
}

type PlayMode = 'pending' | 'resolve' | 'NotAllowedError' | 'NotSupportedError';

class Video extends El {
  paused = true;
  readyState = 0;
  networkState = 2;
  error: unknown = null;
  duration = Number.NaN;
  currentTime = 0;
  playMode: PlayMode = 'pending';
  playCalls = 0;
  pauseCalls = 0;
  /** A browser reports a change of `muted` as a `volumechange` event; a case can switch that off. */
  volumeEvents = true;
  private mutedValue = true;

  get muted(): boolean {
    return this.mutedValue;
  }
  set muted(v: boolean) {
    this.mutedValue = v;
    if (this.volumeEvents) dispatch(this, 'volumechange');
  }
  play(): Promise<void> {
    this.playCalls += 1;
    if (this.playMode === 'NotAllowedError' || this.playMode === 'NotSupportedError') {
      return Promise.reject({ name: this.playMode });
    }
    this.paused = false;
    dispatch(this, 'play');
    return this.playMode === 'resolve' ? Promise.resolve() : new Promise<void>(() => undefined);
  }
  pause(): void {
    this.pauseCalls += 1;
    this.paused = true;
    dispatch(this, 'pause');
  }
}

interface Options {
  reduce?: boolean;
  saveData?: boolean;
  hidden?: boolean;
  networkState?: number;
  playMode?: PlayMode;
  pages?: ('home' | 'how')[];
  clipboard?: { writeText: () => Promise<void> } | undefined;
}

type PartName =
  | 'homeVideo'
  | 'bar'
  | 'sound'
  | 'caption'
  | 'homePause'
  | 'link'
  | 'howVideo'
  | 'track'
  | 'howWrap'
  | 'howPause'
  | 'copy'
  | 'status';

/** The markup the script depends on, as a small tree: the Home link and its buttons, the How it works player. */
function makePage(pages: ('home' | 'how')[], playMode: PlayMode, networkState: number) {
  const roots: El[] = [];
  const parts: Partial<Record<PartName, El>> = {};
  const toggle = (id: string): El =>
    new El('button', { 'data-play-toggle': id, hidden: '' }, [
      new El('svg', {}, [new El('path', { 'data-play-path': '' })]),
      Object.assign(new El('span', { 'data-play-label': '' }), { textContent: 'Pause' }),
    ]);
  if (pages.includes('home')) {
    const video = new Video('video', {
      id: 'home-video',
      'data-autoplay': '',
      'aria-hidden': 'true',
      poster: POSTER,
      style: 'position: absolute',
    });
    video.playMode = playMode;
    video.networkState = networkState;
    video.appendChild(
      new El('source', { src: 'assets/video/how-it-works.mp4', type: 'video/mp4' }),
    );
    const bar = new El('span', { 'data-video-progress': '' });
    const link = new El('a', {}, [video, new El('span', {}, [bar])]);
    const sound = new El(
      'button',
      { 'data-sound-toggle': 'home-video', 'aria-pressed': 'false', hidden: '' },
      [
        new El('svg', {}, [new El('path', { 'data-sound-path': '' })]),
        Object.assign(new El('span'), { textContent: 'Sound' }),
      ],
    );
    const caption = new El('span', { 'data-film-caption': '', hidden: '' });
    const pause = toggle('home-video');
    roots.push(link, new El('div', {}, [pause, sound, caption]));
    Object.assign(parts, { homeVideo: video, bar, sound, caption, homePause: pause, link });
  }
  if (pages.includes('how')) {
    const video = new Video('video', {
      id: 'how-video',
      'data-autoplay': '',
      controls: '',
      poster: POSTER,
      'aria-label': 'How CloudBitmaps works, about a minute',
      style: 'width: 100%',
    });
    video.playMode = playMode;
    video.networkState = networkState;
    const track = new El('track', { kind: 'chapters' });
    video.appendChild(
      new El('source', { src: 'assets/video/how-it-works.mp4', type: 'video/mp4' }),
    );
    video.appendChild(track);
    video.appendChild(new El('track', { kind: 'descriptions' }));
    const wrap = new El('div', {}, [video]);
    const pause = toggle('how-video');
    roots.push(wrap, new El('div', {}, [pause]));
    Object.assign(parts, { howVideo: video, track, howWrap: wrap, howPause: pause });
  }
  const pre = Object.assign(new El('pre'), { innerText: 'npm i @cloudbitmaps/roaring' });
  const copy = Object.assign(new El('button', { 'data-copy': '' }), { textContent: 'Copy' });
  roots.push(new El('figure', {}, [new El('figcaption', {}, [copy]), pre]));
  const status = new El('p', { 'data-announce': '', role: 'status' });
  roots.push(status);
  Object.assign(parts, { copy, status });
  return { roots, parts };
}

/** Everything a case needs: the page's parts, the clock, and the listeners the script registered. */
function load(options: Options = {}) {
  requested = [];
  const { roots, parts } = makePage(
    options.pages ?? ['home'],
    options.playMode ?? 'pending',
    options.networkState ?? 2,
  );
  const docListeners: { type: string; fn: () => void }[] = [];
  const created: El[] = [];
  const document = {
    hidden: options.hidden === true,
    activeElement: null,
    createElement(tag: string): El {
      const e = new El(tag);
      created.push(e);
      return e;
    },
    querySelectorAll: (s: string): El[] =>
      roots.flatMap((r) => [...(matches(r, s) ? [r] : []), ...r.querySelectorAll(s)]),
    querySelector: (s: string): El | null => document.querySelectorAll(s)[0] ?? null,
    getElementById: (id: string): El | null => document.querySelectorAll(`[id="${id}"]`)[0] ?? null,
    addEventListener: (type: string, fn: () => void): void => {
      docListeners.push({ type, fn });
    },
  };
  const timers: { id: number; at: number; fn: () => void }[] = [];
  let now = 0;
  let nextId = 1;
  const mediaListeners: ((e: { matches: boolean }) => void)[] = [];
  const navigator: { connection: { saveData: boolean }; clipboard?: unknown } = {
    connection: { saveData: options.saveData === true },
  };
  if ('clipboard' in options) navigator.clipboard = options.clipboard;
  const window = {
    navigator,
    matchMedia: () => ({
      matches: options.reduce === true,
      addEventListener: (_t: string, fn: (e: { matches: boolean }) => void) => {
        mediaListeners.push(fn);
      },
    }),
    setTimeout: (fn: () => void, ms: number): number => {
      timers.push({ id: nextId, at: now + ms, fn });
      return nextId++;
    },
    clearTimeout: (id: number): void => {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
    setInterval: (): number => 0,
    addEventListener: (): void => undefined,
  };
  vm.runInNewContext(SCRIPT, { window, document });
  return {
    ...parts,
    document,
    created,
    navigator,
    advance(ms: number): void {
      const end = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (next === undefined || next.at > end) break;
        timers.shift();
        now = next.at;
        next.fn();
      }
      now = end;
    },
    hidePage(): void {
      document.hidden = true;
      for (const l of docListeners) if (l.type === 'visibilitychange') l.fn();
    },
    showPage(): void {
      document.hidden = false;
      for (const l of docListeners) if (l.type === 'visibilitychange') l.fn();
    },
    reduceMotionOn(): void {
      for (const fn of mediaListeners) fn({ matches: true });
    },
  };
}

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));
const label = (button: El | undefined): string =>
  button!.querySelector('[data-play-label]')!.textContent;

describe('site.js against a fake page', () => {
  beforeEach(() => {
    requested = [];
  });

  it('reduced motion: nothing plays, nothing is requested, no button appears', async () => {
    const p = load({ reduce: true, pages: ['home', 'how'] });
    dispatch(p.homeVideo!.children[0]!, 'error');
    p.advance(60000);
    await flush();
    expect((p.homeVideo as Video).playCalls).toBe(0);
    expect((p.howVideo as Video).playCalls).toBe(0);
    expect(requested).toEqual([]);
    expect(p.sound!.hidden).toBe(true);
    expect(p.homePause!.hidden).toBe(true);
    expect(p.caption!.hidden).toBe(true);
  });

  it('Save-Data: the same as reduced motion', async () => {
    const p = load({ saveData: true, pages: ['home', 'how'] });
    dispatch(p.homeVideo!.children[0]!, 'error');
    p.advance(60000);
    await flush();
    expect((p.homeVideo as Video).playCalls).toBe(0);
    expect(requested).toEqual([]);
    expect(p.sound!.hidden).toBe(true);
    expect(p.homePause!.hidden).toBe(true);
  });

  it('an error from the source requests the WebP and the GIF once, and no more on a second error', () => {
    const p = load();
    const source = p.homeVideo!.children[0]!;
    dispatch(source, 'error');
    expect(requested).toEqual([WEBP, GIF]);
    dispatch(source, 'error');
    expect(requested).toEqual([WEBP, GIF]);
  });

  it('an error from a caption track requests nothing and the player stays', () => {
    const p = load({ pages: ['how'] });
    dispatch(p.track!, 'error');
    p.advance(1);
    expect(requested).toEqual([]);
    expect(p.howVideo!.parentNode).toBe(p.howWrap);
  });

  it('a refused play() keeps the poster: no fallback, no Sound button', async () => {
    const p = load({ playMode: 'NotAllowedError' });
    await flush();
    p.advance(6000);
    expect(requested).toEqual([]);
    expect(p.homeVideo!.parentNode).toBe(p.link);
    expect(p.sound!.hidden).toBe(true);
  });

  it('a play() that says the source cannot play requests the fallback at once', async () => {
    load({ playMode: 'NotSupportedError' });
    await flush();
    expect(requested).toEqual([WEBP, GIF]);
  });

  it('a source state of none that settles within a moment is not a failure, and one that stays is', () => {
    const settles = load({ networkState: 3 });
    expect(requested).toEqual([]);
    (settles.homeVideo as Video).networkState = 2;
    settles.advance(250);
    expect(requested).toEqual([]);
    const stays = load({ networkState: 3 });
    stays.advance(249);
    expect(requested).toEqual([]);
    stays.advance(1);
    expect(requested).toEqual([WEBP, GIF]);
  });

  it('a play() that never answers falls back at 6000 ms and not before', () => {
    const p = load();
    p.advance(5999);
    expect(requested).toEqual([]);
    p.advance(1);
    expect(requested).toEqual([WEBP, GIF]);
  });

  it('counts the six seconds only while the page is shown', () => {
    const p = load({ hidden: true });
    p.advance(60000);
    expect(requested).toEqual([]);
    p.showPage();
    p.advance(5999);
    expect(requested).toEqual([]);
    p.advance(1);
    expect(requested).toEqual([WEBP, GIF]);
  });

  it('a page hidden after the film started does not fall back while hidden, and waits a full six seconds once shown', () => {
    const p = load();
    p.advance(3000);
    p.hidePage();
    p.advance(60000);
    expect(requested).toEqual([]);
    p.showPage();
    p.advance(5999);
    expect(requested).toEqual([]);
    p.advance(1);
    expect(requested).toEqual([WEBP, GIF]);
  });

  it('a film that starts while the image loads is kept and the image request is dropped', () => {
    const p = load();
    p.advance(6000);
    expect(requested).toEqual([WEBP, GIF]);
    dispatch(p.homeVideo!, 'playing');
    const img = p.created.find((e) => e.tag === 'img')!;
    const source = p.created.find((e) => e.tag === 'source')!;
    img.onload!();
    expect(p.homeVideo!.parentNode).toBe(p.link);
    expect(p.homeVideo!.getAttribute('data-gif')).toBe('abandoned');
    expect(img.getAttribute('src')).toBeNull();
    expect(source.getAttribute('srcset')).toBeNull();
  });

  it('a film that has played is never replaced by an error afterwards', () => {
    const p = load();
    dispatch(p.homeVideo!, 'playing');
    dispatch(p.homeVideo!.children[0]!, 'error');
    expect(requested).toEqual([]);
  });

  it('Sound: hidden until the film plays, named "Sound", pressed state follows the muted flag', () => {
    const p = load();
    const video = p.homeVideo as Video;
    expect(p.sound!.hidden).toBe(true);
    expect(p.caption!.hidden).toBe(true);
    dispatch(video, 'playing');
    expect(p.sound!.hidden).toBe(false);
    expect(p.caption!.hidden).toBe(false);
    const calls = video.playCalls;
    p.sound!.run({ type: 'click', target: p.sound! }, false);
    expect(video.muted).toBe(false);
    expect(p.sound!.getAttribute('aria-pressed')).toBe('true');
    expect(video.playCalls).toBe(calls);
    expect(p.sound!.querySelector('span')!.textContent).toBe('Sound');
  });

  it('Sound: aria-pressed changes only when the video reports the change', () => {
    const p = load();
    const video = p.homeVideo as Video;
    video.volumeEvents = false;
    dispatch(video, 'playing');
    p.sound!.run({ type: 'click', target: p.sound! }, false);
    expect(video.muted).toBe(false);
    expect(p.sound!.getAttribute('aria-pressed')).toBe('false');
    dispatch(video, 'volumechange');
    expect(p.sound!.getAttribute('aria-pressed')).toBe('true');
  });

  it('Pause on the Home film: hidden until it plays, pauses, then plays again', () => {
    const p = load();
    const video = p.homeVideo as Video;
    expect(p.homePause!.hidden).toBe(true);
    dispatch(video, 'playing');
    expect(p.homePause!.hidden).toBe(false);
    p.homePause!.run({ type: 'click', target: p.homePause! }, false);
    expect(video.pauseCalls).toBe(1);
    expect(label(p.homePause)).toBe('Play');
    const calls = video.playCalls;
    p.homePause!.run({ type: 'click', target: p.homePause! }, false);
    expect(video.playCalls).toBe(calls + 1);
    expect(label(p.homePause)).toBe('Pause');
  });

  it('Pause on the animation that replaces a film: the poster as a still, then the same picture back', () => {
    const p = load({ pages: ['home', 'how'] });
    expect(p.howPause!.hidden).toBe(true);
    dispatch(p.homeVideo!.children[0]!, 'error');
    dispatch(p.howVideo!.children[0]!, 'error');
    for (const img of p.created.filter((e) => e.tag === 'img')) img.onload!();
    expect(p.howPause!.hidden).toBe(false);
    expect(p.homePause!.hidden).toBe(false);
    requested = [];
    const pic = p.created.filter((e) => e.tag === 'picture')[1]!;
    expect(pic.parentNode).toBe(p.howWrap);
    p.howPause!.run({ type: 'click', target: p.howPause! }, false);
    const still = p.howWrap!.children[0]!;
    expect(still.tag).toBe('img');
    expect(still.getAttribute('src')).toBe(POSTER);
    expect(requested).toEqual([POSTER]);
    expect(label(p.howPause)).toBe('Play');
    p.howPause!.run({ type: 'click', target: p.howPause! }, false);
    expect(p.howWrap!.children[0]).toBe(pic);
    expect(label(p.howPause)).toBe('Pause');
    p.homePause!.run({ type: 'click', target: p.homePause! }, false);
    expect(p.bar!.style.animationPlayState).toBe('paused');
    p.homePause!.run({ type: 'click', target: p.homePause! }, false);
    expect(p.bar!.style.animationPlayState).toBe('running');
  });

  it('the fallback image is described on How it works and empty on Home', () => {
    const p = load({ pages: ['home', 'how'] });
    dispatch(p.homeVideo!.children[0]!, 'error');
    dispatch(p.howVideo!.children[0]!, 'error');
    const [home, how] = p.created.filter((e) => e.tag === 'img');
    expect(home!.alt).toBe('');
    expect(how!.alt).toBe('How CloudBitmaps works, the film without sound');
  });

  it('the progress bar runs only with the fallback image', () => {
    const p = load();
    expect(p.bar!.hasAttribute('data-fallback')).toBe(false);
    dispatch(p.homeVideo!.children[0]!, 'error');
    p.created.find((e) => e.tag === 'img')!.onload!();
    expect(p.bar!.hasAttribute('data-fallback')).toBe(true);
  });

  it('turning reduced motion on while the page is open pauses the film and stills the animation', () => {
    const p = load({ pages: ['home', 'how'] });
    const video = p.homeVideo as Video;
    dispatch(video, 'playing');
    dispatch(p.howVideo!.children[0]!, 'error');
    p.created.find((e) => e.tag === 'img')!.onload!();
    p.reduceMotionOn();
    expect(video.pauseCalls).toBe(1);
    expect(p.howWrap!.children[0]!.getAttribute('src')).toBe(POSTER);
  });

  it('a failed copy says so, on the button and in the status line', async () => {
    const p = load({ clipboard: { writeText: () => Promise.reject(new Error('denied')) } });
    p.copy!.run({ type: 'click', target: p.copy! }, false);
    await flush();
    expect(p.copy!.textContent).toBe('Copy failed');
    p.advance(50);
    expect(p.status!.textContent).toBe('Copy failed');
  });

  it('a copy with no clipboard says so the same way', () => {
    const p = load({ clipboard: undefined });
    p.copy!.run({ type: 'click', target: p.copy! }, false);
    expect(p.copy!.textContent).toBe('Copy failed');
    p.advance(50);
    expect(p.status!.textContent).toBe('Copy failed');
  });

  it('a copy that works says Copied', async () => {
    const p = load({ clipboard: { writeText: () => Promise.resolve() } });
    p.copy!.run({ type: 'click', target: p.copy! }, false);
    await flush();
    expect(p.copy!.textContent).toBe('Copied');
    p.advance(50);
    expect(p.status!.textContent).toBe('Copied');
  });
});

describe('the markup site.js depends on', () => {
  const read = (f: string): string => readFileSync(resolve(SITE, f), 'utf8');
  const pages = ['index.html', 'architecture.html', 'usage.html'];
  const css = read('cloudbitmaps.css');

  /** What is wrong with the pages and the stylesheet, empty when nothing is. */
  function problems(files: Record<string, string>, sheet: string): string[] {
    const out: string[] = [];
    const tags = (html: string, re: RegExp): string[] => [...html.matchAll(re)].map((m) => m[0]);
    for (const [name, html] of Object.entries(files)) {
      if (/<video\b[^>]*\sautoplay\b/.test(html)) out.push(`${name}: a video carries autoplay`);
      for (const v of tags(html, /<video\b[^>]*>/g)) {
        for (const need of ['poster=', 'playsinline', 'preload="metadata"']) {
          if (!v.includes(need)) out.push(`${name}: a video lacks ${need}`);
        }
        if (v.includes('data-autoplay') && !/\smuted\b/.test(v)) out.push(`${name}: no muted`);
        if (v.includes('data-autoplay') && !/\sloop\b/.test(v)) out.push(`${name}: no loop`);
      }
      for (const b of tags(
        html,
        /<(?:button|span)\b[^>]*data-(?:sound-toggle|play-toggle|film-caption)\b[^>]*>/g,
      )) {
        if (!/\shidden\b/.test(b)) out.push(`${name}: not hidden: ${b.slice(0, 60)}`);
        const target = /data-(?:sound|play)-toggle="([^"]+)"/.exec(b);
        if (target !== null && !html.includes(`id="${target[1]}"`)) {
          out.push(`${name}: no element with id ${target[1]}`);
        }
      }
      if (name === 'index.html') {
        if (!/<video\b[^>]*id="home-video"[^>]*aria-hidden="true"/.test(html)) {
          out.push('index.html: the Home video is not aria-hidden');
        }
        if (!/class="h3-prog"[^>]*style="[^"]*\bwidth: 0[;"]/.test(html)) {
          out.push('index.html: the progress bar does not start at width 0');
        }
      }
      if (name === 'architecture.html') {
        const how = /<video\b[^>]*id="how-video"[^>]*>[\s\S]*?<\/video>/.exec(html)?.[0] ?? '';
        if (!/aria-label=/.test(how) || !/\scontrols\b/.test(how))
          out.push('how-video: label or controls');
        if (!/kind="chapters"/.test(how) || !/kind="descriptions"/.test(how))
          out.push('how-video: tracks');
      }
      if (name !== 'index.html' && name !== 'benchmarks.html') {
        const n = tags(html, /<[^>]*role="status"[^>]*data-announce[^>]*>/g).length;
        if (n !== 1 && (name === 'usage.html' || name === 'architecture.html')) {
          out.push(`${name}: expected one status element, found ${n}`);
        }
      }
      if (name === 'usage.html' && /role="tab(?:list)?"/.test(html))
        out.push('usage.html: tab roles');
    }
    if (!/\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/.test(sheet)) {
      out.push('css: no [hidden] rule');
    }
    if (!/\.h3-prog\[data-fallback\]\s*\{[^}]*animation:\s*h3-prog/.test(sheet)) {
      out.push('css: the bar animates without the fallback');
    }
    if (/(?:^|\n)\.h3-prog\s*\{[^}]*animation:\s*h3-prog/.test(sheet)) {
      out.push('css: .h3-prog animates on its own');
    }
    if (!/(?:^|\n)video:focus-visible\s*\{[^}]*outline-offset:\s*calc\(\s*-/.test(sheet)) {
      out.push('css: a film in a box that clips its overflow has no focus ring drawn inside it');
    }
    if (/\boutline:\s*(?:none|0)\b/.test(sheet)) out.push('css: a rule removes the focus ring');
    return out;
  }

  const files = (): Record<string, string> => Object.fromEntries(pages.map((p) => [p, read(p)]));

  it('the real pages and stylesheet pass', () => {
    expect(problems(files(), css)).toEqual([]);
  });

  it('refuses autoplay in markup', () => {
    const f = files();
    f['index.html'] = f['index.html']!.replace(
      '<video id="home-video" data-autoplay',
      '<video autoplay id="home-video" data-autoplay',
    );
    expect(f['index.html']).not.toBe(read('index.html'));
    expect(problems(f, css)).not.toEqual([]);
  });

  it('refuses a Pause button that is not hidden', () => {
    const f = files();
    f['index.html'] = f['index.html']!.replace(
      'data-play-toggle="home-video" hidden',
      'data-play-toggle="home-video"',
    );
    expect(f['index.html']).not.toBe(read('index.html'));
    expect(problems(f, css)).not.toEqual([]);
  });

  it('refuses a stylesheet without the [hidden] rule', () => {
    const sheet = css.replace(/\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/, '');
    expect(sheet).not.toBe(css);
    expect(problems(files(), sheet)).not.toEqual([]);
  });

  it('refuses a stylesheet whose film would show its focus ring outside its clipping box', () => {
    const sheet = css.replace(/(?:^|\n)video:focus-visible\s*\{[^}]*\}/, '');
    expect(sheet).not.toBe(css);
    expect(problems(files(), sheet)).not.toEqual([]);
    const outside = css.replace(
      /(video:focus-visible\s*\{[^}]*outline-offset:\s*)calc\(\s*-/,
      '$1calc(',
    );
    expect(outside).not.toBe(css);
    expect(problems(files(), outside)).not.toEqual([]);
  });

  it('refuses a missing status line and a tab role', () => {
    const f = files();
    f['usage.html'] = f['usage.html']!.replace(' data-announce', '');
    expect(problems(f, css)).not.toEqual([]);
    const g = files();
    g['usage.html'] = g['usage.html']!.replace(
      'role="group" aria-label="Package manager"',
      'role="tablist" aria-label="Package manager"',
    );
    expect(problems(g, css)).not.toEqual([]);
  });
});
