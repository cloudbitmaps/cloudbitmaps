"""Every internal link and asset reference in site/ must resolve, and the crawler files must agree with reality.

Four checks, from the same premise: a page nobody linked, a page nobody listed, a page with no preview image and a header that drifted from the others all fail silently.

1. LINKS. Cross-links accumulate while pages are built one at a time, and a link to a page that does not exist
   yet is indistinguishable from a typo unless something enumerates them. This prints outstanding targets rather
   than only failing, so the list doubles as the build queue.

2. CRAWLER FILES. robots.txt, sitemap.xml and llms.txt must all three exist, and a move of the site directory
   can lose them silently: tests/docs/version-claims.test.ts fails without llms.txt, but nothing else notices
   robots.txt or sitemap.xml missing, so without this the site would deploy with no crawler directives and no
   sitemap, and the only symptom would be search traffic that never arrives.

   The sitemap check is deliberately BIDIRECTIONAL: the set of <loc> entries must equal the set of canonical URLs
   the pages declare. A one-way "every page is listed" check passes a sitemap that still advertises a deleted page,
   and a one-way "every listing exists" check passes one that leaves a page out. Rebuilding the sitemap from the
   canonicals is a one-liner; the point of the check is that the rebuild cannot be forgotten.

3. LINK PREVIEWS. Every page must declare its preview tags exactly once, and the image they name must be a whole
   PNG on the page's own origin whose size equals the declared width and height. A scraper drops or crops an image
   that disagrees with its tags, and the only symptom is a bare link in a feed. The check counts `og:*` tags only
   when spelled with `property`, as the Open Graph protocol defines them, accepts `name` or `property` for
   `twitter:*`, and requires `twitter:image:alt` explicitly so the alt text does not depend on X's fallback to
   `og:image:alt`.

4. THE HEADER. Every page with the main navigation carries the same tabs in the same order, each resolving to the same
   place from any depth, with `aria-current="page"` on this page's own tab at most once and never on the home page.
"""

import re, sys, glob, os, struct
from urllib.parse import urlsplit

# The shared reader, imported without leaving a `__pycache__/` in the tree for the directory-README gate to find.
sys.dont_write_bytecode = True
import site_markup  # noqa: E402

ROOT = 'site'
# Recursive, because the site is not flat: `site/flavors/roaring.html` sits where its canonical `/flavors/roaring`
# URL resolves, and a depth-one glob would quietly exclude it from every check in this file.
pages = sorted(glob.glob(f'{ROOT}/**/*.html', recursive=True))
failed = False


def rel(page):
    """A page's path relative to site/ — 'usage.html', 'flavors/roaring.html'. The identity used throughout."""
    return os.path.relpath(page, ROOT).replace(os.sep, '/')


def clean_url_file(url_path):
    """The file the host serves for a root-absolute URL path (`/x` is x.html, else x/index.html), or None."""
    p = url_path.strip('/')
    for candidate in (['index.html'] if not p else [f'{p}.html', f'{p}/index.html']):
        if os.path.exists(os.path.join(ROOT, candidate)):
            return os.path.join(ROOT, candidate)
    return None


def resolve_ref(page, target):
    """Resolve a link/asset target the way a BROWSER would: relative to the page holding it, not to site/.

    Joining onto site/ (`os.path.join(ROOT, target)`) is the same thing only while every page sits at the top
    level. From `site/flavors/roaring.html`, `../cloudbitmaps.css` joined onto site/ resolves to
    `site/../cloudbitmaps.css` — the repo root — and would be reported as a broken asset on a page whose
    stylesheet is perfectly fine. Anchoring on the page's own directory is what makes nesting checkable at all.

    The one exception is `404.html` (see the header): its root-absolute references resolve against site/ with
    the host's clean-URL rule, and an unresolved one comes back as the path it would have been.
    """
    if rel(page) == '404.html' and target.startswith('/') and not target.startswith('//'):
        file_part = target.split('#')[0].split('?')[0]
        return clean_url_file(file_part) or os.path.normpath(os.path.join(ROOT, file_part.lstrip('/')))
    return os.path.normpath(os.path.join(os.path.dirname(page), target))

