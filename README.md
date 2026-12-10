# folder2website

Build a static site from a repo or markdown folder.

- Starts at `README.md`.
- Follows local markdown links recursively.
- Copies referenced assets.
- Writes HTML and markdown twins to `site/`.
- Optional YAML front matter (for review metadata and page overrides).

## Run

```sh
bunx github:spashii/folder2website#main owner/repo
bunx github:spashii/folder2website#main . --serve
bunx github:spashii/folder2website#main . --serve --port 4322
bunx github:spashii/folder2website#main . --base-url https://example.com
bunx github:spashii/folder2website#main . --manifest docs/site.webmanifest
bunx github:spashii/folder2website#main . --hide-generator-attribution
bunx github:spashii/folder2website#main . --hide-footer-actions
```

Private repo:

```sh
GITHUB_TOKEN=github_pat_... bunx github:spashii/folder2website#main owner/repo
```

## Options

- `--out <dir>`: output directory. Default: `site`.
- `--entry <file>`: seed page. Repeatable. Default: `README.md`.
- `--base-url <url>`: production URL for canonical tags, sitemap, robots and
  OG. Also makes the links in `llms.txt` absolute.
- `--manifest <path>`: manifest path. Relative paths resolve from the target
  repo. Default: `manifest.json`.
- `--clone-dir <dir>`: exact clone destination for a remote repo. Existing
  clones are reused as-is.
- `--hide-generator-attribution`: omit the folder2website attribution from
  page footers.
- `--hide-footer-actions`: omit the edit and copy actions from page footers.
- `--hide-commit-info`: omit the Created and Updated lines, which come from the
  git log of each page.
- `--hide-related-pages`: omit the generated related-page list. Markdown links
  still populate the knowledge graph.
