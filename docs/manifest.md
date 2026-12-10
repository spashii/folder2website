# theming from manifest.json

Your `manifest.json` stays a normal web app manifest; folder2website reads a few
standard keys for theming and an optional `readme_site` key for the rest. No
manifest, no problem — sensible defaults apply.

Drop a `manifest.json` at the repo root, or pass `--manifest <path>`. Relative
paths resolve from the target repo. The selected file is parsed once at build
time, copied into the output as `manifest.json`, and linked from every page via
`<link rel="manifest">`. If it's missing or invalid JSON, it's ignored and the
built-in theme is used.

## standard keys

These are ordinary [web app manifest](https://developer.mozilla.org/docs/Web/Manifest)
keys, also understood by browsers and PWAs.

| key | what it controls |
| --- | --- |
| `name` (falls back to `short_name`) | site title / `<title>` |
| `description` | hero tagline on the index page, plus `<meta name="description">` and `<meta property="og:description">` |
| `icons[]` | the logo (and favicon). Prefers an entry whose `type` is `image/svg+xml` or whose `src` ends in `.svg`; otherwise the largest by `sizes` (leading integer wins) |
| `background_color` | CSS `--bg` (light), the OG image background, and `<meta name="theme-color">` (light) |
| `theme_color` | CSS `--accent` (light) and the OG image accent color |
| `display`, `start_url`, ... | copied through into the emitted `manifest.json` (installable), not used for theming |

## readme_site keys

`readme_site` is a folder2website-specific extension object. Browsers and PWAs
ignore it.

| key | what it controls |
| --- | --- |
| `fg` | `--fg` (light body text); also the OG image text color |
| `muted` | `--muted` (light secondary text) |
| `line` | `--line` (light borders / rules) |
| `font` | `--font` (font-family; auto-wrapped in quotes if the value has a space and isn't already quoted) |
| `width` | `--width` (content max-width) |
| `baseUrl` | fallback for the `--base-url` CLI flag when it's omitted (the flag wins if both are set) |
| `css` | path (relative to repo root) to an extra CSS file appended verbatim after the generated vars |
| `dark` | `{ bg, fg, muted, line, accent }`, emitted inside `@media (prefers-color-scheme: dark)`; `dark.bg` also drives the dark `<meta name="theme-color">` |
| `logo_dark` | alternate logo shown in dark mode (the `icons[]` logo is used in light mode); both assets are copied to the output and switched via `prefers-color-scheme: dark` |
| `i18n` | translations: `{ defaultLocale, locales: [{ code, label }], strings }`. See [i18n](#i18n-translations) |
| `review` | staff review: `{ mount }`, the path the staff site lives under (also accepted as top-level `review`). See [review](#review) |
| `comments` | giscus comments per page (opt-in). See [comments](#comments-giscus) |
| `redirects` | old-path to target-page redirect map (also accepted as top-level `redirects`). See [redirects](#redirects) |
| `lint` | custom content lint rules (`forbidden`, `required`) checked during builds and `--check`. See [lint](#lint) |

Only `background_color` and `theme_color` are read from the standard keys for
color; every other palette color (`fg`, `muted`, `line`, and the whole `dark`
block) lives under `readme_site`.

## i18n (translations)

`page.md` is the default locale; `page.<code>.md` next to it is a translation
(e.g. `guide.md` and `guide.nl-NL.md`). folder2website pairs them automatically,
renders a keyboard-accessible language switcher dropdown in the top-right
whenever more than one locale is configured, and emits `<link rel="alternate"
hreflang>` between the twins.

```json
"i18n": {
  "defaultLocale": "en-UK",
  "locales": [
    { "code": "en-UK", "label": "English" },
    { "code": "nl-NL", "label": "Nederlands" }
  ]
}
```

`code` is used for the file suffix and `hreflang`; `label` is displayed in the
dropdown trigger and menu. Every configured locale is listed in the dropdown,
with the current language marked (`aria-current="true"`). Each option links to
the page's translation twin when one exists, or falls back to that locale's home
page using subfolder-safe relative URLs. The dropdown supports Enter/Space and
ArrowDown/ArrowUp navigation, Escape, and click-outside to close.

Translations are reviewed on their own and checked against their source page
by `--check` (missing, out of date, differently structured, still in the source
language, or linking to source-language pages); see "Translations" in the
README.

`strings` sets the review status line per locale. English and Dutch are built
in; a locale with none falls back to English. Keys: `generated`, `notReviewed`,
`notReviewedByHuman`, `changed`, `changedOn`, `reviewed`, `reviewedOn`,
`aPerson`, `sourceChanged` (filled in: `{by}`, `{date}`, `{source}`, the source
language's name), and `months` (twelve short month names).

```json
"strings": {
  "nl-NL": { "generated": "Machinaal vertaald" },
  "de-DE": { "notReviewed": "Noch nicht geprüft", "sourceChanged": "Die Originalseite wurde seit dieser Übersetzung geändert" }
}
```

## review

```json
"review": { "mount": "/_review" }
```

`mount` is where the serverless staff review lives on the docs host
(`/_review` by default; `/` gives review a hostname of its own). The build of
the staff site, its Worker and the deploy workflow all read it from here.
`--check` reports `f2w/reserved-path` when a page, asset, link or redirect
source or target falls under it, or when it is set to a path pages already use.

## comments (giscus)

Opt in to [giscus](https://giscus.app) comments at the foot of every page. A
brand-matched giscus theme (light + dark) is generated from your manifest
colours and written to `giscus-theme.css`.

```json
"comments": {
  "repo": "owner/repo",
  "repoId": "R_...",
  "category": "General",
  "categoryId": "DIC_...",
  "mapping": "pathname",
  "reactions": true,
  "inputPosition": "top",
  "lang": "en"
}
```

Get `repoId` / `categoryId` from the [giscus setup page](https://giscus.app).

When comments are enabled and the manifest carries theme colours, folder2website
writes a `giscus-theme.css` that `@import`s a shared base theme - structural
overrides like the left-aligned reactions, kept in the folder2website repo and
served over raw.githubusercontent - and layers your brand colours on top, so the
structural fixes are maintained in one place for every site. Overrides:

- `themeUrl` - absolute URL that replaces the generated theme entirely.
- `themeBaseUrl` - absolute URL of the base theme to `@import` (defaults to the
  one in the folder2website repo).

Note: giscus fetches the theme CSS cross-origin, so the host must send
`Access-Control-Allow-Origin` (the built-in `--serve` does). A secure giscus
iframe also cannot read a theme from `http://localhost` (browser local-network
policy) - the theme applies once the site is served over HTTPS.

## redirects

Keep old links working after renaming or moving pages. Add a `redirects` map
under `readme_site` (or at the top level of `manifest.json` as a fallback):

```json
"redirects": {
  "old/guide": "guides/getting-started.html",
  "/legacy/intro.html": "guides/intro.md",
  "home-old": "/"
}
```

- Source paths have leading slashes stripped. Extensionless sources (like
  `old/guide`) emit both `old/guide/index.html` and `old/guide.html` (unless a
  real page exists there) so both clean URLs and `.html` URLs work on static
  hosts. Sources ending in `.html` emit that file only.
- Target paths accept `.md`, `.html`, extensionless paths, or `/` (`index.html`),
  and resolve against the built `.html` pages.
- Each redirect page includes `<meta http-equiv="refresh">`,
  `<link rel="canonical">` (absolute when `baseUrl` is set, otherwise relative),
  `location.replace(...)`, and a visible fallback link. Redirect URLs are
  computed relative to each redirect file's depth, so they work at domain root
  and under subfolders.
- A root `_redirects` file (`/old/path /new/page.html 301`) is also written for
  hosts such as Cloudflare Pages and Netlify.
- `--check` reports `f2w/redirect-target-missing` if a target does not exist
  among the built pages, and `f2w/redirect-shadows-page` if a source collides
  with a real built page.

## lint

Custom content lint rules run against every page's markdown content during
`--check` (and print alongside other diagnostics during normal builds). Leading
YAML front matter is skipped while preserving 1-based line numbers from the top
of the file. Configure rules under `readme_site.lint` (top-level `lint` is also
accepted as a fallback):

```json
"lint": {
  "forbidden": [
    {
      "id": "no-internal-codename",
      "pattern": "\\bProject\\s+Zephyr\\b",
      "flags": "gi",
      "message": "Use the public product name instead of the internal codename.",
      "severity": "error",
      "allow": ["docs/security.md", "developers/*"]
    }
  ],
  "required": [
    {
      "id": "has-overview",
      "pattern": "^## Overview\\b",
      "flags": "m",
      "message": "Guide pages should include an Overview section.",
      "severity": "warn",
      "files": ["guides/*"]
    }
  ]
}
```

- `forbidden[]`: reports every regex match with its exact `file:line:column`.
  - `id` (optional): diagnostic code becomes `f2w/lint/<id>` (defaults to `f2w/lint/forbidden`).
  - `pattern`: regular expression string.
  - `flags` (optional): regex flags; defaults to `"gi"`, and global matching (`g`) is always preserved.
  - `message`: diagnostic message.
  - `severity` (optional): `"error"` (default) or `"warn"`. Error findings cause `--check` to exit 1.
  - `allow` (optional): relative file paths, directory prefixes, or glob patterns (e.g. `"docs/security.md"`, `"developers/*"`) exempt from this rule.
- `required[]`: checks that every matching page matches `pattern` at least once; reports at line 1, column 1 when missing.
  - `id` (optional): diagnostic code becomes `f2w/lint/<id>` (defaults to `f2w/lint/required`).
  - `pattern`: regular expression string.
  - `flags` (optional): regex flags; defaults to `"i"`.
  - `message`: diagnostic message.
  - `severity` (optional): `"warn"` (default) or `"error"`.
  - `files` (optional): relative file paths, directory prefixes, or glob patterns restricting which pages the rule applies to (all pages when omitted).

To keep private rule lists (such as customer names or internal identifiers) out
of the repository, pass `--lint-config <path>` (repeatable). Each JSON file may
contain `{ "forbidden": [...], "required": [...] }` or `{ "lint": { ... } }` and
is merged with any rules from `manifest.json`.

## example

```json
{
  "name": "Quiet Reader",
  "short_name": "Reader",
  "description": "A calm, distraction-free place to read long things.",
  "display": "standalone",
  "start_url": "/",
  "background_color": "#faf7f0",
  "theme_color": "#b5613a",
  "icons": [
    { "src": "logo.svg", "type": "image/svg+xml" },
    { "src": "icon-512.png", "sizes": "512x512", "type": "image/png" }
  ],
  "readme_site": {
    "fg": "#2b2622",
    "muted": "#7a7066",
    "line": "#e7dfd2",
    "font": "Iowan Old Style",
    "width": "44rem",
    "baseUrl": "https://reader.example.com",
    "css": "docs/extra.css",
    "dark": {
      "bg": "#1c1916",
      "fg": "#ece5da",
      "muted": "#9a9085",
      "line": "#332e28",
      "accent": "#e08a5c"
    }
  }
}
```

Here `name` titles the site, `description` becomes the hero tagline, `logo.svg`
is picked as the logo (svg wins over the larger PNG), `background_color` /
`theme_color` set the light `--bg` / `--accent`, and `readme_site` fills in the
rest of the light palette plus a full dark scheme.