# ── 1 · internal references, and the fragments on them ────────────────────────────────────────────────────
# The fragment half matters. A check that throws the fragment away before looking verifies `usage.html#api` as
# far as "usage.html exists" and no further, and prints "all internal references resolve" for a link to
# `usage.html#nonexistent-anchor`; one that skips pure `#foo` same-page links checks none of them. A broken
# fragment does not 404 — the browser silently lands the reader at the top of the page — so this is precisely
# the class of defect that needs a gate.
# Keyed by path-relative-to-site, not basename: two pages in different directories may share a filename, and
# collapsing them would check one page's fragments against the other's ids.
ids_by_page = {rel(p): set(re.findall(r'\bid="([^"]+)"', open(p).read())) for p in pages}

missing = {}
bad_frags = {}
for page in pages:
    html = re.sub(r'<!--.*?-->', '', open(page).read(), flags=re.S)
    refs = set()
    for attr in ('href', 'src'):
        for m in re.finditer(attr + r'="([^"]+)"', html):
            t = m.group(1)
            if t.startswith(('http://', 'https://', 'mailto:', 'data:')):
                continue
            if t.startswith('#'):
                # Same-page anchor: the target file IS this page.
                target, frag = rel(page), t[1:]
            else:
                file_part, _, frag = t.partition('#')
                if file_part:
                    refs.add(file_part)
                target = (
                    rel(resolve_ref(page, file_part)) if file_part else rel(page)
                )
            if frag and target in ids_by_page and frag not in ids_by_page[target]:
                bad_frags.setdefault(f'{target}#{frag}', []).append(rel(page))
    for t in sorted(refs):
        if not t:
            continue
        if not os.path.exists(resolve_ref(page, t)):
            missing.setdefault(f'{rel(page)} → {t}', []).append(rel(page))

if missing:
    failed = True
    print(f'site-links: {len(missing)} unresolved target(s) across {len(pages)} page(s)')
    for t, srcs in sorted(missing.items()):
        print(f'    {t:26} linked from {", ".join(sorted(set(srcs)))}')
else:
    print(f'site-links: all internal references resolve across {len(pages)} page(s).')

if bad_frags:
    failed = True
    print(f'site-links: {len(bad_frags)} link(s) point at an id that does not exist')
    for t, srcs in sorted(bad_frags.items()):
        print(f'    {t:34} linked from {", ".join(sorted(set(srcs)))}')
else:
    n_frags = sum(
        len(re.findall(r'(?:href|src)="[^"]*#[^"]+"', re.sub(r'<!--.*?-->', '', open(p).read(), flags=re.S)))
        for p in pages
    )
    # Counted and printed so that a refactor which removes every fragment link cannot leave this reporting
    # success over an empty set — the vacuous-pass failure mode.
    print(f'site-links: {n_frags} fragment link(s) resolve to a real id.')

# ── 2 · external links leave the site in a new tab ────────────────────────────────────────────────────────
# Every off-site anchor opens in a new tab, so following one does not throw away the page someone was reading.
# Three attributes make that safe and legible rather than merely working:
#
#   target="_blank"  — the behaviour itself.
#   rel="noopener"   — the security half: without it the opened page can reach back through `window.opener`.
#                      Deliberately NOT `noreferrer`, which would also strip the Referer header and with it
#                      GitHub's ability to see that the traffic came from here.
#   aria-label       — a new tab with no warning is disorienting for a screen-reader user. The label repeats
#                      the visible text before adding the hint, which keeps WCAG 2.5.3 (Label in Name) intact.
#
# `<link rel="canonical">` and `<meta>` URLs are absolute too but are not anchors, so the pattern below is
# anchored on `<a ` specifically rather than on "contains https://".
ANCHOR_RE = re.compile(r'<a\s[^>]*href="https?://[^"]+"[^>]*>', re.I)
ext_problems = {}
ext_count = 0
for page in pages:
    html = re.sub(r'<!--.*?-->', '', open(page).read(), flags=re.S)
    for m in ANCHOR_RE.finditer(html):
        tag = m.group(0)
        ext_count += 1
        missing_attrs = []
        if 'target="_blank"' not in tag:
            missing_attrs.append('target="_blank"')
        if 'noopener' not in tag:
            missing_attrs.append('rel="noopener"')
        if 'aria-label' not in tag:
            missing_attrs.append('aria-label="… (opens in a new tab)"')
        if missing_attrs:
            href = re.search(r'href="([^"]+)"', tag).group(1)
            ext_problems.setdefault(
                f'{os.path.basename(page)} → {href}', []
            ).extend(missing_attrs)

if ext_problems:
    failed = True
    print(f'site-links: {len(ext_problems)} external link(s) not set to open in a new tab')
    for where, attrs in sorted(ext_problems.items()):
        print(f'    {where}\n        missing: {", ".join(sorted(set(attrs)))}')