- `--check`: check the folder instead of building it. Exits 1 on errors. See
  [Check](#check).
- `--json`: with `--check`, print the findings as JSON.
- `--lint-config <path>`: load extra content lint rules from a JSON file
  outside the repo. Repeatable; merged with `manifest.json` lint rules. See
  [`docs/manifest.md`](docs/manifest.md#lint).
- `--review`: show quiet review status lines and review markers. Off by default.
  See [Review](#review).
- `--review-status`: the reader view of review. Each page shows only its status
  line, such as `Automatically generated · Not reviewed by a human yet`, with no
  dots, awaiting list or diffs. Use it for the published site and `--review` for
  the staff copy.
- `--require-review`: with `--check`, fail (exit 1) when any page is unreviewed
  or changed since review.
- `--mark-reviewed <file.md>`: record that a person reviewed this page in its
  YAML front matter and `reviewed.json`, with or without `--review`. Repeatable.
  `all` marks every page.
- `--reviewer <name>`: the name stored with a mark. Default: `git config
  user.name`, then `$USER`.
- `--mark-translated <file.md>`: record in a translation's front matter
  (`source_hash`) the version of its source page it was made from, so it reads
  out of date once that page changes. Name a translation, or a source page for
  all its translations. Repeatable. `all` marks every translation. See
  [Translations](#translations).
- `--review-server`: serve a folder built by `review-build.ts` as a local
  preview of the serverless staff review. Configured by environment variables.
  See [Serverless staff review](#serverless-staff-review).
- `--serve`: live preview.
- `--port <n>`: live preview port. Default: `4321`.

## Output

- `README.md` becomes `index.html`.
- Linked local `.md` files become `.html` pages.
- Extensionless local text links like `LICENSE` become pages.
- A markdown twin is written next to every page, such as `index.md` or
  `guide.md`. It opens with a short quote pointing an agent at `llms.txt`, and
  the page's review status when review is on. Copy as Markdown leaves that
  quote out.
- Referenced assets are copied.
- `llms.txt` in the [llmstxt.org](https://llmstxt.org) format: site title,
  summary, then the markdown twins listed per top-level folder. Translations
  go under `Optional`. Links are relative unless `--base-url` is set.
- `llms-full.txt`: every default-locale page inline, each under its title
  with a `Source:` line.
- Every page links its twin with `<link rel="alternate" type="text/markdown">`.
- With `--base-url`, the output includes `sitemap.xml` and `robots.txt`, and
  every page carries schema.org JSON-LD (`WebSite` for the home page, `WebPage`
  otherwise).
- With `redirects` in `manifest.json`, static HTML redirect pages (with
  relative URLs safe under subfolders) and a root `_redirects` file are
  written. See [`docs/manifest.md`](docs/manifest.md#redirects).

## Check

Every build prints what it found in the source; `--check` does only that,
writes nothing, and exits 1 when there are errors. Links are judged from the
rendered pages, and each finding names the markdown file, line and column.

```sh
bunx github:spashii/folder2website#main . --check
bunx github:spashii/folder2website#main . --check --json
```

```text
README.md:6:10  error  f2w/broken-link
  "giude.md" does not exist
  fix: did you mean "guide.md"?
```

Errors: `broken-link`, `broken-anchor` (only H2 and H3 headings get anchors),
`missing-asset`, `plantuml-failed`, `sidebar-entry`, `redirect-target-missing`,
`redirect-shadows-page`, `reserved-path` (a page, asset, link or redirect under
the staff review path, `/_review/` by default; see
[Serverless staff review](#serverless-staff-review)), and for translations
`i18n-link` and `i18n-switch`. Warnings: `outside-folder`,
`unlinked-file` (a markdown file no page links to; folders starting with `_`
or `.` are skipped), `single-h1`, `heading-hierarchy`, `code-block-lang`, and
(when review tracking is active) `unreviewed` and `changed-since-review`
(promoted to errors with `--require-review`). Custom content lint rules
(`lint/<id>`, `lint/forbidden`, `lint/required`) can be configured in
`manifest.json` or via `--lint-config <path>`; see
[`docs/manifest.md`](docs/manifest.md#lint). Translation warnings
(`i18n-missing`, `i18n-stale`, `i18n-structure`, `i18n-untranslated`) are
described under [Translations](#translations).

The JSON is `{ version, summary, diagnostics }`, plus `review` with
`--review`, so an agent can fix the findings and run it again.

## Review

For drafts an agent writes and a person reads. Off by default; `--review` turns
it on. Pages may carry optional YAML front matter between `---` lines:

```yaml
---
generated_by: docs generator
reviewed_by: Alex Doe
reviewed_at: 2026-12-10
review_hash: sha256:...
---
```

Front matter is always stripped from HTML, markdown twins, search, and
`llms-full.txt`, even when `--review` is off. A page is `reviewed` only when
`review_hash` matches its current body (excluding front matter and whitespace).
`reviewed.json` beside the home page continues to work for existing sites and
stores body snapshots for word/line diffs; front matter takes precedence when
`reviewed_by` or `review_hash` is set.

With `--review-status`, readers see only the status line under each title.
When `--review` is on, staff see each page with:

- a quiet status line under its title. A page with `generated_by` reads
  `Automatically generated · Not reviewed by a human yet`, then
  `Automatically generated · Reviewed by Alex Doe on 10 Dec 2026`, or
  `Automatically generated · Changed since Alex Doe's review on 10 Dec 2026`.
  The value of `generated_by` is kept as a record and not shown. Pages without
  it read `Not reviewed yet` or `Reviewed by ...`. Changed pages also show
  word-level diffs;
- a dot beside unreviewed or changed pages in the sidebar;
- a list of every page awaiting review on the home page;
- the same status line in its markdown twin and in `llms.txt`, so agents know.

Whitespace changes do not count. Nothing depends on git, so a plain folder works.
`--mark-reviewed` writes `reviewed_by`, `reviewed_at`, and `review_hash` into
each marked file's front matter (preserving existing keys like `generated_by`)
and updates `reviewed.json`.

```sh
bunx github:spashii/folder2website#main . --review
bunx github:spashii/folder2website#main . --review --mark-reviewed access.md
bunx github:spashii/folder2website#main . --mark-reviewed all --reviewer "Alex Doe"
bunx github:spashii/folder2website#main . --check --require-review
```

### Translations

A translation (`page.nl-NL.md` beside `page.md`, see
[`docs/manifest.md`](docs/manifest.md#i18n-translations)) is reviewed on its
own, by someone who reads that language. Its front matter carries the usual
`reviewed_by`, `reviewed_at` and `review_hash`, plus `source_hash`: the
fingerprint of the source page it was translated from. `--mark-translated`
writes `source_hash` when a translation is made or updated; `--mark-reviewed`
on a translation writes it too, because reviewing vouches for the translation
against the source page as it is now.

A translation is not reviewed, reviewed, or changed since review, like any
page, and is **out of date** when its source page changed after `source_hash`
was recorded. Readers of an out-of-date page see
`Automatically generated · The English page has changed since this
translation`, in the page's language when the manifest has strings for it
(English and Dutch are built in; see
[`docs/manifest.md`](docs/manifest.md#i18n-translations)). Staff see progress
per language on the home page (`Dutch: 3 of 19 reviewed, 2 out of date · 78
pages not translated`) and, for each out-of-date page, what changed in the
source since. In the serverless staff review, Mark reviewed works on
translations too and records the source page's fingerprint; it refuses the mark
if the source changed since the page was opened.

`--check` compares each translation with its source page:

- `i18n-missing` (warning): pages with no translation, one line per language;
  `--json` lists them in the finding's `items`.
- `i18n-stale` (warning): the source page changed since `source_hash`.
- `i18n-structure` (warning): a different number of H2 or H3 headings, images,
  tables, code blocks or links than the source page.
- `i18n-link` (error): a link to a source-language page that has a translation
  in this language, or to a page that does not exist.
- `i18n-untranslated` (warning): most of the prose is still in the source
  language. It counts common function words (the, and, of; de, het, een)
  outside code, link targets and HTML, and warns when at least 20 are found and
  the source language's are as many as the translation's. English and Dutch
  are judged; other languages are skipped.
- `i18n-switch` (error): a language switcher option that lands on no page in
  its language, such as a locale with no home page, or a default locale missing
  from `i18n.locales`.

```sh
bunx github:spashii/folder2website#main . --mark-translated guide.nl-NL.md
bunx github:spashii/folder2website#main . --mark-reviewed guide.nl-NL.md --reviewer "Robin Vos"
```

## Serverless staff review

Readers get the published site with the quiet status line. Staff get a
signed-in copy of the `--review` view where every new or changed page has a
**Mark reviewed** button. Both run on one Cloudflare Worker with no server to
keep up:

- `/` is the reader site (`--review-status`), open to anyone.
- `/_review/` is the staff site (`--review`). Every request needs a GitHub
  sign-in, and only people with write access to the docs repo (and, when
  `F2W_REVIEW_ORG` is set, members of that org) get in. Access is checked again
  every ten minutes and before each mark.
- A tap sends the page and the fingerprint of the text the reviewer saw. The
  Worker merges the base branch into `docs-review/marks`, reads the page there
  from GitHub, and refuses the mark if the text changed. Otherwise it writes
  `reviewed_by` (GitHub display name, or login), `reviewed_at` and
  `review_hash` into the page's front matter, keeping its other keys, commits
  that to `docs-review/marks` with the reviewer's own token, and opens the pull
  request `docs: review marks` into the base branch, or adds a line to the open
  one. Nothing is committed to the base branch.
- The page updates in place to "Reviewed by ...". The push to
  `docs-review/marks` starts the workflow, which rebuilds both sites, so the
  next load after it finishes (a minute or two) shows the mark. A second tap
  before then commits nothing.
- A changed page shows what changed since its review, using the reviewed text
  from the file's history.

The staff path is `review.mount` in the docs' `manifest.json` (`/_review` by
default). Folders starting with `_` are never part of the site, so no ordinary
page can take it; `--check` reports `reserved-path` if a page, asset, link or
redirect falls under it, or if the mount is set to a path pages already use.
The reader site never links to it. `review-build.ts` reads the setting and
passes it to the Worker as `F2W_REVIEW_MOUNT`; `--mount` overrides it. Set it
to `/` to run review on a hostname of its own, with no reader site.

### Setup

For docs in `acme/handbook` under `docs/`, served at `https://docs.example.com`.

1. **GitHub OAuth app.** In the org: Settings → Developer settings → OAuth
   Apps → New OAuth App.
   - Homepage URL: `https://docs.example.com`
   - Authorization callback URL:
     `https://docs.example.com/_review/auth/callback`
     (with `review.mount` set to `/`, `https://<host>/auth/callback`)
   - Keep the Client ID. Generate a client secret and keep it for step 5.
2. **Cloudflare API token.** My Profile → API Tokens → Create Token → Create
   Custom Token.
   - Permissions: Account · Workers Scripts · Edit. Nothing else.
   - Account resources: the account that holds the domain.
   - Also copy the Account ID (Workers & Pages, right-hand column).
3. **Repo secrets.** In the docs repo: Settings → Secrets and variables →
   Actions → New repository secret: `CLOUDFLARE_API_TOKEN` and
   `CLOUDFLARE_ACCOUNT_ID`.
4. **Workflow.** Copy
   [`templates/docs-review-site.yml`](templates/docs-review-site.yml) to
   `.github/workflows/docs-review-site.yml` in the docs repo. Fill in its `env`
   block (Worker name, client ID, docs folder, org, URL, a pinned
   folder2website commit) and push. The first run creates the Worker.
5. **Worker secrets**, once. Cloudflare → Workers & Pages → the Worker →
   Settings → Variables and Secrets → Add, type Secret. Or from a terminal with
   the token and account ID in the environment:

   ```sh
   npx wrangler secret put GITHUB_CLIENT_SECRET --name acme-docs
   npx wrangler secret put SESSION_SECRET --name acme-docs
   ```

   `GITHUB_CLIENT_SECRET` is the OAuth app's secret. `SESSION_SECRET` is 32 or
   more random characters (`openssl rand -hex 32`); it seals the session
   cookie. Until both are set, `/_review/` says review is not set up and the
   reader site works as usual.
6. **Domain.** The Worker → Settings → Domains & Routes → Add → Custom
   domain → `docs.example.com`. Cloudflare makes the DNS record and
   certificate. Deploys leave it in place, which is why the token needs no
   zone permissions. The Worker has no `workers.dev` address.

Settings, in the workflow's `env` block (they become the Worker's variables):

| Variable | |
| --- | --- |
| `GITHUB_CLIENT_ID` | the OAuth app's client ID |
| `F2W_REVIEW_REPO` | `owner/name` of the docs repo |
| `F2W_REVIEW_BASE` | base branch. Default `main` |
| `F2W_REVIEW_PATH` | folder of the docs in the repo, such as `docs`. Default: the repo root |
| `F2W_REVIEW_ORG` | optional: only members of this org may review |
| `F2W_REVIEW_URL` | the address people open, so the sign-in callback matches the OAuth app |
| `F2W_REVIEW_PRIVATE` | `1` for a private docs repo (see below) |

The app asks for the `public_repo` scope (plus `read:org` when
`F2W_REVIEW_ORG` is set), because marks are commits and a pull request made as
the reviewer. That scope cannot reach the reviewer's private repos. For docs in
a private repo, set `F2W_REVIEW_PRIVATE=1` to ask for the full `repo` scope.
Sessions last eight hours and hold the token sealed (AES-GCM) in an
`HttpOnly`, `Secure`, `SameSite=Lax` cookie scoped to `/_review`; nothing is
stored on Cloudflare.

### Local preview

`review-build.ts` builds what the Worker serves; `--review-server` serves it
with the same handler in Bun, configured by the same variables (set
`F2W_REVIEW_MOUNT` when the manifest moves the mount):

```sh
bun review-build.ts --reader docs --staff docs --out /tmp/docs-site --worker acme-docs
GITHUB_CLIENT_ID=... GITHUB_CLIENT_SECRET=... SESSION_SECRET=... F2W_REVIEW_REPO=acme/handbook \
  F2W_REVIEW_PATH=docs folder2website /tmp/docs-site --review-server --port 8080
```

Or run the real Worker on workerd with
`npx wrangler dev --local --config /tmp/docs-site.wrangler.json`, with the two
secrets in a `.dev.vars` file beside it. A separate OAuth app whose callback is
`http://localhost:8080/_review/auth/callback` keeps local sign-ins apart from the
live one. PlantUML diagrams show their source in the staff view unless the
build has a renderer (see Rendering).

## Rendering

- Shiki syntax highlighting.
- Mermaid diagrams. Mermaid fences render in the browser in the site's own
  colours and font, follow light and dark, spill past the reading column like
  tables, and open full size on click. A fence that fails to parse shows its
  source and the error. The library ships only when a page uses one.
- GitHub alerts.
- PlantUML activity (including swimlanes) and state diagrams in fenced
  `plantuml` blocks. SVGs render locally at build time in light and dark site
  colours, share Mermaid's click-to-expand viewer, and scroll horizontally
  when wide. Renderer order: `FOLDER2WEBSITE_PLANTUML` (a shell command taking
  PlantUML on stdin and emitting SVG on stdout), `plantuml -tsvg -pipe` on
  PATH, then `docker run --rm -i plantuml/plantuml -tsvg -pipe`. No remote
  rendering service is used. Successful SVGs are cached by content hash in
  the system temp directory; renderer calls run one at a time. Failures show
  the source with an error note and print a warning without stopping the build.
- Footnotes.
- Heading anchors.
- Table of contents.
- Standalone text links rendered as action buttons. Links inside sentences
  stay inline.
- Tables spill past the reading column, centred, up to 1040px, and scroll
  only when wider than the viewport.
- Copy-code buttons.
- Image lightbox.
- Hover previews for internal pages.
- Git footer with an edit link, Markdown copy action, authors, and generator
  link.
- Manifest-based title, description, icon, colors, and optional extra CSS.
  `@import` rules in the extra CSS (web fonts) are hoisted to the top of the
  stylesheet so they take effect.

## Navigate & explore

- Breadcrumbs from the link graph, collapsing the middle when deep.
- Right-side "On this page" navigation on wide screens for pages with two or
  more H2/H3 headings, with scroll-spy highlighting of the active section. It
  shows only where wide tables, galleries and diagrams still get their full
  width beside it (1296px wide, 1568px with the sidebar open); narrower, the
  inline contents box at the top of the page takes its place.
- Light/dark theme that follows the OS, with an alternate dark logo
  (`readme_site.logo_dark`).
- Site search from a top-right icon, built on
  [MiniSearch](https://github.com/lucaong/minisearch). Results support keyboard
  navigation and links to matching sections. The output includes a pre-built
  index as `search-index.json` for instant loading.
- Knowledge graph from a top-right icon, built on
  [d3-force](https://github.com/d3/d3-force). Pages keep one stable layout.
  Selecting a page highlights its links without rearranging the graph. The
  detail rail lists links and backlinks. Backlink emphasis is off by default.
  Graph colors and type use roles from the manifest theme.
- A grouped "Related pages" list on each page. It can open the graph focused
  on the current page. Use `--hide-related-pages` when the source already has
  its own related-links section.
- Optional keyboard-accessible language switcher dropdown in the top bar when
  multiple locales are configured. See [`docs/manifest.md`](docs/manifest.md).
- Optional giscus comments. See [`docs/manifest.md`](docs/manifest.md).

d3-force and MiniSearch are vendored under `vendor/` (see `vendor/README.md`) and
copied into the output, so a built site needs no third-party scripts at runtime.

## Deploy

GitHub Pages recipe:
[`docs/deploy-with-github-pages.md`](docs/deploy-with-github-pages.md).

Manifest mapping:
[`docs/manifest.md`](docs/manifest.md).
