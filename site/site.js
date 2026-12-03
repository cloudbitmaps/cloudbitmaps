// CloudBitmaps 3.0 — page behaviour.
// Render a canvas board (.dc.html) to static HTML: run its Component's renderVals() once,
// then expand {{ }} bindings, <sc-for> and <sc-if>. Event-handler bindings are dropped; the site's
// own script wires behaviour by data attributes. Also exported for the browser (the stepper re-renders).
'use strict';

function lookup(scope, path) {
  path = path.trim();
  if (path === 'true') return true;
  if (path === 'false') return false;
  let v = scope;
  for (const k of path.split('.')) {
    if (v == null) return undefined;
    v = v[k];
  }
  return v;
}

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function interp(text, scope) {
  // drop handler attributes (onClick="{{ fn }}") first
  text = text.replace(/\s+on[A-Z][A-Za-z]*="\{\{[^}]*\}\}"/g, '');
  return text.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (m, p) => {
    const v = lookup(scope, p);
    if (v === undefined || v === null) return '';
    if (typeof v === 'function') return '';
    if (typeof v === 'object') return '';
    return esc(v);
  });
}

// tokenise the template into text and sc-for / sc-if blocks (nested)
function parse(src) {
  const re = /<sc-(for|if)\b([^>]*)>|<\/sc-(for|if)>/g;
  const root = { kind: 'root', kids: [] };
  const stack = [root];
  let last = 0,
    m;
  while ((m = re.exec(src))) {
    if (m.index > last)
      stack[stack.length - 1].kids.push({ kind: 'text', text: src.slice(last, m.index) });
    if (m[1]) {
      const attrs = {};
      m[2].replace(/([\w-]+)="([^"]*)"/g, (_, k, v) => {
        attrs[k] = v;
      });
      const node = { kind: m[1], attrs, kids: [] };
      stack[stack.length - 1].kids.push(node);
      stack.push(node);
    } else {
      stack.pop();
    }
    last = re.lastIndex;
  }
  if (last < src.length) root.kids.push({ kind: 'text', text: src.slice(last) });
  return root;
}

function bindingPath(attr) {
  const m = /\{\{\s*([^}]+?)\s*\}\}/.exec(attr || '');
  return m ? m[1] : null;
}

function render(node, scope) {
  let out = '';
  for (const k of node.kids) {
    if (k.kind === 'text') out += interp(k.text, scope);
    else if (k.kind === 'for') {
      const list = lookup(scope, bindingPath(k.attrs.list)) || [];
      const as = k.attrs.as;
      for (const item of list)
        out += render(k, Object.assign(Object.create(scope), { [as]: item }));
    } else if (k.kind === 'if') {
      const v = lookup(scope, bindingPath(k.attrs.value));
      if (v) out += render(k, scope);
    }
  }
  return out;
}

function renderTemplate(src, vals) {
  return render(parse(src), vals);
}

if (typeof window !== 'undefined') window.dcRender = renderTemplate;

