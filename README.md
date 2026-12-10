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
- `--review-server`: run the logged-in staff review site instead of building.
  Configured by environment variables. See
  [Staff review server](#staff-review-server).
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
`redirect-shadows-page`. Warnings: `outside-folder`,
`unlinked-file` (a markdown file no page links to; folders starting with `_`
or `.` are skipped), `single-h1`, `heading-hierarchy`, `code-block-lang`, and
(when review tracking is active) `unreviewed` and `changed-since-review`
(promoted to errors with `--require-review`). Custom content lint rules
(`lint/<id>`, `lint/forbidden`, `lint/required`) can be configured in
`manifest.json` or via `--lint-config <path>`; see
[`docs/manifest.md`](docs/manifest.md#lint).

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

## Staff review server

The published site shows readers only the status line (`--review-status`).
Staff review in a separate, signed-in copy of the `--review` view, where every
new or changed page has a **Mark reviewed** button under its status line.

```sh
folder2website /srv/f2w-review --review-server --port 8080
```

The folder is the server's working copy; it is created if missing. Generator
options such as `--manifest`, `--entry`, `--lint-config` and the `--hide-*`
flags pass through to each build.

What happens:

- Every request needs a GitHub sign-in. Only people with write access to the
  repo (and, when `F2W_REVIEW_ORG` is set, members of that org) get in; anyone
  else sees a short refusal page. Access is checked again every ten minutes and
  before each mark.
- The site shows the docs on the branch `docs-review/marks`, created from the
  base branch if missing. The base branch is merged into it at most once a
  minute while people read, and again before each mark, so reviewers read what
  is on the base branch.
- Tapping **Mark reviewed** sends the page and the fingerprint of the text the
  reviewer saw. If the page has changed since, the mark is refused and the
  reviewer reloads. Otherwise the server writes `reviewed_by` (the reviewer's
  GitHub display name, or login), `reviewed_at` and `review_hash` into the
  page's front matter, commits it to `docs-review/marks` with the reviewer's own
  token, and opens the pull request `docs: review marks` into the base branch
  (or adds a line to the open one). Nothing is committed to the base branch;
  marks are published when someone merges that pull request.
- A changed page shows what changed since its review, using the reviewed text
  from the file's history.
- With JavaScript the page updates in place; without it the form posts and the
  page reloads as reviewed.

Setup:

1. Create a GitHub OAuth app (GitHub → Settings → Developer settings → OAuth
   Apps, or the org's settings for an org-owned app). Homepage URL: where the
   server will run, such as `https://docs-review.example.com`. Authorization
   callback URL: that address plus `/auth/callback`. Generate a client secret.
2. Set the environment:

   | Variable | |
   | --- | --- |
   | `GITHUB_CLIENT_ID` | the OAuth app's client ID |
   | `GITHUB_CLIENT_SECRET` | its client secret |
   | `SESSION_SECRET` | 32 or more random characters (`openssl rand -hex 32`); seals the session cookie |
   | `F2W_REVIEW_REPO` | `owner/name` of the docs repo |
   | `F2W_REVIEW_BASE` | base branch. Default `main` |
   | `F2W_REVIEW_PATH` | folder of the docs in the repo, such as `docs`. Default: the repo root |
   | `F2W_REVIEW_ORG` | optional: only members of this org may review |
   | `F2W_REVIEW_URL` | the public address, such as `https://docs-review.example.com`. Needed behind an HTTPS proxy, so the sign-in callback and the cross-site check use the address people see. Default: the request's own origin |

3. Serve it over HTTPS. The session cookie is `HttpOnly`, `Secure` and
   `SameSite=Lax`, so browsers only send it over HTTPS (or to `localhost`).

The app asks for the `public_repo` scope (plus `read:org` when
`F2W_REVIEW_ORG` is set), because marks are commits and a pull request made as
the reviewer. That scope cannot reach the reviewer's private repos. For docs in
a private repo, set `F2W_REVIEW_PRIVATE=1` to ask for the full `repo` scope.
Sessions last eight hours and hold the token sealed in the cookie, never on
disk; restarting the server keeps people signed in.

### As a container

The repo's `Dockerfile` runs the review server on port 8080 with its working
copy in `/data`:

```sh
docker build -t folder2website-review .
docker run -d --name docs-review -p 8080:8080 \
  -e GITHUB_CLIENT_ID=... -e GITHUB_CLIENT_SECRET=... -e SESSION_SECRET=... \
  -e F2W_REVIEW_REPO=acme/handbook -e F2W_REVIEW_PATH=docs \
  -e F2W_REVIEW_URL=https://docs-review.example.com \
  -v docs-review:/data folder2website-review
```

Put it behind the HTTPS proxy you already run. PlantUML diagrams show their
source in the staff view unless you add a renderer (see Rendering).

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
