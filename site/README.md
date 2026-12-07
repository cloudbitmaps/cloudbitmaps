# `site/` — the project site

Plain HTML, one stylesheet and two small scripts, served as-is: there is no build step and no framework. It is
published at **https://cloudbitmaps.pages.dev**. Every page opens from disk as well as from a server, because every
link and asset path is relative.

**Deployment is not in this repository.** Cloudflare Pages is connected to it and publishes `site/` from `main`,
and builds a preview for every pull request — the `Cloudflare Pages` check on a PR links to it. There is no deploy
workflow to find, because the connection is configured in Cloudflare. Everything in `site/` is published, this
README included: it is reachable on the site, though nothing links to it.

## Contents

- [The pages](#the-pages)
- [The stylesheet and the two scripts](#the-stylesheet-and-the-two-scripts)
- [The desktop scale](#the-desktop-scale)
- [The type and spacing scale](#the-type-and-spacing-scale)
- [Fonts](#fonts)
- [The header](#the-header)
- [The film](#the-film)
- [Redirects](#redirects)
- [Everything else](#everything-else)
- [Where the figures live](#where-the-figures-live)
- [How it stays true](#how-it-stays-true)
- [Changing it](#changing-it)

```
 header (logo · How it works · Docs · Benchmarks · Roaring · GitHub · theme button)
   |
   +-- index.html ............ what it is, the film, the cost against Redis
   +-- architecture.html ..... how it works: the film, the drawing, a real query step by step
   +-- usage.html ............ Docs: get started in three steps, guides, the API
   +-- benchmarks.html ....... the measured costs, what is not measured, what does not prove
   +-- flavors/roaring.html .. the Roaring flavor, Redis calls first
   +-- faq.html .............. short answers on scale, limits, cost and safety (no header tab)
   +-- demo.html, flavors.html  redirect stubs (see Redirects)       404.html
```

## The pages

| page | what it is |
|---|---|
| `index.html` | The front door: the one-line claim, the film, four ideas, three ways to keep a big set, the cost against an always-on Redis cluster and where that comparison stops favouring it, what teams keep in it, and the quickstart. |
| `architecture.html` | How it works, in plain words first and technical names second: the film with its controls and chapters, a drawing of the whole design (write path, the current note, one list's file, the read path, the overlap), and "A real query, request by request", a six-step walk through one intersection. This page took over the old Demo page. |
| `usage.html` | Docs: install and a first query in three steps (the first two need no cloud account), guides, the API with what each call costs in requests, and the storage drivers. |
| `benchmarks.html` | One question per section, losses included: what is measured, the crossover past which a flat cluster is cheaper, memory bounds, what is not measured yet, and what the run does not prove. |
| `flavors/roaring.html` | The Roaring flavor, opening with a map from Redis bitmap calls to CloudBitmaps calls, then how ids are cut into chunks and what each encoding costs. Other flavors are listed here. This page took over the old Flavors hub. |
| `faq.html` | Short answers to what people ask about scale, limits, cost and safety, in the same questions as `docs/guide/faq.md`, with what is derived and not measured said in each. It is not a header tab: Docs and Benchmarks link to it in one line each. Every answer ends in the page that holds it, and the page carries `FAQPage` structured data (a `application/ld+json` block in its `<head>`) whose questions and answers are the visible text; `tests/docs/faq-site.test.ts` compares the two, and holds every figure to the docs page. |
| `demo.html`, `flavors.html` | Redirect stubs for the two retired pages. They carry no content and no figures, repeat their target's canonical URL, and are marked `noindex`, so the sitemap and the canonical-count check read the six real pages. |
| `404.html` | The not-found page, inside the same page shell as every other page: the site header with its five tabs and the theme button (`theme.js`), a heading, links back to every page, and the site footer (so it carries the version line). The host serves it at any path depth, so its links and assets are root-absolute on purpose; `scripts/site-links.py` and `tests/docs/links.test.ts` resolve them against `site/` on this page only. It is marked `noindex` and declares no canonical URL. |

## The stylesheet and the two scripts

- `cloudbitmaps.css` is the one stylesheet. It defines every class any page uses and the colour tokens for both
  themes (dark is the default, and a visitor's stored choice wins). Wide things (tables, code, the big drawing) never scroll the page: a table turns into cards when it is narrow, code scrolls inside its frame, and the big drawing is swapped for a flowing one on a phone.
- `theme.js` is the light / dark toggle and the only client-side state on the site. The theme itself is applied by an
  inline script in each page's `<head>`, before first paint, so a page never flashes the wrong theme; this file syncs
  the control (`[data-theme-toggle]`), remembers a choice in `localStorage`, and keeps the button's label current.
- `site.js` adds the behaviours below, each found by a data attribute. Nothing needs it to read a page: without it
  every page shows its finished state (the stepper on its last step, the film on its poster, the install line for npm).

| hook | what it does |
|---|---|
| `[data-d1-root]`, `[data-d1]`, `[data-d1-go]` | The six-step stepper on `architecture.html`: chips, Play / Pause, Previous and Next. Its markup is a template in the page (`#d1-template`) that the script expands again at each step. |
| `[data-autoplay]`, `[data-video-progress]` | The homepage film starts muted and loops, with a progress bar. It stays on its poster under *Reduce motion* and when the browser asks to save data. A film's keyboard focus ring is drawn inside the picture (the box around a film clips what is outside it); `tests/docs/site-film.test.ts` holds the rule. |
| `[data-sound-toggle]`, `[data-sound-path]`, `[data-film-caption]` | The Home film's Sound button and its caption, both `hidden` until the film is playing; its name stays "Sound" and `aria-pressed` follows the video's `muted` flag. |
| `[data-play-toggle]`, `[data-play-label]`, `[data-play-path]` | A Pause / Play button for a film: on Home while the loop plays, and on both pages for the animation that replaces a film. |
| `[data-announce]` | One polite status line on the usage and How it works pages: copy results, the package manager and each stepper step a reader chooses. |
| `[data-pm]`, `[data-pm-cmd]` | The npm / pnpm / yarn tabs over an install command. |
| `[data-copy]` | The copy buttons on code blocks; the label reads "Copied" for a moment. |
| `[data-fit-width]` | Scales the desktop drawing on How it works to its frame, which is the page's text column (up to 1200 px), centred; the drawing's own box is 1312 px wide with no empty margin, so its left and right edges are the text column's. |

## The desktop scale

On a device with a mouse or trackpad (`@media (pointer: fine)`), at any window width, the whole site renders at
`--site-zoom` (0.75) of its CSS size, through one `html { zoom }` rule in `cloudbitmaps.css`. Narrowing a desktop window
never makes the type larger. Phones and tablets, touch screens in landscape included, stay at 100%, so touch targets
keep their size. `--zoom-applied` is the scale in effect: `--site-zoom` on desktop, 1 elsewhere. Change the one knob,
`--site-zoom`, to rescale the desktop site.

Sizes are not written per element: they are the tokens in the next section. A token that must hold its touch size on a
mouse divides by `--zoom-applied`, never by `--site-zoom`, which is 0.75 even on a phone: `--t-ui`, `--t-code` and
`--t-cap` are `max(<touch size>, <rendered floor> / var(--zoom-applied))`, so they stay 14, 14 and 13 px on a touch
screen and render 11.25, 11.25 and 11 px on a mouse, never smaller. Every length computed from the viewport (`vw`, a
`clamp()` using it) goes through `--vw`, one window `vw` whatever the zoom, so it follows the window rather than the
zoom. `tests/docs/site-zoom.test.ts` holds the pattern: exactly one `zoom:` declaration, inside the media block, and
`--site-zoom` nowhere but its token and that rule.

## The type and spacing scale

The `:root` block of `cloudbitmaps.css` defines the scale, and a page uses a token by name
(`font-size: var(--t-card)`), never a literal size. Rendered sizes, measured in Chrome at the widths shown (touch is
page zoom 1, a mouse is 0.75; on a mouse the window width does not change the sizes, because every clamp reads the
layout width):

| token | role | touch 390 | touch 768 | touch 1366 | mouse, any width |
|---|---|---|---|---|---|
| `--t-display` | the home page's headline | 42 | 56 | 82 | 61.5 |
| `--t-h1` | every other page headline | 36.6 | 44.9 | 58.1 | 45 |
| `--t-h2` | section headings | 29.4 | 36.6 | 44 | 33 |
| `--t-h3` | sub-headings | 20 | 22.5 | 24 | 18 |
| `--t-stat` | figures set large | 26 | 29.2 | 34 | 25.5 |
| `--t-card` | card and step titles | 18 | 18 | 18 | 13.5 |
| `--t-lead` | the paragraph under a heading | 17.1 | 18.6 | 19 | 14.25 |
| `--t-tagline` | the home page's one-line promise under its headline | 20 | 20 | 28 | 21 |
| `--t-body` | running text | 17 | 17 | 17 | 12.75 |
| `--t-small` | card text, table cells, notes | 15 | 15 | 15 | 11.25 |
| `--t-ui` | navigation, buttons, chips, tabs | 14 | 14 | 14 | 11.25 |
| `--t-code` | code blocks and inline code | 14 | 14 | 14 | 11.25 |
| `--t-cap` | captions, table heads, labels, tags | 13 | 13 | 13 | 11 |

On a mouse no text outside a drawing renders under 11 px, and body text renders 12.75 px. Headings take their line
height from the stylesheet (`--lh-tight` for `h1` and `h2`, `--lh-head` for `h3` and `h4`), never from a page, and the
body sets the face, `--t-body` and `--lh-text`, so a page with no wrapper (the 404) still gets the site's type.

Space follows the same pattern. `--gutter` is the side padding of every section, the header and the footer: 20 px on a
phone, 28 px from a 1000 px window, and the frame of the How it works drawing follows it. `--sp-band`, `--sp-band-md`
and `--sp-band-sm` are the vertical bands of a section (up to 96, 72 and 56 px on a wide screen, down to 56, 48 and
40 px on a phone). Joins between a heading and its content (48 px and under) are written as literals.
`--measure` (32em) is the longest line of a running paragraph that sits in a text column, about 70 to 75 characters at any
text size; a lead or running paragraph in a section column that has no `max-width` of its own takes it.

A drawing whose boxes are placed by hand and whose type is relative to them is the one exception: its root carries
`data-drawing` (the desktop drawing on How it works) and its literal sizes stay. The phone drawing on the same page is flowing markup on the scale: bands that stack, cards that grow with their words and rows of cards that wrap. `tests/docs/site-type-scale.test.ts`
names the allowed roots and fails on a literal size, band or gutter anywhere else, on a stray `data-drawing`, and on a
token a page uses that the stylesheet does not define.

## Tables

All eleven tables (Home's comparison, Docs' five call tables and driver table, Benchmarks' cost and memory tables, Roaring's
Redis map and flavors) share one pattern in `cloudbitmaps.css`: a frame `div.tbl` (focusable, `role="region"`, labelled)
that is a container, holding the `table`. The frame keeps its columns from 760 px of its own width and scrolls sideways
down to the table's `--tbl-min`; below 760 px every row becomes a card.

```
 frame >= 760 px                         frame < 760 px
 +-----------+--------+-----------+      +----------------------------+
 | Question  | Redis  | CloudBit  |      | What you run               |   the row's heading first
 +-----------+--------+-----------+      |  Redis / ElastiCache HA    |   each cell under its column's name
 | What you  | ...    | Nothing.  |      |  A primary and two ...     |   (the cell's data-label)
 +-----------+--------+-----------+      |  [CloudBitmaps  Nothing.]  |   the tinted cell stays tinted
                                         +----------------------------+
```

Per table, inline custom properties hold what differs: `--tbl-min` (the width the columns need), `--tbl-pad` and
`--tbl-head-pad` (cell padding), and `--tbl-w` on a cell (its column's width). Cells carry classes for the rest:
`tbl-end` (right-aligned), `tbl-nw` (no wrap), `tbl-hi` (the tinted cell, padded as a block in card form), and a table
whose rows align to the top carries `tbl-top`. Colours, fonts and weights stay inline.

Rules for a new table:

- Give every cell an explicit role (`table`, `rowgroup`, `row`, `columnheader`, `rowheader` for `th scope="row"`,
  `cell`): a table whose `display` is block loses its table semantics in some engines.
- Give each `td` a `data-label` holding its column header's words exactly. It is drawn by the stylesheet as a label
  above the cell and is not page text (the label is declared as empty alternative text, so a screen reader reads the
  header once, from the roles).
- The header row is hidden in card form by shrinking each header cell to one clipped pixel, not by hiding the row, so
  assistive technology keeps the headers.

## Code blocks

A code sample is a `figure.code-card` (a caption bar with the file name, a short right-hand caption `span.code-cap` and
usually the Copy button, over a `pre`), or a `div.code-card` around a bare `pre` where there is no caption (Home's
replay block). The card is a container, and the `pre` scrolls sideways inside it with its last 20 px (its own right
padding) faded out through a mask, so a block that fits loses nothing and a block that scrolls shows that it has more.
Under 600 px of the card's width the right-hand caption takes a line of its own under the file name and the Copy button
stays at the right of the first line. Code stays at `--t-code`; a line that is too long scrolls, it is not shrunk.

Code is coloured by role, as in an editor, and the colours are written into the page, not drawn at load, so a page
reads the same without JavaScript. Mark a sample `data-code="js"` (also `ts`, `json`, `sh`) on its `pre` (or on a
standalone `code.code-line`), or `data-plain` on a `pre` of output that is not code, then run `pnpm site:code` and
`pnpm exec prettier --write site`. `scripts/site-code-colors.cjs` wraps each token with a role in `span.tok-kw`
(keyword; a shell flag), `tok-str`, `tok-num`, `tok-cls` (a PascalCase name or a built-in type), `tok-fn` (a name
before `(`; a shell command), `tok-comment` (grey, italic) or `tok-prompt` (the `$`); everything else keeps the frame's
light text. The stylesheet gives each role one `--code-*` token. A code frame is dark in both themes (`--code-bg`), so
one palette serves both, and every colour holds at least 4.5:1 on that frame (`tests/docs/site-code-colors.test.ts`
computes it; the layout check measures the rendered text as well). `code.code-line`, the one line of code on How it
works that sits outside a card, takes the same dark frame for the same reason. The spans add no text, so the Copy
button, which copies the block's text, still copies the plain code. The install command on the quickstart is swapped
by the package-manager tabs, so the script writes the coloured command for each manager after the block as a
`<template data-pm-tpl="npm">` (`pnpm`, `yarn`), and `site.js` copies the chosen one into the block. In a terminal
sample a flag is `tok-kw`, a quoted word or a URL `tok-str`, a number `tok-num` and a package name `tok-cls`.

## Fonts

Manrope (400, 500, 600, 700, 800) and Geist Mono (400, 500, 600), Latin subset, as eight WOFF2 files in
`assets/fonts/`, both under the SIL Open Font License 1.1 (`LICENSE-Manrope.txt`, `LICENSE-GeistMono.txt` sit beside
them). Nothing loads from another origin: no CDN, no web fonts, no analytics, no remote images.

## The header

One header, with the same five tabs in the same order on every page: How it works, Docs, Benchmarks, Roaring, GitHub
(the last opens in a new tab), then the theme button. The markup is `<nav class="site-nav">` holding `<a
class="nav-tab">` links, and the page you are on carries `aria-current="page"` (drawn as a 2 px accent underline).
`cloudbitmaps.css` defines `.site-nav` and `.nav-tab`; under 640 px the nav drops to its own row and spreads its tabs
across the width. Nav text is `--t-small` (`--t-ui` under 640 px), which renders 11.25 px on a mouse. On a phone or tablet (`pointer: coarse`) each tab is 44 px tall, and below 360 px the tabs' second row starts at the left instead of spreading across the width; on a mouse the header is unchanged. The footer's link columns (`.foot-col`) grow the same way, to about 44 px a link on touch. The 404 carries the same header, written with root-absolute links because the host serves that page at any depth; `scripts/site-links.py` holds its tabs to every other page's. A new page that is a tab adds it to all seven pages that carry the header (the 404 and the FAQ included) and marks its own as current; the FAQ carries the same five tabs and marks none, because it is reached from Docs and Benchmarks and is not a tab.

## The film

`assets/video/` holds the film's files:

| file | what it is |
|---|---|
| `assets/video/how-it-works.mp4` | The film: 1920 x 1080, 30 frames a second, H.264 (High) with `yuv420p` and AAC audio, 67 seconds, 6.2 MB, index (`moov`) before the data so playback starts at once. |
| `assets/video/how-it-works-poster.jpg` | A JPEG frame from the film, shown until the video plays, and always under *Reduce motion* or Save-Data. |
| `assets/video/how-it-works.chapters.vtt`, `assets/video/how-it-works.descriptions.vtt` | The two caption tracks: eight chapters, and a text description of each scene. |
| `assets/video/how-it-works.webp` | The fallback, first choice: the film without sound as an animated WebP, 960 x 540, 838 frames at 80 ms (12.5 frames a second), looping forever, 5,802,160 bytes (about 5.8 MB). |
| `assets/video/how-it-works.gif` | The fallback, behind the WebP: the same film without sound, 640 x 360, 12.5 frames a second, 67 seconds, 3.4 MB, a GIF made from the film. It is requested only when the film cannot play (see below). |

Two `<video>` elements play it, each with a `<source src="assets/video/how-it-works.mp4" type="video/mp4">`: `#home-video`
in `index.html` (muted, looping, started by `site.js` only without *Reduce motion* or Save-Data, with a Sound button
that sets `aria-pressed`, and `aria-hidden` because the link around it names it) and the one in `architecture.html`
(controls, an `aria-label`, and both tracks). Each page reads without the video.

If the film cannot play, the GIF takes its place. Cloudflare Pages answers an HTTP range request with a 200 and the
whole file, never a 206 (its documentation says "Pages returns 200 responses for HTTP range requests"; a probe of the
site's own host got 200, no `Accept-Ranges`, for `Range: bytes=0-99`), and Apple's guidance is that iOS needs byte-range
support to play media, so an iPhone or iPad may refuse the film. `site.js` therefore watches each `<video>`: on an
`error` event (on the video or its `<source>`, not on a caption `<track>`), on a rejected `play()` that says the source
cannot play, or when a film started by script has not reported `playing` after six seconds of the page being shown;
never after the browser declines autoplay, which keeps the poster, and never once the film has played. It inserts a `<picture>` (a `<source type="image/webp">` for `assets/video/how-it-works.webp`, then an `<img>` for
`assets/video/how-it-works.gif`), keeps the poster showing until the image has loaded, then swaps it in, in the same
box with the same inline style. A browser that can show WebP fetches only the WebP; one that cannot fetches only the GIF. The Home image has `alt=""` like the
video it replaces (`aria-hidden`); on How it works its `alt` says it is the film without sound, and the chapters stay
in the page. An image still loading when the film starts is dropped. The Sound button and its caption are hidden, and the
progress bar runs on its own 67-second animation. A Pause / Play button then appears on both pages: Pause swaps the
animation for the poster as a still, because script cannot pause an animated image, and Play puts it back. A reader who
prefers reduced motion, or has Save-Data on, keeps the poster and never causes the GIF to be requested, and a browser
that plays the film never downloads it. Without the script the page is unchanged.

For the next export of the film, two picture-only corrections are due (the caption tracks need no change):

1. Chapter 1, the laptop's code: `intersect(a, b)` becomes `a.intersect([b])`.
2. Optional, chapter 4's caption: "So only those chunks are downloaded: 100 of 2,000." becomes "So only those chunks are
   downloaded here: 100 of 2,000.", to match the description track, whose fourth cue already says "here".

The WebP was made from the film in two steps, frames at 12.5 a second scaled to 960 pixels wide with the Lanczos
filter, then assembled looping forever with mixed lossless and lossy frames:

```
ffmpeg -i how-it-works.mp4 -vf "fps=12.5,scale=960:-1:flags=lanczos" frames/f%04d.png
img2webp -loop 0 -mixed -q 60 -m 4 -d 80 frames/f*.png -o how-it-works.webp
```

On which browsers show WebP, the MDN guide to image types says: "WebP now has broad support in the latest versions of
major web browsers, although it does not have deep historical support. Provide a fallback in either JPEG or PNG
format, such as with the `<picture>` element." It makes no separate statement about animated WebP. The GIF behind the
WebP is that fallback. See <https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Formats/Image_types>. A
`<picture>` chooses a source by its declared type, not by whether the file then loads, so a WebP that fails to
download does not fall through to the GIF.

How it was made: the 43 MB export at 60 frames a second was re-encoded once with

```
ffmpeg -i export.mp4 -vf "fps=30" -c:v libx264 -preset slow -crf 23 -pix_fmt yuv420p -movflags +faststart -c:a aac -b:a 128k how-it-works.mp4
```

The rule a replacement must meet: one MP4 on the site's own origin; H.264, `yuv420p`, at most 1920 x 1080 and 30
frames a second; AAC audio or none; at most 12 MB (raise CRF by 2, up to 28, before lowering the size); index before
data; a JPEG poster taken from the film; encode once from the best export, and use a file that already meets the rule
as it is. Check it with:

```
ffprobe -v error -show_entries format=duration,size:stream=codec_name,profile,level,width,height,avg_frame_rate,pix_fmt,bit_rate -of compact assets/video/how-it-works.mp4
ffprobe -v trace assets/video/how-it-works.mp4 2>&1 | grep -m1 -o "type:'\(moov\|mdat\)'"
```

The second must print `moov`. The host must answer HTTP range requests (Cloudflare Pages does; Safari will not play a
video without them). Python's `http.server` does not, so test the film locally with a server that does.
`python3 scripts/site-links.py` checks that the files exist.

## Redirects

`_redirects` is Cloudflare Pages syntax, served from the root of `site/`:

- `/flavors-roaring` goes to `/flavors/roaring` (301).
- `/demo` and `/demo.html` go to `/architecture#hw-example` (301).
- `/flavors` and `/flavors.html` go to `/flavors/roaring` (301).

Without a rule an old address would fall through to the home page, a soft 404. The two stub pages repeat the
demo and flavors redirects as a meta refresh, so they also work from disk and on any other host.

## Everything else

| file | what it is |
|---|---|
| `cloudbitmaps.css` | The one stylesheet; see [the stylesheet and the two scripts](#the-stylesheet-and-the-two-scripts). |
| `theme.js` | The light / dark toggle. |
| `site.js` | The page behaviours found by data attribute: the stepper, the film, package-manager tabs, copy buttons, the drawing's fit-to-width. |
| `_redirects` | Cloudflare Pages redirect rules for the old addresses; see [Redirects](#redirects). |
| `assets/` | Favicons, `apple-touch-icon.png`, `mark.svg`, `logo-light.png` (the logo, used by the banner's source), and the link-preview banner: `og-banner.svg` is its source and `og-banner-1200x630.png` (every page's `og:image` and `twitter:image`) and `og-banner-1280x640.png` (GitHub's social preview) are rendered from it; [regenerate them](#the-link-preview-banner). |
| `llms.txt` | A plain-text account of the library, written to be read and quoted by an AI assistant. Its version, its presence, its dollar amounts and its count of storage drivers are gated, the last two by `scripts/site-figures.cjs`, which reads a count of "backends" as well as of "drivers". |
| `robots.txt`, `sitemap.xml` | Crawler directives, and the list of every page that has its own address. |

## Where the figures live

The pages carry no collapsed "full record": it was removed on the maintainer's decision, and the repository's docs
hold every figure it listed. The designed part of a page states what it needs in plain words; the exact figures, how
each was measured and its source are in the repository's [benchmarks doc](../docs/benchmarks.md) (the cost
derivation and list prices, the single-bucket run, the at-scale table, the soak, the encoded sizes), with the
format, sizing and cost guides beside it. `benchmarks.html` points to that doc in one line near its top.

## How it stays true

These run in CI on every pull request. Between them they check the site's money figures and measured values
against the files that produced them, and the pages against each other — with the gaps named above:

| gate | checks |
|---|---|
| `scripts/site-figures.cjs` | Checks the site's money figures and its crossover rate against `bench/results.json`, `docs/benchmarks.md`, the latest calibration run's evidence in `bench/calibration/` and the pricing profile: every one the designed page owns must appear on `benchmarks.html`, and the ones only the removed record stated are held on `docs/benchmarks.md`, and a dollar amount that none of them accounts for fails on any of six site pages, `llms.txt`, the root and npm READMEs, the roadmap or `docs/benchmarks.md` — so no price can drift or improve without a run behind it. A run's figures pass at any honest precision, through the matcher its report is checked with, bindings included: wherever a paragraph, list item or table row states one of the run's figures or a request shape, every figure in it must also stand beside the words for the claim it makes. Inside `benchmarks.html`'s panel on the latest run, every unit and every count is checked, and each row against the run's derivation. The rate is required on `benchmarks.html` and its chart, and is checked wherever it stands in a block that quotes the run; stated anywhere else, it is not checked. Also: the measured values two pages quote — the RSS ceiling and soak figures on `benchmarks.html`, the encoding sizes on `flavors/roaring.html` — and any count of storage drivers on the pages or in `llms.txt`, against the drivers that ship, whether it says "drivers" or "backends". |
| `scripts/site-links.py` | Links resolve; the crawler files exist; every page declares a canonical URL, and the sitemap and those URLs agree in both directions; external links open in a new tab, with `rel="noopener"` and an `aria-label`; a link to `page.html#id` names an id that page has; every page carries one each of the `og:image`, `og:image:width`, `og:image:height`, `og:image:alt`, `twitter:card`, `twitter:image` and `twitter:image:alt` tags, with the two images equal, on the page's own origin (from its `og:url`, else its canonical) and a whole PNG under `site/` whose real size is the declared one, and `twitter:card` equal to `summary_large_image`; and nothing a page loads — a script, a stylesheet, an image, a font, a preconnect, a `<base>`, a `url()` in any CSS — comes from another origin, and no script, the pages' inline ones included, holds an absolute URL. Also that the main navigation is the same on every page that carries it: the same tabs in the same order, each resolving to the same place from any depth, `aria-current="page"` on this page's own tab at most once and never on the home page. |
| `scripts/site-classes.py` | Every class in a page's markup, nested pages included, and every class a script applies, in a `.js` file or a page's inline script, is defined in the stylesheet. |
| `scripts/site-layout.mjs` | Every page, in a real Chrome at 14 touch widths and 6 mouse windows, in both themes: no box outside the box that draws it, no cut-off or sub-9.5 px text, no table or strip that scrolls sideways with nothing to say so, no touch target under 24 px. Any finding fails the run; there is no list of known findings. Detail: [`scripts/README.md`](../scripts/README.md#the-layout-check). |
| `scripts/site-code-colors.cjs --check` | Every code sample (`pre` or `code` with `data-code`) is coloured exactly as the script would colour it, the coloured install command for each package manager is in the page, and no `pre` says neither `data-code` nor `data-plain`. |
| `scripts/site-replay.cjs --check` | The worked example on `architecture.html` (the stepper) still matches the benchmark it replays: the stepper's figures, data attributes and drawing, and every figure it writes with thousands separators is one the benchmark accounts for. |
| `pnpm bench:check` | The crossover chart on `benchmarks.html` (between its BENCH markers), `bench/crossover.svg`, `bench/results.json` and the BENCH regions of `docs/benchmarks.md` are what the shipped estimator renders now. |
| `pnpm bench:scale:check` | The at-scale table in `docs/benchmarks.md` is what `bench/scale-results.json` renders, and the memory table and heap band of `benchmarks.html` (`#b-memory`) state its figures. |
| `tests/docs/site-type-scale.test.ts` | Every size on a page is a token from the stylesheet's scale, and every band and gutter is a spacing token, outside the one named drawing; a literal, a stray `data-drawing` or an undefined token fails. |
| `tests/docs/version-claims.test.ts` | The version the site states is the version that ships. |
| `tests/docs/faq-site.test.ts` | The FAQ page's questions and answers are those of `docs/guide/faq.md`, every figure in them is the docs page's, and its `FAQPage` structured data (questions and answer text) equals the visible text. |
| `tests/docs/links.test.ts` | Relative links across the site and the docs resolve — and a link into a markdown file, its heading anchor too. |

## The link-preview banner

`assets/og-banner.svg` is the source: the logo beside the name, the site's one-line claim, a line of facts and the
address, in the light theme's colours and type, all inside a centred safe area. Every page's `og:image` and
`twitter:image` is the 1200x630 render; the 1280x640 render is for the repository's social preview. When the claim or
the facts change, edit the SVG and render both again from the repository root with headless Chrome, which the
screenshot script already needs (on macOS; elsewhere use the browser's own path):

```sh
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
"$CHROME" --headless --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --window-size=1200,630 --screenshot="$PWD/site/assets/og-banner-1200x630.png" "file://$PWD/site/assets/og-banner.svg"
"$CHROME" --headless --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --window-size=1280,640 --screenshot="$PWD/site/assets/og-banner-1280x640.png" "file://$PWD/site/assets/og-banner.svg"
```

Then check the result: `sips -g pixelWidth -g pixelHeight -g hasAlpha` on each file must read 1200x630 and
1280x640 with no alpha, and `stat -f %z` must stay under 5 MB (LinkedIn) and 1 MB (GitHub). The text uses the
site's system font stack, so a machine without Helvetica Neue draws a different face: render on a Mac.

`scripts/site-links.py` holds the tags (each exactly once on every page, `twitter:image` equal to `og:image`, on the page's own
origin) and the image: the file must exist under `site/` and be a PNG whose own size matches `og:image:width` and
`og:image:height`.

GitHub offers no API for the social preview: after the banner deploys, upload the 1280x640 file under the
repository's Settings > General > Social preview.

## Changing it

- **Check both themes.** Dark is the default; light is designed rather than derived, so a change that looks right
  on one can be unreadable on the other. `pnpm site:screenshots` captures every page in both, at a mouse 1440 and a touch 390.
  The light theme is built for reading: heavy ink, a body weight of 500, and edges and rules dark enough to see (3:1
  or more against what they border). `pnpm site:layout` measures every text run's contrast in both themes, so a colour
  or an opacity that drops text under 4.5:1 (3:1 for large text) fails the run; dim text with a colour from the
  tokens, not with `opacity`.
- **One closing card.** The card above the footer is the same on every page: a `.next` section holding a `.next-card`
  with its `.next-text` (heading, one paragraph, one or two `.btn-primary` / `.btn-secondary` links in `.next-actions`)
  and, when there is one, a code figure in `.next-code`. Change the class, not a page. The code column is as wide as
  the longest line of the three figures (72 characters of the code size), so the text column gives way to it, and
  under the text where both cannot fit; a longer line needs a wider `flex-basis` there.
- **Load nothing from another origin.** No CDN, no web fonts, no third-party scripts — the pages are
  self-contained, and `site-links.py` fails on anything a page would fetch from elsewhere. Copy an asset into
  `site/` and reference it relatively.
- **Respect reduced motion.** Anything that moves must reach a readable resting state under
  `prefers-reduced-motion`.
- **Gate any new figure.** A number added to a page needs a source, and a check in `scripts/site-figures.cjs`
  against it — otherwise nothing stops it drifting from the run that produced it.
- **Edit the HTML and CSS directly.** There is no generator behind these files; what is in `site/` is the source. Keep the data-attribute hooks above, and run the checks below after a change.
- **Run the checks** from the repository root: `python3 scripts/site-classes.py`, `python3 scripts/site-links.py`, `node scripts/site-figures.cjs`, `node scripts/site-replay.cjs --check`, then `pnpm bench:check` and `pnpm bench:scale:check`.
- **Preview locally** with any static server, for example `python3 -m http.server -d site 8080`. Pages link to each
  other by `.html` file, so they work locally; the extensionless addresses in the sitemap are served by Pages.
- **List a new page here.** `tests/docs/directory-readmes.test.ts` fails if a page or top-level file in this
  directory has no row in a table here, or if a row names one that does not exist.
