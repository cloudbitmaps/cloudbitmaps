# `site/` — the project site

Plain HTML, one stylesheet and a little JavaScript, served as-is: there is no build step and no framework. It is
published at **https://cloudbitmaps.pages.dev**.

**Deployment is not in this repository.** Cloudflare Pages is connected to it and publishes `site/` from `main`,
and builds a preview for every pull request — the `Cloudflare Pages` check on a PR links to it. There is no deploy
workflow to find, because the connection is configured in Cloudflare. Everything in `site/` is published, this
README included: it is reachable on the site, though nothing links to it.

## Contents

- [The pages](#the-pages)
- [Everything else](#everything-else)
- [What is generated, and must not be edited by hand](#what-is-generated-and-must-not-be-edited-by-hand)
- [How it stays true](#how-it-stays-true)
- [Changing it](#changing-it)

## The pages

| page | what it is |
|---|---|
| `index.html` | The front door: what the library is, what it costs against an always-on Redis cluster, and where that comparison stops favouring it. |
| `demo.html` | A step-through replay of a **measured** intersection of two 2,000,000-id segments — every measured number on it comes from a recorded benchmark run, and the rest is arithmetic on that run, not code running in your browser. |
| `demo.js` | The replay's stepper. The only substantial script on the site. |
| `flavors.html` | The hub for codec **flavors**: what a flavor is, and how to choose one. |
| `flavors/roaring.html` | The roaring flavor, including what carries over from Redis bitmaps and what does not. |
| `architecture.html` | How it works: generations, the pointer, the cache, chunk-skipping, and what the design deliberately does not do. |
| `usage.html` | Installing, wiring a storage backend, and the calls. |
| `benchmarks.html` | The measured costs, the crossover past which a flat node is cheaper, the memory bounds, and what is still owed. |

## Everything else

| file | what it is |
|---|---|
| `cloudbitmaps.css` | The one stylesheet, for every page. |
| `theme.js` | The light / dark toggle — the only client-side state on the site. The theme itself is applied by an inline script in each page's `<head>`, before first paint, so a page never flashes the wrong theme; this file syncs the control, remembers a choice, and follows the system theme for as long as no choice is stored. |
| `assets/` | Favicons, `logo-light.png` (the logo), and the link-preview banner: `og-banner.svg` is its source and `og-banner-1200x630.png` (every page's `og:image` and `twitter:image`) and `og-banner-1280x640.png` (GitHub's social preview) are rendered from it; [regenerate them](#the-link-preview-banner). |
| `llms.txt` | A plain-text account of the library, written to be read and quoted by an AI assistant. Its version, its presence, its dollar amounts and its count of storage drivers are gated, the last two by `scripts/site-figures.cjs`, which reads a count of "backends" as well as of "drivers". |
| `robots.txt`, `sitemap.xml` | Crawler directives, and the list of every page. |
| `_redirects` | Cloudflare Pages redirects: keeps an old address, `/flavors-roaring`, working. |

## What is generated, and must not be edited by hand

Hand edits here are overwritten by the next run. How much of a stale copy CI catches differs, so each says:

- **The crossover chart** on `benchmarks.html`, between the `BENCH:CHART` markers — written by `bench/run.cjs`
  (`pnpm bench`). `pnpm bench:check` fails in CI unless this copy is, byte for byte, what the shipped estimator
  draws now, so regenerate it with `pnpm bench` rather than editing it.
- **The at-scale table** on `benchmarks.html`, between the `BENCH:SCALE` markers — written by `bench/scale.cjs`.
  `pnpm bench:scale:check` fails in CI if this copy, or the one in `docs/benchmarks.md`, is not what
  `bench/scale-results.json` renders, so regenerate both with `pnpm bench:scale:render` rather than editing either.

## How it stays true

These run in CI on every pull request. Between them they check the site's money figures and measured values
against the files that produced them, and the pages against each other — with the gaps named above:

| gate | checks |
|---|---|
| `scripts/site-figures.cjs` | Checks the site's money figures and its crossover rate against `bench/results.json`, `docs/benchmarks.md`, the latest calibration run's evidence in `bench/calibration/` and the pricing profile: every one must appear on `benchmarks.html`, which owns them, and a dollar amount that none of them accounts for fails on any of six site pages, `llms.txt`, the root and npm READMEs, the roadmap or `docs/benchmarks.md` — so no price can drift or improve without a run behind it. A run's figures pass at any honest precision, through the matcher its report is checked with, bindings included: wherever a paragraph, list item or table row states one of the run's figures or a request shape, every figure in it must also stand beside the words for the claim it makes. Inside `benchmarks.html`'s panel on the latest run, every unit and every count is checked, and each row against the run's derivation. The rate is required on `benchmarks.html` and its chart, and is checked wherever it stands in a block that quotes the run; stated anywhere else, it is not checked. Also: the measured values two pages quote — the RSS ceiling and soak figures on `benchmarks.html`, the encoding sizes on `flavors/roaring.html` — and any count of storage drivers on the pages or in `llms.txt`, against the drivers that ship, whether it says "drivers" or "backends". |
| `scripts/site-links.py` | Links resolve; the crawler files exist; every page declares a canonical URL, and the sitemap and those URLs agree in both directions; external links open in a new tab, with `rel="noopener"` and an `aria-label`; a link to `page.html#id` names an id that page has; every page carries one each of the `og:image`, `og:image:width`, `og:image:height`, `og:image:alt`, `twitter:card`, `twitter:image` and `twitter:image:alt` tags, with the two images equal, on the page's own origin (from its `og:url`, else its canonical) and a whole PNG under `site/` whose real size is the declared one, and `twitter:card` equal to `summary_large_image`; and nothing a page loads — a script, a stylesheet, an image, a font, a preconnect, a `<base>`, a `url()` in any CSS — comes from another origin, and no script, the pages' inline ones included, holds an absolute URL. |
| `scripts/site-classes.py` | Every class in a page's markup, nested pages included, and every class a script applies, in a `.js` file or a page's inline script, is defined in the stylesheet. |
| `scripts/site-replay.cjs --check` | `demo.html`'s figures still match the benchmark it replays, and every figure it writes with thousands separators is one the benchmark accounts for. |
| `pnpm bench:check` | The crossover chart here, `bench/crossover.svg`, `bench/results.json` and the BENCH regions of `docs/benchmarks.md` are what the shipped estimator renders now. |
| `pnpm bench:scale:check` | The at-scale table here and in `docs/benchmarks.md` is what `bench/scale-results.json` renders. |
| `tests/docs/version-claims.test.ts` | The version the site states is the version that ships. |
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
  on one can be unreadable on the other. `pnpm site:screenshots` captures every page in both.
- **Load nothing from another origin.** No CDN, no web fonts, no third-party scripts — the pages are
  self-contained, and `site-links.py` fails on anything a page would fetch from elsewhere. Copy an asset into
  `site/` and reference it relatively.
- **Respect reduced motion.** Anything that moves must reach a readable resting state under
  `prefers-reduced-motion`.
- **Gate any new figure.** A number added to a page needs a source, and a check in `scripts/site-figures.cjs`
  against it — otherwise nothing stops it drifting from the run that produced it.
- **Preview locally** with any static server, for example `python3 -m http.server -d site 8080`. Pages link to each
  other by `.html` file, so they work locally; the extensionless addresses in the sitemap are served by Pages.
- **List a new page here.** `tests/docs/directory-readmes.test.ts` fails if a page or top-level file in this
  directory has no row in a table here, or if a row names one that does not exist.