elif ext_count == 0:
    # A page set with no external anchors at all would otherwise make the check above vacuously true.
    print('site-links: no external anchors found — check skipped (was this intended?)')
else:
    print(f'site-links: {ext_count} external link(s) open in a new tab, with rel=noopener.')

# ── 3 · the crawler files ─────────────────────────────────────────────────────────────────────────────────
REQUIRED = ['robots.txt', 'sitemap.xml', 'llms.txt']
absent = [f for f in REQUIRED if not os.path.exists(os.path.join(ROOT, f))]
if absent:
    failed = True
    print(f'site-links: {len(absent)} crawler file(s) missing from {ROOT}/')
    for f in absent:
        print(f'    {f}')
else:
    canonical = set()
    for page in pages:
        for line in open(page):
            if 'rel="canonical"' in line:
                m = re.search(r'href="([^"]+)"', line)
                if m:
                    canonical.add(m.group(1))
    listed = set(re.findall(r'<loc>([^<]+)</loc>', open(os.path.join(ROOT, 'sitemap.xml')).read()))

    unlisted = canonical - listed
    stale = listed - canonical
    if unlisted or stale:
        failed = True
        print('site-links: sitemap.xml disagrees with the pages\' canonical URLs')
        for u in sorted(unlisted):
            print(f'    not in the sitemap   {u}')
        for u in sorted(stale):
            print(f'    no page claims it    {u}')
        print('\n    Rebuild it from the canonicals rather than editing by hand.')
    else:
        print(f'site-links: robots/sitemap/llms present; sitemap matches {len(canonical)} canonical URL(s).')

    # A page with no canonical at all would silently shrink the comparison set on both sides and pass. Only the
    # indexable pages are counted: a `noindex` page (a redirect stub, the 404 page) is not one (see the header).
    def noindex(page):
        return any(
            n == 'meta' and a.get('name', '').lower() == 'robots' and 'noindex' in a.get('content', '').lower()
            for n, a in site_markup.tags(open(page).read())
        )

    indexable = [p for p in pages if not noindex(p)]
    declared_by = {}
    for p in indexable:
        for line in open(p):
            if 'rel="canonical"' in line:
                m = re.search(r'href="([^"]+)"', line)
                if m:
                    declared_by.setdefault(m.group(1), []).append(rel(p))
    if len(declared_by) != len(indexable):
        failed = True
        print(
            f'site-links: {len(indexable)} indexable page(s) but {len(declared_by)} distinct canonical URL(s) — '
            'a page without <link rel="canonical"> (or two sharing one) makes the sitemap check vacuous for that page.'
        )

    # ── 4 · every advertised URL must actually SERVE the page that claims it ───────────────────────────────
    # The bidirectional check above compares two sets of strings we wrote ourselves. Both can agree perfectly on
    # a URL that does not exist. If `/flavors/roaring` is the sitemap entry, the canonical AND the og:url of the
    # roaring page while the file sits at `site/flavors-roaring.html`, Cloudflare has nothing to serve at that
    # path and falls back to the home page. Every string matches every other string, and the flagship flavor
    # page tells Google to index it at a URL returning someone else's content.
    #
    # Internal consistency is not resolution. This resolves each <loc> against the files that will actually be
    # deployed, using Pages' clean-URL rules:  /  → index.html ·  /x  → x.html, else x/index.html.
    def serves(url_path):
        p = url_path.strip('/')
        if not p:
            return 'index.html' if os.path.exists(os.path.join(ROOT, 'index.html')) else None
        for candidate in (f'{p}.html', f'{p}/index.html'):
            if os.path.exists(os.path.join(ROOT, candidate)):
                return candidate
        return None

    unresolved = {}
    for loc in sorted(listed):
        path = re.sub(r'^https?://[^/]+', '', loc)
        hit = serves(path)
        if hit is None:
            unresolved[loc] = 'nothing to serve — Pages will fall back to another page'
        else:
            # And it must be the page that CLAIMS that URL, not merely some page. A file existing at the path is
            # necessary but not sufficient: the canonical is what tells search engines which URL is the real one.
            declared = re.search(
                r'rel="canonical"\s+href="([^"]+)"', open(os.path.join(ROOT, hit)).read()
            )
            if not declared or declared.group(1).rstrip('/') != loc.rstrip('/'):
                got = declared.group(1) if declared else '(none)'
                unresolved[loc] = f'served by {hit}, whose canonical is {got}'

    if unresolved:
        failed = True
        print(f'site-links: {len(unresolved)} sitemap URL(s) do not resolve to the page that claims them')
        for loc, why in sorted(unresolved.items()):
            print(f'    {loc}\n        {why}')
    else:
        print(f'site-links: all {len(listed)} sitemap URL(s) resolve to the page declaring them.')