// Page behaviour, by data attribute. Nothing here is needed to read a page: without it every page shows
// its finished state (the stepper on its last step, the video on its poster, the install line for npm).
(function () {
  'use strict';
  var reduce = false;
  var motionQuery = null;
  try {
    motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    reduce = motionQuery.matches;
  } catch (e) {}
  var saveData = false; // a reader on a metered connection keeps the poster, on Home and on How it works
  try {
    saveData = !!(window.navigator.connection && window.navigator.connection.saveData);
  } catch (e) {}
  var reduceHooks = []; // run when the reader turns reduced motion on while a page is open

  // a polite status line for what a screen reader would not otherwise hear: a copy result, a step change
  var live = document.querySelector('[data-announce]');
  function announce(msg) {
    if (!live) return;
    live.textContent = '';
    window.setTimeout(function () {
      live.textContent = msg;
    }, 50);
  }

  // films replaced by their silent animation: { pic, still, moving }, so a reader can stop it
  var fallbacks = new WeakMap();
  var fallbackFilms = []; // the films in `fallbacks`, which a swapped-out video can no longer be found through
  function syncPlayToggles(v, moving) {
    document.querySelectorAll('[data-play-toggle]').forEach(function (btn) {
      if (btn.getAttribute('data-play-toggle') !== v.id) return;
      var label = btn.querySelector('[data-play-label]'),
        path = btn.querySelector('[data-play-path]');
      if (label) label.textContent = moving ? 'Pause' : 'Play';
      if (path) path.setAttribute('d', moving ? 'M9 6v12M15 6v12' : 'M8 5l11 7-11 7z');
    });
  }
  // swap the animation for the poster as a still (Pause), or back (Play)
  function setFallbackMoving(v, moving) {
    var f = fallbacks.get(v);
    if (!f || f.moving === moving) return;
    if (!f.still) {
      var shown = f.pic.querySelector('img');
      f.still = document.createElement('img');
      f.still.src = v.getAttribute('poster');
      f.still.alt = shown.alt;
      f.still.setAttribute('style', shown.getAttribute('style') || '');
    }
    var from = moving ? f.still : f.pic,
      to = moving ? f.pic : f.still;
    if (from.parentNode) from.parentNode.replaceChild(to, from);
    f.moving = moving;
    syncPlayToggles(v, moving);
    var bar = to.parentNode && to.parentNode.querySelector('[data-video-progress]');
    if (bar) bar.style.animationPlayState = moving ? 'running' : 'paused';
  }

  // ---- when a film cannot play (a host or browser that cannot stream it), its silent animation takes its place:
  // an animated WebP, with the GIF behind it for a browser that cannot show one. A reader who prefers reduced
  // motion or has Save-Data keeps the poster and never causes either file to be requested.
  var FILM_GIF = 'assets/video/how-it-works.gif';
  var FILM_WEBP = 'assets/video/how-it-works.webp';
  function useGif(v) {
    if (reduce || saveData || v.getAttribute('data-gif')) return;
    if (v.getAttribute('data-playing')) return; // a film that has played is never replaced
    v.setAttribute('data-gif', 'loading');
    var pic = document.createElement('picture');
    var alt = document.createElement('source');
    alt.type = 'image/webp';
    alt.srcset = FILM_WEBP;
    pic.style.display = 'contents';
    pic.appendChild(alt);
    var img = document.createElement('img');
    pic.appendChild(img);
    img.decoding = 'async';
    img.setAttribute('style', v.getAttribute('style') || '');
    img.alt =
      v.getAttribute('aria-hidden') === 'true'
        ? ''
        : 'How CloudBitmaps works, the film without sound';
    img.onload = function () {
      if (v.getAttribute('data-gif') !== 'loading') return; // dropped: the film started meanwhile
      v.setAttribute('data-gif', 'done');
      if (v.parentNode) v.parentNode.replaceChild(pic, v);
      var bar = pic.parentNode && pic.parentNode.querySelector('[data-video-progress]');
      if (bar) {
        bar.style.width = '';
        bar.setAttribute('data-fallback', '');
      }
      document.querySelectorAll('[data-sound-toggle]').forEach(function (btn) {
        if (btn.getAttribute('data-sound-toggle') !== v.id) return;
        btn.hidden = true;
        var cap = btn.parentNode && btn.parentNode.querySelector('[data-film-caption]');
        if (cap) cap.hidden = true;
      });
      fallbacks.set(v, { pic: pic, still: null, moving: true });
      fallbackFilms.push(v);
      document.querySelectorAll('[data-play-toggle]').forEach(function (btn) {
        if (btn.getAttribute('data-play-toggle') === v.id) btn.hidden = false;
      });
      syncPlayToggles(v, true);
    };
    img.onerror = function () {
      v.setAttribute('data-gif', 'failed');
    };
    img.src = FILM_GIF;
    // the film started while the image was still loading: drop the image request
    v.addEventListener(
      'playing',
      function () {
        if (v.getAttribute('data-gif') === 'loading') {
          alt.removeAttribute('srcset');
          img.removeAttribute('src');
          v.setAttribute('data-gif', 'abandoned');
        }
      },
      { once: true },
    );
  }
  document.querySelectorAll('video').forEach(function (v) {
    // the capture phase also hears the error of a <track> child: only the video itself or its <source> means the film cannot play
    v.addEventListener(
      'error',
      function (e) {
        var t = e.target;
        if (t === v || (t && t.tagName === 'SOURCE')) useGif(v);
      },
      true,
    );
    // an error that fired before this script ran. A reload can report no source (3) for a moment before the source
    // is chosen, so that state is judged again shortly rather than at once
    if (v.error) useGif(v);
    else if (v.networkState === 3)
      window.setTimeout(function () {
        if (v.error || v.networkState === 3) useGif(v);
      }, 250);
  });

  // ---- the Home loop and the How it works film: muted, looping, started by script and only when motion is
  // welcome. A browser or reader that declines autoplay keeps the poster; the stall timer counts only while the
  // page is shown and only until the film reports playing.
  document.querySelectorAll('video[data-autoplay]').forEach(function (v) {
    var bar = v.parentNode.querySelector('[data-video-progress]');
    if (bar)
      v.addEventListener('timeupdate', function () {
        if (v.duration) bar.style.width = ((100 * v.currentTime) / v.duration).toFixed(2) + '%';
      });
    if (reduce || saveData) return; // the poster stays: no play(), no timer
    v.addEventListener('playing', function () {
      v.setAttribute('data-playing', 'true');
    });
    var timer = null;
    var arm = function () {
      if (
        timer ||
        document.hidden ||
        v.getAttribute('data-playing') ||
        v.getAttribute('data-refused')
      )
        return;
      timer = window.setTimeout(function () {
        timer = null;
        if (document.hidden) return; // re-armed when the page is shown again
        if (!v.getAttribute('data-playing') && !v.getAttribute('data-refused')) useGif(v);
      }, 6000);
    };
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        if (timer) {
          window.clearTimeout(timer);
          timer = null;
        }
      } else arm();
    });
    var p = v.play();
    if (p && p.catch)
      p.catch(function (err) {
        var name = err && err.name;
        if (name === 'NotAllowedError') {
          // autoplay declined by the browser or the reader: keep the poster
          v.setAttribute('data-refused', 'true');
          if (timer) {
            window.clearTimeout(timer);
            timer = null;
          }
        } else if (name === 'NotSupportedError') useGif(v); // this source cannot play
        // AbortError (a load interrupted, as by pause()): nothing
      });
    arm();
  });
  // Home has a sound toggle, shown only once the film is playing; its state follows the muted flag of the video
  document.querySelectorAll('[data-sound-toggle]').forEach(function (btn) {
    var v = document.getElementById(btn.getAttribute('data-sound-toggle'));
    if (!v) return;
    var path = btn.querySelector('[data-sound-path]');
    var sync = function () {
      btn.setAttribute('aria-pressed', v.muted ? 'false' : 'true');
      if (path)
        path.setAttribute(
          'd',
          v.muted ? 'M17 9l5 6M22 9l-5 6' : 'M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12',
        );
    };
    v.addEventListener('volumechange', sync);
    v.addEventListener('playing', function () {
      if (v.getAttribute('data-gif') !== 'done') {
        btn.hidden = false;
        var cap = btn.parentNode.querySelector('[data-film-caption]');
        if (cap) cap.hidden = false;
      }
    });
    btn.addEventListener('click', function () {
      v.muted = !v.muted; // never play(): the button exists only once the film has played
    });
  });

  // ---- Pause / Play for a film that starts by itself (Home), and for the animation that replaces either film
  document.querySelectorAll('[data-play-toggle]').forEach(function (btn) {
    var v = document.getElementById(btn.getAttribute('data-play-toggle'));
    if (!v) return;
    var label = btn.querySelector('[data-play-label]'),
      path = btn.querySelector('[data-play-path]');
    var show = function (moving) {
      if (label) label.textContent = moving ? 'Pause' : 'Play';
      if (path) path.setAttribute('d', moving ? 'M9 6v12M15 6v12' : 'M8 5l11 7-11 7z');
    };
    // a film with its own controls already pauses; its button waits for the animation that replaces it
    if (!v.hasAttribute('controls'))
      v.addEventListener('playing', function () {
        btn.hidden = false;
      });
    v.addEventListener('play', function () {
      show(true);
    });
    v.addEventListener('pause', function () {
      show(false);
    });
    btn.addEventListener('click', function () {
      var f = fallbacks.get(v);
      if (f) {
        setFallbackMoving(v, !f.moving);
        return;
      }
      if (v.paused) {
        var p = v.play();
        if (p && p.catch) p.catch(function () {});
      } else v.pause();
    });
  });

  // a reader who turns reduced motion on while a page is open: stop what moves (turning it off changes nothing,
  // because the reader can press Play)
  reduceHooks.push(function () {
    document.querySelectorAll('video[data-autoplay]').forEach(function (v) {
      v.pause();
    });
    fallbackFilms.forEach(function (v) {
      setFallbackMoving(v, false);
    });
  });
  if (motionQuery) {
    var onMotion = function (e) {
      if (!e.matches) return;
      reduce = true;
      reduceHooks.forEach(function (fn) {
        fn();
      });
    };
    if (motionQuery.addEventListener) motionQuery.addEventListener('change', onMotion);
    else if (motionQuery.addListener) motionQuery.addListener(onMotion);
  }

  // ---- the package-manager tabs on the quickstart
  document.querySelectorAll('[data-pm]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var pm = btn.getAttribute('data-pm');
      var cmd = '';
      document.querySelectorAll('[data-pm-cmd]').forEach(function (pre) {
        // the coloured command for each manager is written into the page as a template beside the block, so nothing
        // is coloured here and no markup is built from a string
        var tpl = pre.parentNode.querySelector('template[data-pm-tpl="' + pm + '"]');
        if (!tpl) return;
        pre.replaceChildren(tpl.content.cloneNode(true));
        cmd = pre.textContent;
      });
      document.querySelectorAll('[data-pm]').forEach(function (b) {
        var on = b === btn;
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.classList.toggle('is-on', on);
      });
      if (cmd !== '') announce('Install command: ' + cmd);
    });
  });

  // ---- copy buttons on code
  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var pre = btn.closest('figure').querySelector('pre');
      var done = function (ok) {
        btn.textContent = ok ? 'Copied' : 'Copy failed';
        announce(ok ? 'Copied' : 'Copy failed');
        window.setTimeout(function () {
          btn.textContent = 'Copy';
        }, 1600);
      };
      if (window.navigator.clipboard && window.navigator.clipboard.writeText)
        window.navigator.clipboard.writeText(pre.innerText).then(
          function () {
            done(true);
          },
          function () {
            done(false);
          },
        );
      else done(false);
    });
  });

  // ---- the drawings on How it works: each is scaled so its content (the drawing less its inset margins) fills the
  // page column exactly; a drawing that would fall below its minimum scale scrolls inside its own frame instead
  var fits = document.querySelectorAll('[data-fit-width]');
  if (fits.length) {
    var fit = function () {
      fits.forEach(function (el) {
        var frame = el.parentNode,
          w = frame.clientWidth,
          full = +el.getAttribute('data-fit-width'),
          inset = +el.getAttribute('data-fit-inset') || 0,
          min = +el.getAttribute('data-fit-min') || 0;
        if (!(w > 0)) return;
        var z = Math.max(min, Math.min(1, w / full));
        el.style.zoom = z.toFixed(4);
        el.style.marginLeft = ((w - full * z) / 2 / z - inset).toFixed(2) + 'px';
        if (full * z > w + 0.5) {
          el.style.marginLeft = -inset + 'px';
          frame.setAttribute('data-scroll', '');
        } else frame.removeAttribute('data-scroll');
      });
    };
    fit();
    window.addEventListener('resize', fit);
  }

  // ---- the request-by-request stepper on How it works (it was the Demo page's job)
  var root = document.querySelector('[data-d1-root]'),
    tpl = document.getElementById('d1-template');
  if (root && tpl && window.dcRender) {
    var state = { step: reduce ? 5 : 0, playing: !reduce };
    var N = 6;
    var titles = [
      'Ask',
      'Read the notes',
      'Read the contents pages',
      'Compare keys',
      'Fetch only the overlap',
      'Answer',
    ];
    var short = ['Ask', 'Notes', 'Contents', 'Compare', 'Fetch', 'Answer'];
    var texts = [
      'Your code calls intersect. There is no database server in between: every request below goes straight from your process to your bucket.',
      'One small read per list finds its note: which version is current. So a query never sees a half-written list.',
      'One read of the last 256 KiB of each file gets its contents page: every chunk key. No ids have been read yet.',
      'In your process, the two contents pages are compared. Only 100 keys are on both, so only those chunks can hold a match.',
      'The 100 shared chunks sit together, so one ranged GET per list pulls just them. Every other chunk is never requested, so it is never billed.',
      'The chunks are matched in memory and the ids stream back: the high-value customers in the EU. No server, nothing left running.',
    ];
    var reqDefs = [
      { t: 'GET note', n: 'high-value', step: 1 },
      { t: 'GET note', n: 'eu-residents', step: 1 },
      { t: 'GET contents page', n: 'high-value', step: 2 },
      { t: 'GET contents page', n: 'eu-residents', step: 2 },
      { t: 'GET range, 100 chunks', n: 'high-value', step: 4 },
      { t: 'GET range, 100 chunks', n: 'eu-residents', step: 4 },
    ];
    var codeStates = [
      'calls intersect()',
      'waiting on the notes',
      'waiting on the contents pages',
      'comparing chunk keys',
      'waiting on the ranged reads',
      'matching chunks → ids',
    ];
    var vals = function () {
      var s = state.step;
      var fileCells = function (shift) {
        var out = [];
        for (var i = 0; i < 40; i++) {
          var shared = i === shift || i === shift + 1;
          if (s >= 4 && shared)
            out.push('background: var(--chunk); box-shadow: 0 0 10px rgba(23,111,255,.5)');
          else if (s === 3 && shared)
            out.push('background: var(--bg); box-shadow: inset 0 0 0 2px var(--chunk)');
          else out.push('background: var(--cell); opacity: ' + (s >= 4 ? '0.3' : '1'));
        }
        return out;
      };
      var lit =
        'background: var(--chip); color: var(--ink); box-shadow: inset 0 0 0 1px var(--chunk)';
      var idle =
        'background: transparent; color: var(--muted); box-shadow: inset 0 0 0 1px var(--rule2)';
      var busy = s === 0 || s === 3 || s === 5;
      return {
        chips: short.map(function (t, i) {
          return {
            i: i,
            label: i + 1 + '  ' + t,
            on: i === s,
            style:
              i === s
                ? 'background: var(--ink); color: var(--bg); border: 1px solid var(--ink)'
                : 'background: var(--bg); color: var(--text); border: 1px solid var(--rule2)',
            prog: i === s && state.playing ? (s % 2 ? 'cb-pb' : 'cb-pa') : '',
            width: i < s || (i === s && !state.playing) ? '100%' : '0',
          };
        }),
        playState: state.playing ? 'running' : 'paused',
        playLabel: state.playing ? 'Pause' : 'Play',
        codeRing: busy
          ? 'box-shadow: inset 0 0 0 2px var(--chunk)'
          : 'box-shadow: inset 0 0 0 1px var(--rule2)',
        codeState: codeStates[s],
        reqs: reqDefs.map(function (r) {
          return {
            t: r.t,
            n: r.n,
            state: s < r.step ? 'later' : '',
            style:
              s < r.step
                ? 'background: transparent; border: 1px dashed var(--rule2)'
                : s === r.step
                  ? 'opacity: 1; background: var(--chip); color: var(--ink); border: 1px solid var(--chunk)'
                  : 'opacity: 1; background: var(--bg); color: var(--text); border: 1px solid var(--rule2)',
          };
        }),
        files: [
          { name: 'high-value', shift: 6 },
          { name: 'eu-residents', shift: 6 },
        ].map(function (f) {
          return {
            name: f.name,
            cells: fileCells(f.shift),
            ptrStyle: s === 1 ? lit : idle,
            indexStyle:
              s === 2 || s === 3 ? 'background: var(--chunk)' : 'background: var(--rule2)',
          };
        }),
        stepNo: s + 1,
        stepTitle: titles[s],
        stepText: texts[s],
        totals: [
          { l: 'Requests', v: s >= 5 ? '6 GETs' : '—' },
          { l: 'Median time on S3', v: s >= 5 ? '103.85 ms' : '—' },
        ],
      };
    };
    var draw = function () {
      var active = document.activeElement,
        key =
          active && root.contains(active)
            ? active.getAttribute('data-d1') || 'go' + active.getAttribute('data-d1-go')
            : null;
      root.innerHTML = window.dcRender(tpl.textContent, vals());
      if (key) {
        var again =
          key.indexOf('go') === 0
            ? root.querySelector('[data-d1-go="' + key.slice(2) + '"]')
            : root.querySelector('[data-d1="' + key + '"]');
        if (again) again.focus();
      }
    };
    var go = function (n) {
      state.step = (n + N) % N;
      state.playing = false;
      draw();
      announce(
        'Step ' +
          (state.step + 1) +
          ' of ' +
          N +
          ', ' +
          titles[state.step] +
          '. ' +
          texts[state.step],
      );
    };
    root.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      if (b.hasAttribute('data-d1-go')) go(+b.getAttribute('data-d1-go'));
      else if (b.getAttribute('data-d1') === 'back') go(state.step - 1);
      else if (b.getAttribute('data-d1') === 'next') go(state.step + 1);
      else if (b.getAttribute('data-d1') === 'play') {
        state.playing = !state.playing;
        draw();
      }
    });
    reduceHooks.push(function () {
      state.playing = false;
      draw();
    });
    window.setInterval(function () {
      if (state.playing) {
        state.step = (state.step + 1) % N;
        draw();
      }
    }, 3400);
    draw();
  }
})();