# ── 5 · nothing loads from another origin ─────────────────────────────────────────────────────────────────
# The pages are self-contained: no CDN, no web fonts, no third-party scripts. That is a privacy property as much
# as a performance one — a font from another origin tells that origin who read the page — and the site README
# states it as a rule, which this enforces. So every reference a browser FETCHES while rendering a page must be
# relative:
#   - `src`, `srcset`, `poster` and `data` on any element;
#   - `href` on a `<link>` that loads something (a stylesheet, an icon, a preload, a preconnect, a manifest), on
#     `<base>`, which re-points every relative load on the page, and on SVG's `<image>`, `<use>` and `<feImage>`;
#   - any absolute URL in the stylesheet, a page's `<style>` or a `style` attribute: `url()`, `@import`, `image-set`;
#   - any absolute URL string in a script, the `.js` files and each page's inline scripts alike, which is how
#     `fetch`, a dynamic `import` or an injected tag reaches another origin.
# Anchors are links a reader follows, not loads, and `<link rel="canonical">`, `alternate`, `me`, `author`,
# `license` and `help` name a URL without fetching it, so those may be absolute; so may `<meta>` content, which
# a crawler reads and the page never loads. Markup is read through `site_markup.py`, so a single-quoted or
# unquoted attribute, a `>` inside a value and an inline script are read like any other.
NOT_A_LOAD = {'canonical', 'alternate', 'me', 'author', 'license', 'help'}
ABSOLUTE = re.compile(r'^\s*(?:[a-z][a-z0-9+.-]*:|//)', re.I)
SAFE_SCHEME = re.compile(r'^\s*(?:data:|about:|blob:|#)', re.I)
# An XML namespace names a vocabulary, and nothing fetches it: `createElementNS` takes one.
NAMESPACES = {'http://www.w3.org/2000/svg', 'http://www.w3.org/1999/xhtml', 'http://www.w3.org/1999/xlink'}
SVG_HREF = {'image', 'use', 'feimage'}
CSS_URL = re.compile(r"""(?:https?|wss?):|url\(\s*['"]?\s*//|@import\s+['"]\s*//""", re.I)
JS_URL = re.compile(r'^(?:(?:https?|wss?):|//[a-z0-9])', re.I)


def off_origin(target):
    return bool(ABSOLUTE.match(target)) and not SAFE_SCHEME.match(target)


loads = {}
n_loads = 0
for page in pages:
    html = open(page).read()
    where = rel(page)
    for name, attrs in site_markup.tags(html):
        for attr in ('src', 'srcset', 'poster', 'data'):
            if attr not in attrs:
                continue
            n_loads += 1
            for part in attrs[attr].split(',') if attr == 'srcset' else [attrs[attr]]:
                target = part.strip().split(' ')[0]
                if off_origin(target):
                    loads.setdefault(where, []).append(f'<{name} {attr}="{target}">')
        hrefs = [attrs[a] for a in ('href', 'xlink:href') if a in attrs]
        if not hrefs:
            continue
        rels = set(attrs.get('rel', '').lower().split())
        # A `<link>` loads unless every one of its rels only names a URL; one with no rel at all is read as a load.
        if (name == 'link' and not (rels and rels <= NOT_A_LOAD)) or name == 'base' or name in SVG_HREF:
            for target in hrefs:
                n_loads += 1
                if off_origin(target):
                    loads.setdefault(where, []).append(f'<{name} href="{target}">')
    for css in site_markup.inline_styles(html):
        n_loads += 1
        for m in CSS_URL.finditer(site_markup.css_code(css)):
            loads.setdefault(where, []).append(f'style: {css.strip()[:80]}')
            break
for sheet in sorted(glob.glob(f'{ROOT}/**/*.css', recursive=True)):
    css = site_markup.css_code(open(sheet).read())
    n_loads += 1
    for line in css.splitlines():
        if CSS_URL.search(line):
            loads.setdefault(os.path.relpath(sheet, ROOT), []).append(line.strip()[:100])

# The scripts: no URL at all, apart from an XML namespace. Neither script on the site fetches anything, and an
# absolute URL in one is the first step to a script that does.
for where, source in site_markup.site_scripts(ROOT, pages):
    for literal in site_markup.js_strings(site_markup.js_code(source)):
        if JS_URL.match(literal) and literal not in NAMESPACES:
            loads.setdefault(where, []).append(literal)

if loads:
    failed = True
    print(f'site-links: {sum(len(v) for v in loads.values())} reference(s) load from another origin')
    for where, refs in sorted(loads.items()):
        print(f'    {where}')
        for r in refs:
            print(f'        {r}')
    print('\n    The pages load nothing from another origin: copy the asset into site/ and reference it relatively.')
elif n_loads == 0:
    failed = True
    print('site-links: found no resource references at all — the origin check is measuring nothing')
else:
    print(f'site-links: all {n_loads} resource reference(s) load from this origin.')

# ── 6 · every page carries a link preview, and the image behind it is served at the size it declares ─────────
# Each tag is required exactly once: a missing tag drops the preview, and a repeated one is read by different
# crawlers differently (a browser takes the first, some scrapers the last). `twitter:image:alt` is required
# explicitly so the alt text does not depend on X's fallback to `og:image:alt`. The image URL must sit on the page's own origin (the scheme and
# host of its `og:url`, else its canonical), and its path must name a file under site/ that is a PNG whose header
# size equals `og:image:width` x `og:image:height`: a scraper rejects or crops an image that disagrees with its
# declared size, and a file cut short (no closing IEND chunk) is not a whole PNG. `og:*` tags count only when
# spelled with `property`, as the Open Graph protocol defines them; `twitter:*` tags count with `name` or `property`.
# A tag spelled the wrong way counts as missing. The alt, width and height values must be non-empty after
# stripping; a missing `content` is empty. Only origins are compared, so a page whose `og:url` carries a path is
# not penalised for it.
PREVIEW_TAGS = (
    'og:image', 'og:image:width', 'og:image:height', 'og:image:alt',
    'twitter:card', 'twitter:image', 'twitter:image:alt',
)
PNG_SIGNATURE = b'\x89PNG\r\n\x1a\n'
PNG_IEND = b'\x00\x00\x00\x00IEND\xaeB\x60\x82'
NON_EMPTY_TAGS = ('og:image:width', 'og:image:height', 'og:image:alt', 'twitter:image:alt')


def png_size(path):
    """`(width, height)` from a PNG's IHDR, or a string saying why the file cannot be read as one."""
    try:
        with open(path, 'rb') as f:
            head = f.read(24)
            f.seek(0, os.SEEK_END)
            tail = b''
            if f.tell() >= 12:
                f.seek(-12, os.SEEK_END)
                tail = f.read(12)
    except OSError as e:
        return f'cannot be read ({e.strerror})'
    if len(head) < 24 or head[:8] != PNG_SIGNATURE or head[12:16] != b'IHDR':
        return 'is not a PNG it can read (bad signature or IHDR)'
    if tail != PNG_IEND:
        return 'is not a whole PNG (no IEND chunk at its end)'
    return struct.unpack('>II', head[16:24])


preview_problems = []
for page in pages:
    where = rel(page)
    values = {}
    for name, attrs in site_markup.tags(open(page).read()):
        if name == 'meta':
            for attr in ('property', 'name'):
                key = attrs.get(attr)
                if key is None or (attr == 'name' and key.startswith('og:')):
                    continue
                if key in PREVIEW_TAGS or key == 'og:url':
                    values.setdefault(key, []).append(attrs.get('content', ''))
        elif name == 'link' and 'canonical' in attrs.get('rel', '').lower().split():
            values.setdefault('canonical', []).append(attrs.get('href', ''))
    for tag in PREVIEW_TAGS:
        n = len(values.get(tag, []))
        if n != 1:
            preview_problems.append(f'{where}: {tag} appears {n} time(s), needs exactly one (og:* tags must use property=, twitter:* may use name= or property=)')
    one = {t: values[t][0] for t in PREVIEW_TAGS if len(values.get(t, [])) == 1}
    for tag in NON_EMPTY_TAGS:
        if tag in one and not one[tag].strip():
            preview_problems.append(f'{where}: {tag} has an empty content, needs a value')
    if one.get('twitter:card', 'summary_large_image') != 'summary_large_image':
        preview_problems.append(f'{where}: twitter:card is "{one["twitter:card"]}", needs "summary_large_image"')
    image = one.get('og:image')
    if 'twitter:image' in one and image is not None and one['twitter:image'] != image:
        preview_problems.append(f'{where}: twitter:image "{one["twitter:image"]}" differs from og:image "{image}"')
    if image is None:
        continue
    page_url = (values.get('og:url') or values.get('canonical') or [''])[0]
    page_origin = urlsplit(page_url)
    image_url = urlsplit(image)
    if not (page_origin.scheme and page_origin.netloc):
        preview_problems.append(f'{where}: og:image cannot be origin-checked, the page has no absolute og:url or canonical')
    elif (image_url.scheme, image_url.netloc) != (page_origin.scheme, page_origin.netloc):
        preview_problems.append(
            f'{where}: og:image "{image}" is not on the page\'s own origin {page_origin.scheme}://{page_origin.netloc}'
        )
        continue
    target = os.path.normpath(os.path.join(ROOT, image_url.path.lstrip('/')))
    if not target.startswith(ROOT + os.sep) or not os.path.isfile(target):
        preview_problems.append(f'{where}: og:image "{image}" names no file under {ROOT}/')
        continue
    size = png_size(target)
    if isinstance(size, str):
        preview_problems.append(f'{where}: og:image file {os.path.relpath(target, ROOT)} {size}')
        continue
    declared = []
    for tag in ('og:image:width', 'og:image:height'):
        v = one.get(tag, '')
        declared.append(int(v) if v.isdigit() else None)
    for tag, got, want in (('og:image:width', size[0], declared[0]), ('og:image:height', size[1], declared[1])):
        if tag in one and got != want:
            preview_problems.append(
                f'{where}: {tag} is "{one[tag]}" but {os.path.relpath(target, ROOT)} is {size[0]}x{size[1]}'
            )

if preview_problems:
    failed = True
    print(f'site-links: {len(preview_problems)} link-preview problem(s) across {len(pages)} page(s)')
    for p in preview_problems:
        print(f'    {p}')
elif not pages:
    failed = True
    print('site-links: no pages found — the link-preview check is measuring nothing')
else:
    print(f'site-links: all {len(pages)} page(s) carry a link preview whose PNG exists at its declared size.')

# 4. THE HEADER. Every page that carries the main navigation carries the same one: the same tabs in the same order,
# each resolving to the same place whatever the page's own depth (`../usage.html` from the Roaring page is `usage.html`),
# with `aria-current="page"` on the tab whose target is the page itself, once at most, and never on the home page.
NAV_RE = re.compile(r'<nav\s[^>]*class="site-nav"[^>]*>(.*?)</nav>', re.S)
TAB_RE = re.compile(r'<a\s([^>]*)>(.*?)</a\s*>', re.S)


def nav_tabs(page, html):
    """The ordered (target, text, current) of a page's main navigation, or None when it has none."""
    m = NAV_RE.search(html)
    if m is None:
        return None
    tabs = []
    for attrs, inner in TAB_RE.findall(m.group(1)):
        href = re.search(r'href="([^"]*)"', attrs)
        target = href.group(1) if href else ''
        if not ABSOLUTE.match(target):
            target = rel(resolve_ref(page, target))
        text = re.sub(r'\s+', ' ', re.sub(r'<[^>]+>', '', inner)).strip()
        tabs.append((target, text, 'aria-current="page"' in attrs))
    return tabs


nav_problems = []
home = None
navs = {}
for page in pages:
    tabs = nav_tabs(page, open(page, encoding='utf-8').read())
    if tabs is not None:
        navs[rel(page)] = tabs
home = navs.get('index.html')
if home is None:
    nav_problems.append('index.html has no <nav class="site-nav">, so there is no header to compare the others with')
else:
    want = [(t[0], t[1]) for t in home]
    for name, tabs in sorted(navs.items()):
        if [(t[0], t[1]) for t in tabs] != want:
            nav_problems.append(f'{name}: the header tabs differ from index.html\'s: {[(t[0], t[1]) for t in tabs]}')
        current = [t[0] for t in tabs if t[2]]
        if name == 'index.html':
            if current:
                nav_problems.append('index.html: the home page marks a tab aria-current="page"')
        elif len(current) > 1:
            nav_problems.append(f'{name}: {len(current)} tabs are aria-current="page", at most one may be')
        elif current and current[0] != name:
            nav_problems.append(f'{name}: aria-current="page" is on the tab for {current[0]}, not this page')

if nav_problems:
    failed = True
    print(f'site-links: {len(nav_problems)} header problem(s)')
    for p in nav_problems:
        print(f'    {p}')
else:
    print(f'site-links: the header is the same on all {len(navs)} page(s) that carry it.')

sys.exit(1 if failed else 0)
