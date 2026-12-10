#!/usr/bin/env bun
// folder2website - render a repo's README (and every .md it links to), or any
// folder of markdown (a Notion/Obsidian export, a skills dir), as a clean,
// self-contained static site. Bun-native. No config, optional front matter.
//
//   folder2website <path-or-repo> [--out <dir>] [--token <T>] [--entry f.md ...]
//                                 [--base-url https://...] [--manifest <path>] [--lint-config <path> ...] [--clone-dir <dir>]
//                                 [--hide-generator-attribution] [--hide-footer-actions] [--hide-related-pages]
//                                 [--check [--json]] [--review | --review-status] [--require-review] [--mark-reviewed <f.md|all> ...] [--reviewer <name>]
//                                 [--mark-translated <f.md|all> ...] [--port 4321] [--serve]
//   folder2website <built-dir> --review-server [--port 4321]  (local preview of serverless staff review; see README)
//
// ponytail: a small script, not a framework. Want search/sidebar/versioning?
// reach for VitePress instead of growing this.
import { $ } from "bun";
import { marked } from "marked";
import markedShiki from "marked-shiki";
import markedAlert from "marked-alert";
import markedFootnote from "marked-footnote";
import { markedSmartypants } from "marked-smartypants";
import { codeToHtml } from "shiki";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve, relative, posix, extname } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { makeOgPng } from "./og.ts";
import { checkLinks, checkReservedPath, checkReviews, createDiagnostics, formatJson, formatPretty, lintMarkdown, locate, markdownFiles, summarize, unlinkedFiles } from "./check.ts";
import { hasReviewFrontMatter, parseFrontMatter, updateFrontMatter } from "./frontmatter.ts";
import { loadLintRules, resolveLintConfigPath, runLintRules } from "./lint.ts";
import { REVIEW_FILE, fingerprint, formatReviewDate, loadReviews, mark, needsReview, rememberSource, reviewNote, reviewState, saveReviews, translationState } from "./review.ts";
import { languageName, manifestMount, reviewStrings } from "./review-core.ts";
import { checkSwitcher, checkTranslations, twinPath } from "./i18n.ts";
import { emitRedirects, normalizeSource, normalizeTarget, readRedirectMap, resolveRedirects } from "./redirects.ts";

const argv = process.argv.slice(2);
const usage = "usage: folder2website <path-or-repo> [--out <dir>] [--token <T>] [--entry f.md ...] [--base-url <url>] [--manifest <path>] [--lint-config <path> ...] [--clone-dir <dir>] [--hide-generator-attribution] [--hide-footer-actions] [--hide-related-pages] [--hide-commit-info] [--hide-sidebar] [--check [--json]] [--review | --review-status] [--require-review] [--mark-reviewed <f.md|all> ...] [--reviewer <name>] [--mark-translated <f.md|all> ...] [--port <n>] [--serve] [--review-server]";
if (argv.includes("-h") || argv.includes("--help")) {
  console.log(usage);
  process.exit(0);
}
const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const flags = new Set(["--out", "--token", "--entry", "--base-url", "--manifest", "--lint-config", "--clone-dir", "--port", "--mark-reviewed", "--reviewer", "--mark-translated"]);
const target = argv.filter((a, i) => !a.startsWith("-") && !flags.has(argv[i - 1]))[0];
if (!target) {
  console.error(usage);
  process.exit(1);
}
const token = flag("--token") ?? process.env.GITHUB_TOKEN;
// --check builds into a scratch folder and reports; it never touches the real output.
const checkOnly = argv.includes("--check");
const checkJson = checkOnly && argv.includes("--json");
const outDir = checkOnly ? mkdtempSync(join(tmpdir(), "folder2website-check-")) : resolve(flag("--out") ?? "site");
const baseUrl = flag("--base-url")?.replace(/\/$/, "");
const manifestArg = flag("--manifest");
const clonePath = flag("--clone-dir") ? resolve(flag("--clone-dir")) : null;
const showGeneratorAttribution = !argv.includes("--hide-generator-attribution");
const showFooterActions = !argv.includes("--hide-footer-actions");
const showRelatedPages = !argv.includes("--hide-related-pages");
const showCommitInfo = !argv.includes("--hide-commit-info");
const showSidebar = !argv.includes("--hide-sidebar");
const port = Number(flag("--port") ?? 4321);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("--port must be an integer from 1 to 65535");
  process.exit(1);
}
const seeds = argv.reduce((a, x, i) => (x === "--entry" && argv[i + 1] ? [...a, argv[i + 1]] : a), []);
const lintConfigPaths = argv.reduce((a, x, i) => (x === "--lint-config" && argv[i + 1] ? [...a, argv[i + 1]] : a), []);
const toMark = argv.reduce((a, x, i) => (x === "--mark-reviewed" && argv[i + 1] ? [...a, argv[i + 1]] : a), []);
// --mark-translated records which version of the source page a translation was made from, so the
// translation reads "out of date" once that page changes.
const toTranslate = argv.reduce((a, x, i) => (x === "--mark-translated" && argv[i + 1] ? [...a, argv[i + 1]] : a), []);
// --review is the staff view: dots, the awaiting list and what changed. --review-status is the
// reader view: only the quiet status line, so a fresh site where every page is unreviewed does
// not read as one long to-do list.
const reviewFlag = argv.includes("--review");
const statusFlag = !reviewFlag && argv.includes("--review-status");
// Sidebar dots in the staff view: a page that changed since its review always gets one; a page never
// reviewed gets one only once most pages are reviewed, so a fresh site is not a column of dots.
let quietNew = false;
const flagged = (r) => reviewFlag && needsReview(r) && !(quietNew && r?.state === "new");
const requireReview = argv.includes("--require-review");

const here = import.meta.dir;
const themePath = join(here, "theme.css");
const font = (f) => join(here, "fonts", f);

const readText = (p) => Bun.file(p).text();
const write = (p, data) => Bun.write(p, data); // Bun.write creates parent dirs
const copy = (src, dest) => Bun.write(dest, Bun.file(src));
const gitOut = async (args) => { try { return (await $`git ${args}`.nothrow().quiet().text()).trim(); } catch { return ""; } };

const esc = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const ogTagline = (s) => { const f = s.split(/(?<=[.!?])\s/)[0]; return f.length <= 140 ? f : f.slice(0, 137).replace(/\s+\S*$/, "") + "…"; };
// the page's first real paragraph, markdown stripped - a fuller description for the graph panel
const firstPara = (src) => {
  const b = (src || "").split(/\n\s*\n/).map((x) => x.trim()).find((x) => x && !/^[#>|]/.test(x) && !x.startsWith("![") && !x.startsWith("```") && !x.startsWith("- ") && !x.startsWith("* ") && !standaloneMarkdownHref(x));
  if (!b) return "";
  const t = b.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
  return t.length > 260 ? t.slice(0, 257).replace(/\s+\S*$/, "") + "…" : t;
};
// --- search index helpers ---
function docSection(id) {
  if (id === "index.html" || id === "map.html") return "Home";
  const parts = id.split("/").slice(0, -1);
  if (!parts.length) return "";
  return parts[parts.length - 1]
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .replace(/\b(And|Or|Of|The)\b/g, (word) => word.toLowerCase())
    .replace(/\bSaas\b/g, "SaaS")
    .replace(/\bApi\b/g, "API")
    .replace(/\bAi\b/g, "AI")
    .replace(/\bIt\b/g, "IT")
    .replace(/\bSso\b/g, "SSO");
}
function topLevelSection(id) {
  if (id === "index.html" || id === "map.html") return "Home";
  const parts = id.split("/");
  if (parts.length < 2) return "More guides";
  return parts[0]
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .replace(/\b(And|Or|Of|The)\b/g, (word) => word.toLowerCase())
    .replace(/\bSaas\b/g, "SaaS")
    .replace(/\bApi\b/g, "API")
    .replace(/\bAi\b/g, "AI")
    .replace(/\bIt\b/g, "IT")
    .replace(/\bSso\b/g, "SSO");
}
function docHeadings(src) {
  const hs = [];
  (src || "").split(/\r?\n/).forEach((ln) => { const m = ln.match(/^#{2,4}\s+(.+)/); if (m) hs.push(m[1].replace(/[*_`]/g, "").trim()); });
  return hs.join(" · ");
}
function docText(src, n) {
  const t = (src || "").replace(/```[\s\S]*?```/g, " ").replace(/^#{1,6}\s+/gm, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[>*_`|]/g, " ").replace(/\s+/g, " ").trim();
  return n && t.length > n ? t.slice(0, n) : t;
}
// h2/h3 headings with the same anchor slug enrichHeadings() assigns, so search can deep-link
// straight to the matching section. Mirrors that slug + de-duplication exactly.
function docHeadingsAnchored(src) {
  const used = new Set(), out = [];
  (src || "").replace(/```[\s\S]*?```/g, "").split(/\r?\n/).forEach((ln) => {
    const m = ln.match(/^(#{2,3})\s+(.+)/); if (!m) return;
    const text = m[2].replace(/\s*#+\s*$/, "").replace(/[*_`]/g, "").trim();
    let id = text.toLowerCase().replace(/[^\w]+/g, "-").replace(/^-+|-+$/g, "") || "section";
    const base = id; let n = 1; while (used.has(id)) id = base + "-" + (++n); used.add(id);
    out.push({ t: text, a: id });
  });
  return out;
}
// Shared MiniSearch options used both at build time (pre-indexing) and in the browser (loadJSON).
const SEARCH_OPTS = {
  fields: ["t", "k", "x"],
  storeFields: ["t", "d", "s", "id", "h", "x"],
  searchOptions: { boost: { t: 5, k: 3, x: 1 }, prefix: true, fuzzy: 0.2, combineWith: "AND" },
};
let cachedMiniSearch = null;
async function loadMiniSearch() {
  if (cachedMiniSearch) return cachedMiniSearch;
  const code = await readText(join(here, "vendor", "minisearch.min.js"));
  const mod = { exports: {} };
  new Function("module", "exports", code)(mod, mod.exports);
  return cachedMiniSearch = mod.exports.default || mod.exports;
}
// --- llms.txt (llmstxt.org): H1, blockquote summary, then H2 file lists of `- [name](url): notes`.
// Links point at the markdown twins. Without a base URL they stay relative to the site root, so
// the files are still written for sites served from a subpath or straight from disk.
const llmsUrl = (base, rel) => (base ? `${base}/` : "") + rel;
function llmsTxt(pages, { siteTitle, base, defaultLocale }) {
  const idx = pages.find((p) => p.isIndex) ?? pages[0];
  const summary = (idx.tagline || "").replace(/\s+/g, " ").trim();
  // A page that opens on a table or a list has no sentence to offer: try its first real paragraph, else leave the note off.
  const plain = (s) => (s || "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[*`]/g, "").replace(/\s+/g, " ").trim();
  const prose = (s) => (/^(\||>|[-*+] |\d+[.)] )/.test(s) ? "" : s);
  const entry = (p) => { const note = [p.review ? `${reviewNote(p.review)}.` : "", ogTagline(prose(plain(p.tagline)) || prose(firstPara(p.src)))].filter(Boolean).join(" "); return `- [${p.title}](${llmsUrl(base, p.twinRel)})${note ? `: ${note}` : ""}`; };
  const groups = new Map();
  for (const p of pages) {
    // "Optional" is the spec's name for links an agent may skip: a translation repeats a page it already has.
    const label = p.locale !== defaultLocale ? "Optional" : p.outRel.includes("/") ? topLevelSection(p.outRel) : "Docs";
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(entry(p));
  }
  const optional = groups.get("Optional"); groups.delete("Optional");
  if (optional) groups.set("Optional", optional); // the spec reads it last
  const sections = [...groups].map(([label, items]) => `## ${label}\n\n${items.join("\n")}`);
  const reviewed = pages.some((p) => p.review) && 'Pages carry their review status ("Not reviewed yet", "Changed since ...", or "Reviewed by ...").';
  return [`# ${siteTitle}`, summary && `> ${summary}`, reviewed, ...sections].filter(Boolean).join("\n\n") + "\n";
}
// llms-full.txt is a convention, not part of the spec: every page inline, each under its own H1
// with a Source line, so an agent can cite the page a passage came from.
function llmsFullTxt(pages, { base, defaultLocale }) {
  return pages.filter((p) => p.locale === defaultLocale).map((p) => {
    const h1 = p.src.match(/^#\s+.+(?:\r?\n|$)/);
    const body = (h1 ? p.src.slice(h1[0].length) : p.src).trim();
    return `# ${p.title}\nSource: ${llmsUrl(base, p.isIndex && base ? "" : p.outRel)}\n\n${body}`;
  }).join("\n\n") + "\n";
}
// a giscus theme CSS auto-derived from the manifest's brand colours (light + dark via color-mix)
function giscusTheme(manifest) {
  const ext = manifest.readme_site || {}, d = ext.dark || {};
  const comments = ext.comments || {};
  // structural overrides (left-aligned reactions, borders, …) live in one shared base file
  // in the folder2website repo, fetched over raw.githubusercontent (HTTPS + CORS). This
  // generated sheet only @imports it and layers the brand colours on top.
  const baseUrl = comments.themeBaseUrl || "https://raw.githubusercontent.com/spashii/folder2website/main/giscus-base.css";
  const font = ext.font ? '"' + String(ext.font).replace(/"/g, "") + '",' : "";
  const L = { bg: manifest.background_color || "#ffffff", fg: ext.fg || "#1f2328", acc: manifest.theme_color || "#0969da" };
  const D = { bg: d.bg || "#0d1117", fg: d.fg || "#e6edf3", acc: d.accent || L.acc };
  const mix = (a, p, b) => `color-mix(in srgb, ${a} ${p}%, ${b})`;
  const block = (c, primHover) => `
  --color-canvas-default:${c.bg};--color-canvas-overlay:${c.bg};
  --color-canvas-inset:${mix(c.bg, 94, c.fg)};--color-canvas-subtle:${mix(c.bg, 96, c.fg)};
  --color-fg-default:${c.fg};--color-fg-muted:${mix(c.fg, 64, c.bg)};--color-fg-subtle:${mix(c.fg, 45, c.bg)};
  --color-border-default:${mix(c.fg, 20, "transparent")};--color-border-muted:${mix(c.fg, 12, "transparent")};--color-neutral-muted:${mix(c.fg, 12, "transparent")};
  --color-accent-fg:${c.acc};--color-accent-emphasis:${c.acc};--color-accent-muted:${mix(c.acc, 40, "transparent")};--color-accent-subtle:${mix(c.acc, 12, "transparent")};
  --color-btn-text:${c.fg};--color-btn-bg:${c.bg};--color-btn-border:${mix(c.fg, 20, "transparent")};--color-btn-hover-bg:${mix(c.bg, 92, c.fg)};--color-btn-hover-border:${mix(c.fg, 30, "transparent")};--color-btn-active-bg:${mix(c.bg, 88, c.fg)};
  --color-btn-primary-text:#fff;--color-btn-primary-bg:${c.acc};--color-btn-primary-border:${mix(c.fg, 12, "transparent")};--color-btn-primary-hover-bg:${primHover};--color-btn-primary-hover-border:transparent;--color-btn-primary-selected-bg:${c.acc};
  --color-social-reaction-bg-hover:${mix(c.acc, 14, "transparent")};--color-social-reaction-bg-reacted-hover:${mix(c.acc, 22, "transparent")};`;
  return `@import url("${baseUrl}");
/*! giscus theme - colours auto-derived from manifest.json; structure from the folder2website base */
main{${block(L, L.fg)}
  font-family:${font}-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;}
@media (prefers-color-scheme: dark){main{${block(D, D.acc)}}}`;
}
const isLocal = (h) => h && !/^[a-z][a-z0-9+.-]*:/i.test(h) && !h.startsWith("//") && !h.startsWith("/") && !h.startsWith("#");
const outName = (rel) => {
  const i = rel.indexOf("#"), path = i >= 0 ? rel.slice(0, i) : rel, hash = i >= 0 ? rel.slice(i) : "";
  const html = extname(path)
    ? path.replace(/\.md$/i, ".html").replace(/(^|\/)(readme)\.html$/i, "$1index.html")
    : `${path}.html`;
  return html + hash;
};
const isPageLink = (href) => {
  const path = href.split("#")[0];
  const ext = extname(path).toLowerCase();
  return ext === ".md" || (!ext && !path.endsWith("/"));
};
const relativeDate = (date) => {
  if (!date) return "";
  const then = new Date(date.includes("T") ? date : `${date}T00:00:00Z`);
  if (Number.isNaN(then.getTime())) return date;
  const seconds = Math.max(0, Math.floor((Date.now() - then.getTime()) / 1000));
  if (seconds < 60) return "less than a minute ago";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  for (const [size, unit] of [[365, "year"], [30, "month"], [7, "week"], [1, "day"]]) {
    const n = Math.floor(days / size);
    if (n >= 1) return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
  }
};
const relAsset = (mdRel, p) => {
  const r = posix.normalize(posix.join(posix.dirname(mdRel), decodeURIComponent(p.split("#")[0])));
  return r.startsWith("..") ? null : r;
};

// PlantUML is local and build-time only. Serialising renderer calls also keeps Docker
// from starting a container for every fence at once. Cache raw SVGs, namespace on use.
let plantumlTheme, plantumlSerial = Promise.resolve(), plantumlId = 0;
// Findings for the current build, and the page being rendered so a failing fence can name its file.
let diag = createDiagnostics();
let rendering = { mdRel: "", raw: "" };
const plantumlPending = new Map();
const plantumlCache = join(tmpdir(), "folder2website-plantuml");
const hash = (s) => createHash("sha256").update(s).digest("hex");
function plantumlColours(theme, manifest, ext) {
  const roots = [...theme.matchAll(/:root\s*\{([^}]+)\}/g)].slice(0, 2).map((m) =>
    Object.fromEntries([...m[1].matchAll(/--(bg|fg|accent|font):\s*([^;]+);/g)].map((v) => [v[1], v[2].trim()])));
  const light = { ...roots[0], bg: manifest?.background_color || roots[0]?.bg, fg: ext.fg || roots[0]?.fg, accent: manifest?.theme_color || roots[0]?.accent, font: ext.font || roots[0]?.font };
  return [light, { ...light, ...roots[1], ...ext.dark, font: light.font }].map((c) => ({
    bg: Bun.color(c.bg, "hex") || "#ffffff", fg: Bun.color(c.fg, "hex") || "#1f2328",
    accent: Bun.color(c.accent, "hex") || "#0969da", font: String(c.font || "sans-serif").replace(/["'\r\n]/g, ""),
  }));
}
function plantumlSource(code, c) {
  const skin = `skinparam backgroundColor ${c.bg}\nskinparam defaultFontName "${c.font}"\nskinparam defaultFontSize 15\nskinparam defaultFontColor ${c.fg}\nskinparam ArrowColor ${c.fg}\nskinparam activityBackgroundColor ${c.bg}\nskinparam activityBorderColor ${c.accent}\nskinparam activityDiamondBackgroundColor ${c.bg}\nskinparam activityDiamondBorderColor ${c.accent}\nskinparam activityStartColor ${c.accent}\nskinparam activityEndColor ${c.accent}\nskinparam activityBarColor ${c.accent}\nskinparam swimlaneBorderColor ${c.fg}\nskinparam swimlaneTitleBackgroundColor ${c.bg}\nskinparam swimlaneTitleFontColor ${c.fg}\nskinparam stateBackgroundColor ${c.bg}\nskinparam stateBorderColor ${c.accent}\nskinparam stateStartColor ${c.accent}\nskinparam stateEndColor ${c.accent}\nskinparam noteBackgroundColor ${c.bg}\nskinparam noteBorderColor ${c.accent}`;
  return /^\s*@startuml\b/m.test(code) ? code.replace(/^\s*@startuml[^\n]*/m, (m) => `${m}\n${skin}`) : `@startuml\n${skin}\n${code}\n@enduml`;
}
async function plantumlSvg(source) {
  const custom = process.env.FOLDER2WEBSITE_PLANTUML;
  const cmd = custom ? ["sh", "-c", custom] : Bun.which("plantuml") ? ["plantuml", "-tsvg", "-pipe"] : Bun.which("docker") ? ["docker", "run", "--rm", "-i", "plantuml/plantuml", "-tsvg", "-pipe"] : null;
  if (!cmd) throw new Error("No local PlantUML renderer found");
  const key = hash(JSON.stringify(["v1", cmd, source]));
  if (plantumlPending.has(key)) return plantumlPending.get(key);
  const job = plantumlSerial.then(async () => {
    const path = join(plantumlCache, `${key}.svg`);
    if (await Bun.file(path).exists()) return readText(path);
    const p = Bun.spawn(cmd, { stdin: new Blob([source]), stdout: "pipe", stderr: "pipe" });
    const [out, err, status] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    const svg = out.match(/<svg\b[\s\S]*?<\/svg>/)?.[0];
    if (status !== 0 || !svg || /Syntax Error|An error has occurr?ed/i.test(out)) throw new Error(err.trim().split("\n")[0] || `Renderer failed (exit ${status}${svg ? "" : ", no SVG"})`);
    await write(path, svg);
    return svg;
  });
  plantumlSerial = job.then(() => {}, () => {});
  plantumlPending.set(key, job);
  try { return await job; } catch (e) { plantumlPending.delete(key); throw e; }
}
function plantumlIds(svg, prefix) {
  const ids = new Map([...svg.matchAll(/\bid=["']([^"']+)["']/g)].map((m) => [m[1], `${prefix}-${m[1]}`]));
  return svg.replace(/\bid=(["'])([^"']+)\1/g, (m, q, id) => `id=${q}${ids.get(id)}${q}`)
    .replace(/(url\(\s*["']?#|(?:href|xlink:href)=["']#)([^\s"')]+)(["']?\)|["'])/g, (m, a, id, b) => ids.has(id) ? a + ids.get(id) + b : m);
}
async function renderPlantuml(code) {
  const id = `puml-${++plantumlId}`;
  try {
    const svgs = [];
    for (const [i, c] of plantumlTheme.entries()) svgs.push(`<span class="plantuml-${i ? "dark" : "light"}">${plantumlIds(await plantumlSvg(plantumlSource(code, c)), `${id}-${i}`)}</span>`);
    return `<pre class="mermaid plantuml ready" tabindex="0">${svgs.join("")}</pre>`;
  } catch (e) {
    const error = String(e.message || e).split("\n")[0];
    diag.report({ code: "plantuml-failed", severity: "error", file: rendering.mdRel, ...locate(rendering.raw, code.split("\n")[0]), message: `PlantUML: ${error}`, fix: { description: "the page shows the diagram source instead" } });
    return `<pre class="mermaid plantuml ready failed" data-error="${esc(error)}">${esc(code)}</pre>`;
  }
}

// --- marked plugins: smart typography, GitHub alerts, footnotes, Shiki ---
marked.use(markedSmartypants());
marked.use(markedAlert());
marked.use(markedFootnote());
const SHIKI = { themes: { light: "vitesse-light", dark: "vitesse-dark" }, defaultColor: "light" };
marked.use(markedShiki({
  highlight: async (code, lang) => {
    // ```mermaid fences skip Shiki and render client-side: emit the bare
    // <pre class="mermaid"> shape mermaid.js looks for. The script is only
    // included on pages that produced one (see hasMermaid in renderMd).
    if (lang === "mermaid") return `<pre class="mermaid">${esc(code)}</pre>`;
    if (lang === "plantuml") return renderPlantuml(code);
    for (const l of [lang, "text"]) {
      try {
        const out = await codeToHtml(code, { lang: l || "text", ...SHIKI });
        return lang && lang !== "text" ? out.replace("<pre ", `<pre data-lang="${esc(lang)}" `) : out;
      } catch {}
    }
    return `<pre class="shiki"><code>${esc(code)}</code></pre>`;
  },
}));

async function resolveRoot() {
  if (existsSync(target)) {
    const abs = resolve(target);
    return existsSync(join(abs, "README.md")) || !extname(abs) ? abs : posix.dirname(abs);
  }
  const url = target.startsWith("http") ? target : `https://github.com/${target}.git`;
  const auth = token ? url.replace("https://", `https://x-access-token:${token}@`) : url;
  const dest = clonePath ?? join(tmpdir(), "folder2website-clone", target.replace(/[^\w.-]+/g, "_"));
  if (existsSync(dest)) {
    if (!existsSync(join(dest, ".git"))) throw new Error(`clone path exists but is not a git repo: ${dest}`);
    console.log(`using existing clone: ${dest}`);
    console.log("not fetching or pulling automatically; if it may be stale, run:");
    console.log(`  git -C "${dest}" pull`);
    const status = await gitOut(["-C", dest, "status", "--short", "--branch"]);
    if (status) console.log(status.split("\n").map((l) => `  ${l}`).join("\n"));
    return dest;
  }
  mkdirSync(dirname(dest), { recursive: true });
  console.log(`cloning ${target} -> ${dest} ...`);
  await $`git clone ${auth} ${dest}`.quiet();
  console.log(`cloned to ${dest}`);
  return dest;
}

async function gitInfo(root) {
  const remote = await gitOut(["-C", root, "config", "--get", "remote.origin.url"]);
  const m = remote.match(/github\.com[:/](.+?)(?:\.git)?$/);
  if (!m) return null;
  const branch = (await gitOut(["-C", root, "rev-parse", "--abbrev-ref", "HEAD"])) || "main";
  return { repo: m[1], blob: `https://github.com/${m[1]}/blob/${branch}` };
}
const parseCommit = (line) => {
  const [hash, date, name, email] = line.split("\t");
  return hash ? { hash, date, name, email } : null;
};
const commitLog = async (root, f, args) => parseCommit(await gitOut(["-C", root, "log", ...args, "--format=%H%x09%cI%x09%an%x09%ae", "--", f]));
const loginFromEmail = (email = "") => email.match(/^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/i)?.[1] || "";
const loginFromName = (name = "") => /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(name) ? name : "";
const githubAuthorCache = new Map();
async function githubAuthor(repo, hash) {
  if (!repo || !hash) return "";
  const key = `${repo}:${hash}`;
  if (githubAuthorCache.has(key)) return githubAuthorCache.get(key);
  try {
    const headers = { "user-agent": "folder2website" };
    if (token) headers.authorization = `Bearer ${token}`;
    const r = await fetch(`https://api.github.com/repos/${repo}/commits/${hash}`, { headers });
    const login = r.ok ? (await r.json()).author?.login || "" : "";
    githubAuthorCache.set(key, login);
    return login;
  } catch {
    githubAuthorCache.set(key, "");
    return "";
  }
}
async function commitInfo(root, f, git, args) {
  const c = await commitLog(root, f, args);
  if (!c) return null;
  c.login = await githubAuthor(git?.repo, c.hash) || loginFromEmail(c.email) || loginFromName(c.name);
  return c;
}

async function loadManifest(root) {
  const p = manifestArg ? resolve(root, manifestArg) : join(root, "manifest.json");
  if (!existsSync(p)) {
    if (manifestArg) console.warn(`  manifest ignored: missing ${p}`);
    return null;
  }
  try {
    const raw = await readText(p);
    const manifest = JSON.parse(raw);
    Object.defineProperty(manifest, "__path", { value: p });
    Object.defineProperty(manifest, "__raw", { value: raw });
    return manifest;
  }
  catch (e) { console.warn(`  manifest ignored: ${e.message}`); return null; }
}
function pickIcon(icons) {
  if (!Array.isArray(icons) || !icons.length) return null;
  const svg = icons.find((i) => i.type === "image/svg+xml" || /\.svg(\?|$)/.test(i.src || ""));
  if (svg) return svg.src;
  return [...icons].sort((a, b) => (parseInt(b.sizes) || 0) - (parseInt(a.sizes) || 0))[0]?.src || null;
}
const isExternalUrl = (p) => /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(p || "");
function normalizeAssetPath(p) {
  if (!p || typeof p !== "string") return null;
  if (isExternalUrl(p)) return p;
  const clean = posix.normalize(p.replace(/^\/+/, ""));
  return !clean || clean === "." || clean.startsWith("..") ? null : clean;
}
const cssVar = (k, v) => `--${k}:${k === "font" && /\s/.test(v) && !/['"]/.test(v) ? `"${v}"` : v};`;
async function manifestCss(manifest, ext, root) {
  const decls = (o) => Object.entries(o).filter(([, v]) => v).map(([k, v]) => cssVar(k, v)).join("");
  let css = "";
  const light = decls({ bg: manifest.background_color, accent: manifest.theme_color, fg: ext.fg, muted: ext.muted, line: ext.line, font: ext.font, width: ext.width });
  if (light) css += `:root{${light}}`;
  if (ext.dark) {
    const d = decls({ bg: ext.dark.bg, fg: ext.dark.fg, muted: ext.dark.muted, line: ext.dark.line, accent: ext.dark.accent });
    if (d) css += `@media(prefers-color-scheme:dark){:root{${d}}}`;
  }
  if (ext.css) { const f = join(root, ext.css); if (existsSync(f)) css += "\n" + (await readText(f)); }
  return css ? `\n/* web app manifest */\n${css}\n` : "";
}

const decodeHtml = (s) => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function enrichHeadings(body) {
  const toc = [], used = new Set();
  body = body.replace(/<h([23])>([\s\S]*?)<\/h\1>/g, (_m, lvl, inner) => {
    const rawText = inner.replace(/<[^>]+>/g, "").trim();
    const text = decodeHtml(rawText);
    let id = rawText.toLowerCase().replace(/[^\w]+/g, "-").replace(/^-+|-+$/g, "") || "section";
    const base = id; let n = 1; while (used.has(id)) id = `${base}-${++n}`;
    used.add(id);
    toc.push({ lvl: +lvl, id, text });
    return `<h${lvl} id="${id}">${inner}<a class="anchor" href="#${id}" aria-hidden="true">#</a></h${lvl}>`;
  });
  const tocHtml = toc.length >= 3
    ? `<details class="toc"><summary>On this page</summary><ul>${toc.map((t) => `<li class="lvl${t.lvl}"><a href="#${t.id}">${esc(t.text)}</a></li>`).join("")}</ul></details>`
    : "";
  return { body: tocHtml && body.includes("</h1>") ? body.replace("</h1>", "</h1>\n" + tocHtml) : tocHtml + body, headings: toc };
}

function onThisPageHtml(headings) {
  if (!Array.isArray(headings) || headings.length < 2) return "";
  const items = headings.map((h) => `<li class="lvl${h.lvl}"><a href="#${esc(h.id)}">${esc(decodeHtml(h.text))}</a></li>`).join("");
  return `<aside class="on-this-page" aria-label="On this page"><p class="otp-title">On this page</p><nav><ul>${items}</ul></nav></aside>`;
}

const standaloneMarkdownHref = (block) => block.match(/^\[[^\]]+\]\(([^\s)]+)(?:\s+["'][^"']*["'])?\)$/s)?.[1] || "";
const addHtmlClass = (attrs, names) => {
  const m = attrs.match(/\bclass="([^"]*)"/);
  return m
    ? attrs.replace(m[0], `class="${m[1]} ${names}"`)
    : `${attrs} class="${names}"`;
};
function markStandaloneActionLinks(body) {
  return body.replace(/<p([^>]*)>\s*<a([^>]*\bhref="([^"]+)"[^>]*)>([\s\S]*?)<\/a>\s*<\/p>/g, (full, pAttrs, aAttrs, href, label) => {
    if (!href || /<(?:img|picture|svg)\b/i.test(label)) return full;
    return `<p${addHtmlClass(pAttrs, "actions")}><a${addHtmlClass(aAttrs, "btn action-link")}>${label}</a></p>`;
  });
}

async function renderMd(src, mdRel, queue, seen, assets) {
  const raw = src;
  rendering = { mdRel, raw };
  const { data: fm, body: stripped } = parseFrontMatter(raw);
  src = stripped.trim();
  const title = fm.title || src.match(/^#\s+(.+)$/m)?.[1].trim() || posix.basename(mdRel);
  const tagline = fm.description || src.split(/\n\s*\n/).map((b) => b.trim())
    .find((b) => {
      if (!b || b.startsWith("#") || b.startsWith("![")) return false;
      return !standaloneMarkdownHref(b);
    })?.replace(/\s+/g, " ") || "";

  let body = await marked.parse(src);
  // ponytail: regexes over marked's own output (controlled input)
  body = body.replaceAll("<table>", '<div class="table-wrap" tabindex="0"><table>').replaceAll("</table>", "</table></div>");
  body = body.replace(/<p>((?:\s*<img[^>]*>\s*)+)<\/p>/g, (_m, imgs) =>
    `<div class="${(imgs.match(/<img/g) || []).length > 3 ? "shots" : "imgrow"}">${imgs}</div>`);
  body = markStandaloneActionLinks(body);
  body = body.replace(/<p\b((?![^>]*\bactions\b)[^>]*)>/, (_m, attrs) => `<p${addHtmlClass(attrs, "tagline")}>`);
  let headings;
  ({ body, headings } = enrichHeadings(body));

  // refs: every local link and image as rendered, for the link check
  const refs = [];
  for (const m of body.matchAll(/<img[^>]*\bsrc="([^"]+)"/g))
    if (isLocal(m[1])) { const a = relAsset(mdRel, m[1]); refs.push({ href: m[1], target: a, kind: "asset" }); if (a) assets.add(a); }
  const outLinks = new Set();
  body = body.replace(/(<a[^>]*\bhref=")([^"]+)(")/g, (full, a, href, b) => {
    if (href.startsWith("#") && href.length > 1 && !/class="anchor"/.test(full)) refs.push({ href, target: mdRel, kind: "anchor" });
    if (!isLocal(href)) return full;
    const t = relAsset(mdRel, href);
    refs.push({ href, target: t, kind: isPageLink(href) ? "page" : "asset" });
    if (!t) return full;
    if (isPageLink(href)) {
      if (!seen.has(t)) queue.push(t);
      outLinks.add(t);            // record the link graph (for the site-graph viewer)
      return a + outName(href) + b;
    }
    assets.add(t);
    return full;
  });
  const ids = new Set([...body.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  lintMarkdown(raw, mdRel, diag.report);
  return { title, tagline, body, headings, src, raw, fm, refs, ids, outLinks, hasMermaid: body.includes('<pre class="mermaid">') };
}

function authorHtml(commit) {
  if (!commit) return "";
  if (commit.login) return `<a href="https://github.com/${esc(commit.login)}">@${esc(commit.login)}</a>`;
  return esc(commit.name || commit.email || "unknown");
}
const commitLine = (label, commit) => commit ? `${label} ${relativeDate(commit.date)} by ${authorHtml(commit)}` : "";

// Diagrams take the site's own colours and font instead of a stock Mermaid theme, redraw when the
// colour scheme flips, and fall back to their source when they fail to parse. The library is
// fetched after the page script so its size never delays the rest of the page.
const mermaidScript = (prefix) => `
    <script>
(() => {
  const nodes = [...document.querySelectorAll("pre.mermaid:not(.plantuml)")];
  for (const n of nodes) n.dataset.src = n.textContent;
  const probe = document.createElement("i"), cv = document.createElement("canvas");
  probe.hidden = true; document.body.appendChild(probe); cv.width = cv.height = 1;
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  // Mermaid shades colours with its own maths and wants plain hex, so each token is painted over the page background and read back as one solid pixel.
  const resolve = (v) => { probe.style.color = v; return getComputedStyle(probe).color; };
  const px = (color, alpha) => { ctx.globalAlpha = alpha; ctx.fillStyle = resolve(color); ctx.fillRect(0, 0, 1, 1); };
  const mix = (color, alpha = 1) => { px("#fff", 1); px("var(--bg)", 1); px(color, alpha); return "#" + [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map((x) => x.toString(16).padStart(2, "0")).join(""); };
  const vars = () => {
    const bg = mix("var(--bg)"), fg = mix("var(--fg)"), soft = mix("var(--fg)", .06), edge = mix("var(--fg)", .32);
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(bg.slice(i, i + 2), 16));
    return { darkMode: r * .299 + g * .587 + b * .114 < 128, background: bg, fontFamily: getComputedStyle(document.body).fontFamily, fontSize: "15px",
      primaryColor: mix("var(--accent)", .14), primaryBorderColor: mix("var(--accent)", .6), primaryTextColor: fg,
      secondaryColor: soft, secondaryBorderColor: edge, secondaryTextColor: fg, tertiaryColor: mix("var(--fg)", .03), tertiaryBorderColor: edge, tertiaryTextColor: fg,
      textColor: fg, titleColor: fg, lineColor: mix("var(--fg)", .6), edgeLabelBackground: bg, clusterBkg: mix("var(--fg)", .03), clusterBorder: edge,
      noteBkgColor: soft, noteBorderColor: edge, noteTextColor: fg };
  };
  let pass = 0;
  const draw = async () => {
    const mine = ++pass;
    mermaid.initialize({ startOnLoad: false, theme: "base", themeVariables: vars() });
    for (const [i, n] of nodes.entries()) {
      const id = "mmd-" + mine + "-" + i;
      try {
        const { svg } = await mermaid.render(id, n.dataset.src);
        if (mine !== pass) return;
        n.innerHTML = svg; n.classList.remove("failed");
      } catch (e) {
        document.getElementById("d" + id)?.remove();
        n.textContent = n.dataset.src; n.dataset.error = String(e?.message || e).split("\\n")[0]; n.classList.add("failed");
      }
      n.classList.add("ready");
    }
  };
  const lib = document.createElement("script");
  lib.src = "${prefix}mermaid.min.js";
  lib.onload = () => document.fonts.ready.then(draw);
  lib.onerror = () => { for (const n of nodes) n.classList.add("ready", "failed"); };
  document.body.appendChild(lib);
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => window.mermaid && draw());
})();
    </script>`;

// Review markers: a quiet status line under the title of each page (with what changed since the
// last review for edited pages); on the home page, the list of every page awaiting review.
function changesHtml(all, summary) {
  if (!all?.length) return "";
  const word = (w) => w.op === "+" ? `<ins>${esc(w.text)}</ins>` : w.op === "-" ? `<del>${esc(w.text)}</del>` : esc(w.text);
  const row = (c) => c.op === "~"
    ? `<div class="rd-mod"><span class="sr-only">Edited: </span>${c.words.map(word).join("")}</div>`
    : `<div class="${c.op === "+" ? "rd-add" : "rd-del"}"><span class="sr-only">${c.op === "+" ? "Added: " : "Removed: "}</span>${esc(c.text)}</div>`;
  const shown = all.slice(0, 40);
  const changes = shown.map(row).join("") + (all.length > shown.length ? `<p class="rd-more">and ${all.length - shown.length} more changed lines</p>` : "");
  return `<details class="review-diff"><summary>${esc(summary)}</summary>${changes}</details>`;
}
// S: the status line strings in the page's language; sourceName: the source language, for staff.
function reviewBadge(r, S, sourceName = "original") {
  if (!r) return "";
  const line = esc(reviewNote(r, S));
  if (!needsReview(r)) return `<p class="review-badge review-ok">${line}</p>`;
  if (r.state === "new" && !r.source?.stale) return `<p class="review-badge"><span class="review-dot"></span>${line}</p>`;
  const diff = (r.state === "changed" ? changesHtml(r.changes, "What changed since then") : "")
    + (r.source?.stale ? changesHtml(r.source.changes, `What changed in the ${sourceName} page since`) : "");
  return `<div class="review-badge"><p><span class="review-dot"></span>${line}</p>${diff}</div>`;
}
function statusLine(r, S) {
  return r ? `<p class="review-badge review-status">${esc(reviewNote(r, S))}</p>` : "";
}
// The staff home page opens with progress, then what changed since its review (that needs a second look),
// then the pages never reviewed, folded away while there are many of them: when everything is new,
// labelling each page "new" says nothing.
function reviewQueue(pages, sourceName = "original", prefix = "") {
  const stale = pages.filter((p) => p.review?.source?.stale);
  const changed = pages.filter((p) => p.review?.state === "changed" && !p.review?.source?.stale);
  const fresh = pages.filter((p) => p.review?.state === "new" && !p.review?.source?.stale);
  if (!stale.length && !changed.length && !fresh.length) return `<p class="review-queue review-clear">Every page is reviewed.</p>`;
  const done = pages.length - stale.length - changed.length - fresh.length;
  const li = (p) => `<li><a href="${esc(prefix + p.outRel)}">${esc(p.title)}</a></li>`;
  const changedHtml = outOfDateHtml(stale, sourceName, prefix) + (changed.length ? `<p class="rq-sub">Changed since review (${changed.length})</p><ul>${changed.map(li).join("")}</ul>` : "");
  const freshHtml = fresh.length ? `<details class="rq-fresh"${fresh.length <= 10 ? " open" : ""}><summary>Not reviewed yet (${fresh.length})</summary><ul>${fresh.map(li).join("")}</ul></details>` : "";
  return `<section class="review-queue" aria-label="Review progress"><p class="rq-title">Reviewed ${done} of ${pages.length} pages</p>`
    + `<div class="rq-bar" role="progressbar" aria-label="Pages reviewed" aria-valuemin="0" aria-valuemax="${pages.length}" aria-valuenow="${done}"><span style="width:${Math.round((done / pages.length) * 100)}%"></span></div>`
    + `${changedHtml}${freshHtml}</section>`;
}
// Translations whose source page moved on, each with what changed in the source since.
function outOfDateHtml(stale, sourceName, prefix = "") {
  if (!stale.length) return "";
  const li = (p) => `<li><a href="${esc(prefix + p.outRel)}">${esc(p.title)}</a>${changesHtml(p.review.source.changes, `What changed in the ${sourceName} page since`)}</li>`;
  return `<p class="rq-sub">Out of date: the ${esc(sourceName)} page changed (${stale.length})</p><ul>${stale.map(li).join("")}</ul>`;
}
// The staff home's translation progress: one line per language, then that language's out-of-date list.
function translationProgress(pages, { defaultLocale, altLocales, labels }) {
  const sourceName = languageName(defaultLocale, labels[defaultLocale]);
  const sources = pages.filter((p) => p.locale === defaultLocale);
  const blocks = altLocales.map((code) => {
    const twins = pages.filter((p) => p.locale === code);
    const missing = sources.filter((p) => !pages.some((t) => t.locale === code && t.baseRel === p.baseRel)).length;
    if (!twins.length && !missing) return "";
    const stale = twins.filter((p) => p.review?.source?.stale);
    const done = twins.filter((p) => p.review && !needsReview(p.review)).length;
    const name = languageName(code, labels[code]);
    const line = `${name}: ${done} of ${twins.length} reviewed${stale.length ? `, ${stale.length} out of date` : ""}${missing ? ` · ${missing} page${missing === 1 ? "" : "s"} not translated` : ""}`;
    const bar = twins.length ? `<div class="rq-bar" role="progressbar" aria-label="${esc(name)} pages reviewed" aria-valuemin="0" aria-valuemax="${twins.length}" aria-valuenow="${done}"><span style="width:${Math.round((done / twins.length) * 100)}%"></span></div>` : "";
    return `<p class="rq-title">${esc(line)}</p>${bar}${outOfDateHtml(stale, sourceName)}`;
  }).join("");
  return blocks ? `<section class="review-queue review-translations" aria-label="Translation review">${blocks}</section>` : "";
}
const afterTitle = (body, html) => body.includes("</h1>") ? body.replace("</h1>", `</h1>\n${html}`) : html + body;
const afterTagline = (body, html) => { const m = body.match(/<p class="tagline">[\s\S]*?<\/p>/); return m ? body.replace(m[0], m[0] + "\n" + html) : afterTitle(body, html); };

function pageHtml({ title, tagline, body, headings, theme, extraCss, depth, og, canonical, isIndex, siteTitle, logo, logoDark, editUrl, updated, created, twin, themeColor, themeColorDark, hasManifest, lang, langSwitch, hreflang, nav, isHome, graphJson, relatedPages, outRel, comments, hasMermaid, showGeneratorAttribution, showFooterActions, showRelatedPages, showCommitInfo, sidebar, review, jsonLd }) {
  const prefix = "../".repeat(depth);
  const onThisPage = onThisPageHtml(headings);
  // @import only works at the top of a stylesheet; custom CSS lands after the theme, so hoist its imports (web fonts) first.
  const imports = [];
  const rules = (theme.replace(/url\("fonts\//g, `url("${prefix}fonts/`) + (extraCss || "")).replace(/@import\s+(?:url\((?:"[^"]*"|'[^']*'|[^)]*)\)|"[^"]*"|'[^']*')[^;]*;/g, (m) => { imports.push(m); return ""; });
  const css = imports.join("") + rules;
  const favicon = logo || logoDark;
  const iconType = (p) => /\.svg(\?|$)/i.test(p || "") ? ' type="image/svg+xml"' : "";
  const icon = favicon
    ? `<link rel="icon" href="${esc(favicon)}"${iconType(favicon)}${logo && logoDark ? ' media="(prefers-color-scheme: light)"' : ""} />\n    ${logo && logoDark ? `<link rel="icon" href="${esc(logoDark)}"${iconType(logoDark)} media="(prefers-color-scheme: dark)" />\n    ` : ""}`
    : "";
  const ogTags = og ? `<meta property="og:image" content="${esc(og)}" />\n    <meta name="twitter:card" content="summary_large_image" />\n    ` : "";
  const canon = canonical ? `<link rel="canonical" href="${esc(canonical)}" />\n    ` : "";
  const tc = themeColor
    ? `<meta name="theme-color" content="${esc(themeColor)}"${themeColorDark ? ' media="(prefers-color-scheme: light)"' : ""} />\n    ${themeColorDark ? `<meta name="theme-color" content="${esc(themeColorDark)}" media="(prefers-color-scheme: dark)" />\n    ` : ""}`
    : "";
  const mani = hasManifest ? `<link rel="manifest" href="${prefix}manifest.json" />\n    ` : "";
  const heroLogo = (isIndex || isHome) && (logo || logoDark)
    ? (logo && logoDark
        ? `<img class="logo logo-on-light" src="${esc(logo)}" alt="${esc(siteTitle)} logo" /><img class="logo logo-on-dark" src="${esc(logoDark)}" alt="${esc(siteTitle)} logo" />\n      `
        : `<img class="logo" src="${esc(logo || logoDark)}" alt="${esc(siteTitle)} logo" />\n      `)
    : "";
  const home = nav || "";
  const gitLink = editUrl ? `<a href="${esc(editUrl)}">Edit on GitHub</a>` : "";
  const copy = `<button class="linkish copy-md" data-md="${esc(twin)}">Copy as Markdown</button>`;
  const sameCommit = updated?.hash && created?.hash && updated.hash === created.hash;
  // Created/Updated lines read the git log; a customer-facing guide usually wants none of it.
  const lines = showCommitInfo ? [sameCommit ? "" : commitLine("Updated", updated), commitLine("Created", created)].filter(Boolean) : [];
  const madeWith = showGeneratorAttribution
    ? `<div class="meta-line">Website made with <a href="https://github.com/spashii/folder2website" data-popover-title="spashii/folder2website" data-popover-description="Point it at a repo or any markdown folder, get a clean website.">spashii/folder2website</a></div>`
    : "";
  // Search and the knowledge graph live in the top-right controls, not the footer.
  const actions = showFooterActions ? `<div class="meta-actions">${[gitLink, copy].filter(Boolean).join(" · ")}</div>` : "";
  const metaBody = actions + lines.map((line) => `<div class="meta-line">${line}</div>`).join("") + madeWith;
  const meta = metaBody ? `\n      <footer class="meta">${metaBody}</footer>` : "";
  const graphIcon = `<svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M5.2 5.7 8 8m4.8-2.3L10 8m-1 2.2v2.3"/><circle cx="4" cy="4.5" r="2"/><circle cx="14" cy="4.5" r="2"/><circle cx="9" cy="14.5" r="2"/><circle cx="9" cy="9" r="1.7"/></svg>`;
  const graphModal = `<div class="graph-modal" hidden aria-hidden="true" role="dialog" aria-modal="true" aria-label="Knowledge graph">
      <div class="graph-bar">
        <strong class="graph-title">Knowledge graph</strong>
        <div class="graph-bar-right"><label class="graph-toggle"><input type="checkbox" class="graph-backlinks" /> Backlinks</label><button type="button" class="graph-close">Close</button></div>
      </div>
      <div class="graph-stage">
        <canvas class="graph-canvas" role="img" aria-label="Interactive map of documentation pages and their links"></canvas>
        <aside class="graph-detail" hidden><strong class="gd-title"></strong><span class="gd-desc"></span><a class="gd-open" href="#">Open page →</a><span class="gd-meta"></span><div class="gd-relations"><section class="gd-group gd-out-group"><strong></strong><ul class="gd-links"></ul></section><section class="gd-group gd-in-group"><strong></strong><ul class="gd-backlink-list"></ul></section></div><button type="button" class="gd-recenter" hidden>Recenter graph</button></aside>
      </div>
    </div>
    <script type="application/json" class="site-graph-data">${(graphJson || "{}").replace(/</g, "\\u003c")}</script>`;
  // small search and graph icons that sit beside the language picker
  const searchToggle = `<button type="button" class="ds-toggle search-open" aria-label="Search" title="Search"><svg width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="7" cy="7" r="4.6"/><line x1="10.6" y1="10.6" x2="14.5" y2="14.5" stroke-linecap="round"/></svg></button>`;
  const graphToggle = `<button type="button" class="ds-toggle graph-open" aria-label="Open knowledge graph" title="Knowledge graph">${graphIcon}</button>`;
  const topRight = `<div class="topbar">${searchToggle}${graphToggle}${langSwitch || ""}</div>`;
  const searchPanel = `<div class="docsearch" hidden role="search">
        <div class="ds-field">
          <span class="ds-ic" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="7" cy="7" r="4.6"/><line x1="10.6" y1="10.6" x2="14.5" y2="14.5" stroke-linecap="round"/></svg></span>
          <input type="search" class="ds-input" placeholder="Search the docs…" aria-label="Search the docs" aria-controls="docsearch-results" aria-expanded="false" aria-keyshortcuts="/ Control+K Meta+K" autocomplete="off" spellcheck="false" />
        </div>
        <div class="ds-results" id="docsearch-results" role="listbox" aria-label="Search results" hidden></div>
      </div>`;
  const commentsHtml = comments ? `\n      <section class="comments" aria-label="Comments">
        <h2>Comments</h2>
        <script src="https://giscus.app/client.js" data-repo="${esc(comments.repo)}" data-repo-id="${esc(comments.repoId)}" data-category="${esc(comments.category || "")}" data-category-id="${esc(comments.categoryId || "")}" data-mapping="${esc(comments.mapping || "pathname")}" data-strict="0" data-reactions-enabled="${comments.reactions === false ? "0" : "1"}" data-emit-metadata="0" data-input-position="${esc(comments.inputPosition || "top")}" data-theme="${esc(comments.themeUrl)}" data-lang="${esc(comments.lang || "en")}" data-loading="lazy" crossorigin="anonymous" async></script>
      </section>` : "";
  const relatedGroups = (relatedPages || []).map((group) => `<section class="related-group">
          <h3>${esc(group.label)}</h3>
          <ul>${group.pages.map((page) => `<li><a href="${esc(prefix + page.id)}">${esc(page.title)}</a></li>`).join("")}</ul>
        </section>`).join("");
  const localGraph = showRelatedPages && relatedGroups ? `\n      <section class="localmap" aria-label="Related pages">
        <div class="localmap-head"><h2>Related pages</h2><button type="button" class="localmap-explore graph-open graph-open-current">Explore in graph →</button></div>
        <div class="related-grid">${relatedGroups}</div>
      </section>` : "";
  const script = `<script>
for (const b of document.querySelectorAll(".copy-md")) b.onclick = async () => {
  // the twin opens with a note for agents; a person pasting the page wants only the page
  await navigator.clipboard.writeText((await (await fetch(b.dataset.md)).text()).replace(/^(?:> .*\\n)+\\n/, ""));
  const o = b.textContent; b.textContent = "Copied"; setTimeout(() => b.textContent = o, 900);
};
for (const p of document.querySelectorAll("pre.shiki")) {
  const b = document.createElement("button"); b.className = "copy-code"; b.textContent = "Copy";
  b.onclick = async () => {
    await navigator.clipboard.writeText(p.querySelector("code")?.innerText ?? p.innerText);
    const o = b.textContent; b.textContent = "Copied"; setTimeout(() => b.textContent = o, 900);
  };
  p.appendChild(b);
}
(() => {
  const box = document.createElement("div"); box.className = "lightbox"; box.hidden = true;
  const img = document.createElement("img");
  const closeButton = document.createElement("button"); closeButton.type = "button"; closeButton.textContent = "Close"; closeButton.setAttribute("aria-label", "Close image preview");
  const stage = document.createElement("div"); stage.className = "lightbox-svg"; stage.hidden = true;
  box.append(img, stage, closeButton); document.body.appendChild(box);
  const close = () => { box.hidden = true; document.body.classList.remove("lightbox-open"); img.removeAttribute("src"); img.hidden = false; stage.hidden = true; stage.replaceChildren(); };
  // A rendered diagram opens at full size: the inline one is scaled down to the page, which makes wide ones hard to read.
  document.addEventListener("click", (e) => {
    const diagram = e.target.closest?.("pre.mermaid.ready:not(.failed)");
    const svg = diagram?.querySelector(diagram.classList.contains("plantuml") ? (matchMedia("(prefers-color-scheme: dark)").matches ? ".plantuml-dark svg" : ".plantuml-light svg") : "svg");
    if (!svg || e.target.closest("a")) return;
    const copy = svg.cloneNode(true), vb = svg.viewBox.baseVal; copy.removeAttribute("style"); copy.removeAttribute("height");
    stage.replaceChildren(copy); img.hidden = true; stage.hidden = false; box.hidden = false; document.body.classList.add("lightbox-open"); closeButton.focus();
    copy.setAttribute("width", Math.round(vb.width * Math.max(.75, Math.min(2, stage.clientWidth / vb.width, stage.clientHeight / vb.height))));
  });
  const open = (source) => { img.src = source.currentSrc || source.src; img.alt = source.alt || ""; box.hidden = false; document.body.classList.add("lightbox-open"); closeButton.focus(); };
  for (const source of document.querySelectorAll(".wrap img:not(.logo)")) {
    source.tabIndex = 0; source.setAttribute("role", "button"); source.setAttribute("aria-label", "Open image preview");
    source.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); open(source); });
    source.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(source); } });
  }
  box.addEventListener("click", (e) => { if (e.target === box || e.target === closeButton) close(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !box.hidden) close(); });
})();
(() => {
  const c = {}; let pop;
  async function load(h) {
    if (c[h]) return c[h];
    const m = (window.__docMeta && window.__docMeta(h)) || null; // resolve via embedded data (no fetch -> works on file://)
    return c[h] = m ? { t: m.t, d: m.d } : { t: "", d: "" };
  }
  for (const a of document.querySelectorAll('.wrap a[href$=".html"], .wrap a.home, .wrap a[data-popover-title]')) {
    let tm;
    a.addEventListener("mouseenter", () => {
      tm = setTimeout(async () => {
        const preview = a.dataset.popoverTitle ? { t: a.dataset.popoverTitle, d: a.dataset.popoverDescription || "" } : await load(a.href);
        const { t, d } = preview; if (!t) return;
        pop?.remove(); pop = document.createElement("div"); pop.className = "popover";
        const s = document.createElement("strong"); s.textContent = t; pop.appendChild(s);
        if (d) { const x = document.createElement("span"); x.textContent = d; pop.appendChild(x); }
        document.body.appendChild(pop);
        const r = a.getBoundingClientRect(), gap = 8, pad = 12;
        const left = Math.max(pad, Math.min(r.left, innerWidth - pop.offsetWidth - pad));
        let top = r.bottom + gap;
        if (top + pop.offsetHeight > innerHeight - pad) top = r.top - pop.offsetHeight - gap;
        pop.style.left = left + "px";
        pop.style.top = Math.max(pad, top) + "px";
      }, 180);
    });
    a.addEventListener("mouseleave", () => { clearTimeout(tm); pop?.remove(); pop = null; });
  }
})();
(() => {
  const PREFIX = ${JSON.stringify(prefix)};
  const CURRENT = ${JSON.stringify(outRel)};
  const modal = document.querySelector(".graph-modal");
  const openers = document.querySelectorAll(".graph-open");
  if (!modal || !openers.length) return;
  const stage = modal.querySelector(".graph-stage");
  const canvas = modal.querySelector(".graph-canvas");
  const closeBtn = modal.querySelector(".graph-close");
  const backBox = modal.querySelector(".graph-backlinks");
  const detail = modal.querySelector(".graph-detail");
  const gdTitle = modal.querySelector(".gd-title"), gdDesc = modal.querySelector(".gd-desc"), gdMeta = modal.querySelector(".gd-meta"), gdOpen = modal.querySelector(".gd-open"), gdRecenter = modal.querySelector(".gd-recenter");
  const gdLinks = modal.querySelector(".gd-links"), gdBacklinks = modal.querySelector(".gd-backlink-list");
  const gdOutGroup = modal.querySelector(".gd-out-group"), gdInGroup = modal.querySelector(".gd-in-group");
  const ctx = canvas.getContext("2d");
  let nodes = [], links = [], raf = 0, ready = false, loaded = false, cur = null, returnFocus = null;
  let W = 0, H = 0, hover = null, selected = null, showBacklinks = false, drag = null, pan = null, moved = false, userCam = false;
  const cam = { x: 0, y: 0, s: 1 };
  let camGoal = null, fitGoal = { x: 0, y: 0, s: 1 }, sim = null;
  const CHARGE = -360, LINK_DIST = 92, COLLIDE_PAD = 9, COLLIDE_STR = 0.9;
  const DPR = () => Math.min(3, window.devicePixelRatio || 1);
  const rad = (n) => Math.max(8, Math.min(16, 7 + Math.sqrt(n.deg + 1) * 2));
  // parse the embedded graph data once - powers the graph AND in-page hover previews (no fetch)
  let GDATA = null; const byId = new Map();
  try { const el = document.querySelector("script.site-graph-data"); GDATA = el ? JSON.parse(el.textContent) : null; if (GDATA) GDATA.nodes.forEach((n) => byId.set(n.id, n)); } catch (e) {}
  const rootUrl = (() => { try { return new URL(PREFIX || "./", location.href).href; } catch (e) { return null; } })();
  function hrefToId(href) { try { const abs = new URL(href, location.href).href.split("#")[0].split("?")[0]; if (!rootUrl || !abs.startsWith(rootUrl)) return null; let id = abs.slice(rootUrl.length); if (id === "" || id.endsWith("/")) id += "index.html"; return decodeURIComponent(id); } catch (e) { return null; } }
  window.__docMeta = (href) => { const n = byId.get(hrefToId(href)); return n ? { t: n.t, d: n.d } : null; };
  // Persist whether incoming relationships receive equal visual emphasis.
  const SKEY = "folder2website-graph-settings";
  const _saved = (() => { try { return JSON.parse(localStorage.getItem(SKEY)) || {}; } catch (e) { return {}; } })();
  showBacklinks = _saved.backlinks === true;
  const saveSettings = () => { try { localStorage.setItem(SKEY, JSON.stringify({ backlinks: showBacklinks })); } catch (e) {} };
  if (backBox) backBox.checked = showBacklinks;
  // Derive clusters from the first folder so the graph works for any documentation set.
  const sections = [], sectionByKey = new Map();
  const words = (value) => value.replace(/[-_]+/g, " ").replace(/\\b\\w/g, (c) => c.toUpperCase()).replace(/\\b(And|Or|Of|The)\\b/g, (word) => word.toLowerCase()).replace(/\\bSaas\\b/g, "SaaS").replace(/\\bApi\\b/g, "API").replace(/\\bAi\\b/g, "AI").replace(/\\bIt\\b/g, "IT").replace(/\\bSso\\b/g, "SSO");
  function sectionOf(id) {
    const home = id === "index.html" || id === "map.html";
    const parts = id.split("/");
    const key = home ? "home" : parts.length > 1 ? parts[0] : "more";
    if (sectionByKey.has(key)) return sectionByKey.get(key);
    const section = { key, label: home ? "Home" : key === "more" ? "More guides" : words(key), index: sections.length, x: 0, y: 0 };
    sections.push(section); sectionByKey.set(key, section); return section;
  }
  // canvas colours follow the generated or custom page theme
  const cssColor = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
  const TH = () => { const bg = cssColor("--bg", "#ffffff"), fg = cssColor("--fg", "#1f2328"); return { bg, fg, muted: cssColor("--muted", fg), line: cssColor("--line", fg), accent: cssColor("--accent", fg) }; };
  function load() {
    if (loaded) return; loaded = true;
    try {
      const g = GDATA;
      if (!g || !g.nodes) return;
      const idx = new Map();
      const GA = Math.PI * (3 - Math.sqrt(5)); // phyllotaxis seeding (d3 default) - no initial overlap
      nodes = g.nodes.map((n, i) => { idx.set(n.id, i); const r = 12 * Math.sqrt(0.5 + i), a = i * GA; return Object.assign({}, n, { i, x: r * Math.cos(a), y: r * Math.sin(a), vx: 0, vy: 0, deg: 0, fx: null, fy: null, sec: sectionOf(n.id), out: new Set(), inc: new Set() }); });
      links = g.links.map((l) => ({ s: idx.get(l.s), t: idx.get(l.t) })).filter((l) => l.s != null && l.t != null);
      // directional: out = forward links, inc = backlinks. dedupe undirected pairs for drawing.
      const seen = new Set();
      for (const e of links) { nodes[e.s].out.add(e.t); nodes[e.t].inc.add(e.s); const k = Math.min(e.s, e.t) + ":" + Math.max(e.s, e.t); e.dup = seen.has(k); seen.add(k); }
      for (const n of nodes) { const u = new Set(n.out); n.inc.forEach((x) => u.add(x)); n.deg = u.size; }
      const clusterRadius = Math.min(300, 120 + nodes.length * 4);
      sections.forEach((section, i) => { const angle = -Math.PI / 2 + i * 6.2832 / Math.max(1, sections.length); section.x = Math.cos(angle) * clusterRadius; section.y = Math.sin(angle) * clusterRadius; });
      cur = nodes.find((n) => n.id === CURRENT) || null;
      const D3 = window.d3;
      if (D3) {
        const linkObjs = links.filter((e) => !e.dup).map((e) => ({ source: nodes[e.s], target: nodes[e.t] }));
        sim = D3.forceSimulation(nodes)
          .force("charge", D3.forceManyBody().strength(CHARGE))
          .force("link", D3.forceLink(linkObjs).distance(LINK_DIST))
          .force("center", D3.forceCenter(0, 0))
          .force("sectionX", D3.forceX((n) => n.sec.x).strength(0.12))
          .force("sectionY", D3.forceY((n) => n.sec.y).strength(0.12))
          .force("collide", D3.forceCollide().radius((n) => rad(n) + COLLIDE_PAD).strength(COLLIDE_STR))
          .velocityDecay(0.35)
          .stop();
        // Settle before the first frame. Opening the graph should reveal one stable map,
        // not a layout that grows and changes shape in front of the reader.
        for (let i = 0; i < 260; i++) sim.tick();
      }
      ready = true;
    } catch (e) {}
  }
  // Selection changes emphasis only. Node positions remain identical in every state.
  function neighbours(f) { const s = new Set([f.i]); f.out.forEach((x) => s.add(x)); if (showBacklinks) f.inc.forEach((x) => s.add(x)); return s; }
  function resize() {
    const r = canvas.getBoundingClientRect(), nextW = Math.max(1, r.width), nextH = Math.max(1, r.height), d = DPR();
    W = nextW; H = nextH;
    const bw = Math.max(1, Math.round(W * d)), bh = Math.max(1, Math.round(H * d));
    if (canvas.width !== bw) canvas.width = bw;
    if (canvas.height !== bh) canvas.height = bh;
  }
  function toWorld(px, py) { return { x: (px - W / 2 - cam.x) / cam.s, y: (py - H / 2 - cam.y) / cam.s }; }
  function tick() {
    if (!sim) return false;
    if (sim.alpha() < sim.alphaMin() && sim.alphaTarget() === 0) return false;
    sim.tick();
    return true;
  }
  function fit() {
    if (!nodes.length || W < 2 || H < 2) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of nodes) { minX = Math.min(minX, n.x); minY = Math.min(minY, n.y); maxX = Math.max(maxX, n.x); maxY = Math.max(maxY, n.y); }
    const overlay = W < 800 && !detail.hidden ? Math.min(H * 0.42, detail.getBoundingClientRect().height + 24) : 0;
    const usableH = Math.max(180, H - overlay), pad = W < 700 ? 64 : 88;
    const spanX = Math.max(1, maxX - minX), spanY = Math.max(1, maxY - minY);
    const s = Math.max(0.35, Math.min(1.8, Math.min((W - pad * 2) / spanX, (usableH - pad * 2) / spanY)));
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    fitGoal = { s, x: -cx * s, y: -overlay / 2 - cy * s };
  }
  function updateCamGoal() { camGoal = userCam ? null : fitGoal; }
  function stepCam() { if (!camGoal) return; cam.s += (camGoal.s - cam.s) * 0.14; cam.x += (camGoal.x - cam.x) * 0.14; cam.y += (camGoal.y - cam.y) * 0.14; }
  function labelOrder(f) {
    const ordered = [], seen = new Set();
    const add = (n) => { if (n && !seen.has(n.i)) { seen.add(n.i); ordered.push(n); } };
    add(f); add(cur);
    if (f) [...neighbours(f)].map((i) => nodes[i]).sort((a, b) => b.deg - a.deg || a.t.localeCompare(b.t)).forEach(add);
    else [...nodes].sort((a, b) => b.deg - a.deg || a.t.localeCompare(b.t)).slice(0, W < 600 ? 6 : 18).forEach(add);
    return ordered;
  }
  function edgeState(e, f) {
    if (!f) return { alpha: 0.22, width: 0.8, lit: false };
    if (e.s !== f.i && e.t !== f.i) return { alpha: 0.07, width: 0.65, lit: false };
    const other = e.s === f.i ? e.t : e.s;
    if (f.out.has(other)) return { alpha: 0.9, width: 1.4, lit: true };
    if (showBacklinks && f.inc.has(other)) return { alpha: 0.62, width: 1, lit: true };
    return { alpha: 0.07, width: 0.65, lit: false };
  }
  function draw() {
    const d = DPR(); ctx.setTransform(d, 0, 0, d, 0, 0); ctx.clearRect(0, 0, W, H);
    const C = TH(), f = hover || selected, nset = f ? neighbours(f) : null;
    // World space: every state uses the same force-directed positions.
    ctx.save(); ctx.translate(W / 2 + cam.x, H / 2 + cam.y); ctx.scale(cam.s, cam.s);
    for (const litPass of [false, true]) {
      for (const e of links) {
        if (e.dup) continue;
        const state = edgeState(e, f);
        if (state.lit !== litPass) continue;
        const a = nodes[e.s], b = nodes[e.t];
        ctx.strokeStyle = C.line; ctx.globalAlpha = state.alpha; ctx.lineWidth = state.width / cam.s;
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    for (const n of nodes) {
      const lit = !f || nset.has(n.i);
      ctx.globalAlpha = lit ? 0.96 : 0.24;
      const emphasized = n === f || n === selected || n === cur;
      const screenRadius = rad(n) * (emphasized ? 1.15 : 1);
      ctx.beginPath(); ctx.arc(n.x, n.y, screenRadius / cam.s, 0, 6.2832);
      ctx.fillStyle = emphasized ? C.accent : C.muted; ctx.fill();
      if (n === f || n === selected) { ctx.lineWidth = 2 / cam.s; ctx.strokeStyle = C.fg; ctx.stroke(); }
      if (n === cur) { ctx.beginPath(); ctx.arc(n.x, n.y, (screenRadius + 5) / cam.s, 0, 6.2832); ctx.lineWidth = 1.5 / cam.s; ctx.strokeStyle = C.accent; ctx.stroke(); }
    }
    ctx.globalAlpha = 1; ctx.restore();
    // Text stays in screen space. Zooming the graph never scales type into a blur.
    ctx.setTransform(d, 0, 0, d, 0, 0);
    // Canvas text has no fallback chain of its own: a family that is not loaded yet drops to the browser default (a serif).
    const fontFamily = [cssColor("--font", ""), "system-ui, -apple-system, sans-serif"].filter(Boolean).join(", ");
    const crisp = (value) => Math.round(value * d) / d;
    ctx.font = "600 13px " + fontFamily; ctx.textBaseline = "middle"; ctx.textAlign = "center";
    for (const section of sections) {
      if (W < 600 && f) continue;
      const members = nodes.filter((n) => n.sec === section); if (members.length < 3) continue;
      const sx = crisp(members.reduce((sum, n) => sum + W / 2 + cam.x + n.x * cam.s, 0) / members.length);
      const sy = crisp(members.reduce((sum, n) => sum + H / 2 + cam.y + n.y * cam.s, 0) / members.length - 34);
      const textWidth = ctx.measureText(section.label).width;
      ctx.globalAlpha = f ? 0.55 : 0.78; ctx.fillStyle = C.bg; ctx.fillRect(sx - textWidth / 2 - 5, sy - 9, textWidth + 10, 18);
      ctx.fillStyle = C.muted; ctx.fillText(section.label, sx, sy); ctx.globalAlpha = 1;
    }
    ctx.font = "500 14px " + fontFamily; ctx.textBaseline = "middle";
    const placed = [];
    for (const n of labelOrder(f)) {
      const sx = crisp(W / 2 + cam.x + n.x * cam.s), sy = crisp(H / 2 + cam.y + n.y * cam.s);
      if (sx < -20 || sx > W + 20 || sy < -20 || sy > H + 20) continue;
      const emphasized = n === f || n === selected || n === cur;
      const label = W < 600 && n.t.length > 24 ? n.t.slice(0, 23).trimEnd() + "…" : n.t;
      const w = ctx.measureText(label).width, gap = rad(n) * (emphasized ? 1.15 : 1) + 7;
      let left = sx > W / 2, lx = crisp(sx + (left ? -gap : gap));
      if (left && lx - w < 8) { left = false; lx = crisp(sx + gap); }
      else if (!left && lx + w > W - 8) { left = true; lx = crisp(sx - gap); }
      const box = { x: left ? lx - w - 4 : lx - 4, y: sy - 10, w: w + 8, h: 20 };
      let clash = false; for (const p of placed) { if (box.x < p.x + p.w && box.x + box.w > p.x && box.y < p.y + p.h && box.y + box.h > p.y) { clash = true; break; } }
      if (clash && !emphasized) continue;
      placed.push(box);
      ctx.globalAlpha = 0.92; ctx.fillStyle = C.bg; ctx.fillRect(box.x, box.y, box.w, box.h);
      ctx.globalAlpha = emphasized ? 1 : 0.76; ctx.fillStyle = C.fg; ctx.textAlign = left ? "right" : "left"; ctx.fillText(label, lx, sy); ctx.globalAlpha = 1;
      if (placed.length >= (W < 600 ? 4 : 28)) break;
    }
    ctx.textAlign = "start";
  }
  function loop() { if (ready) { tick(); updateCamGoal(); stepCam(); draw(); } raf = requestAnimationFrame(loop); }
  function pick(px, py) { let best = null, bd = Infinity; for (const n of nodes) { const sx = W / 2 + cam.x + n.x * cam.s, sy = H / 2 + cam.y + n.y * cam.s, dx = sx - px, dy = sy - py, dd = dx * dx + dy * dy, emphasized = n === selected || n === cur, rr = rad(n) * (emphasized ? 1.15 : 1) + 10; if (dd < rr * rr && dd < bd) { bd = dd; best = n; } } return best; }
  function syncRecenter() { gdRecenter.hidden = !userCam; }
  function renderRelations(list, group, label, ids) {
    const related = [...ids].map((i) => nodes[i]).filter(Boolean).sort((a, b) => a.t.localeCompare(b.t));
    group.hidden = related.length === 0;
    group.firstElementChild.textContent = label + " (" + related.length + ")";
    list.replaceChildren();
    for (const n of related) {
      const li = document.createElement("li"), button = document.createElement("button");
      button.type = "button"; button.textContent = n.t; button.addEventListener("click", () => applySelection(n));
      li.appendChild(button); list.appendChild(li);
    }
  }
  function refitAfterLayout(instant = false) {
    requestAnimationFrame(() => {
      if (modal.hidden) return;
      resize(); fit();
      if (!userCam) {
        updateCamGoal();
        if (instant) { cam.x = fitGoal.x; cam.y = fitGoal.y; cam.s = fitGoal.s; }
      }
    });
  }
  function renderDetail() {
    const f = selected;
    stage.classList.toggle("has-detail", !!f);
    if (!f) { detail.hidden = true; return; }
    detail.hidden = false;
    gdTitle.textContent = f.t; gdDesc.textContent = f.d || ""; gdDesc.hidden = !f.d;
    gdMeta.textContent = f.id === CURRENT ? "You are here" : "";
    gdMeta.hidden = f.id !== CURRENT;
    gdOpen.href = PREFIX + f.id + (f.id !== CURRENT ? "?from=" + encodeURIComponent(CURRENT) : "");
    renderRelations(gdLinks, gdOutGroup, "Links", f.out);
    renderRelations(gdBacklinks, gdInGroup, "Backlinks", f.inc);
    syncRecenter();
    gdRecenter.onclick = () => { userCam = false; fit(); syncRecenter(); updateCamGoal(); };
  }
  function applySelection(n) {
    const railChanged = !!selected !== !!n;
    selected = n || null; hover = null; renderDetail();
    if (railChanged) refitAfterLayout();
  }
  function select(n) { if (n && n !== selected) applySelection(n); }
  function close() { modal.hidden = true; modal.setAttribute("aria-hidden", "true"); document.body.classList.remove("graph-open-body"); cancelAnimationFrame(raf); raf = 0; hover = null; selected = null; returnFocus?.focus(); }
  function openFocused(id) {
    modal.hidden = false; modal.setAttribute("aria-hidden", "false"); document.body.classList.add("graph-open-body");
    load(); userCam = false; hover = null; selected = nodes.find((n) => n.id === id) || cur || null; renderDetail();
    refitAfterLayout(true); if (!raf) loop(); closeBtn.focus();
  }
  openers.forEach((b) => b.addEventListener("click", (e) => { e.preventDefault(); returnFocus = b; openFocused(CURRENT); }));
  closeBtn.addEventListener("click", close);
  backBox.addEventListener("change", () => { showBacklinks = backBox.checked; saveSettings(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !modal.hidden) close(); });
  addEventListener("resize", () => { if (!modal.hidden) refitAfterLayout(); });
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => { if (!modal.hidden) refitAfterLayout(); }).observe(canvas);
  canvas.addEventListener("pointerdown", (e) => { const r = canvas.getBoundingClientRect(); moved = false; const n = pick(e.clientX - r.left, e.clientY - r.top); if (n) { drag = n; n.fx = n.x; n.fy = n.y; if (sim) { sim.alphaTarget(0.3); if (sim.alpha() < 0.3) sim.alpha(0.3); } } else pan = { x: e.clientX, y: e.clientY }; canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener("pointermove", (e) => {
    const r = canvas.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
    if (drag) { const w = toWorld(px, py); drag.fx = w.x; drag.fy = w.y; moved = true; return; }
    if (pan) { cam.x += e.clientX - pan.x; cam.y += e.clientY - pan.y; pan = { x: e.clientX, y: e.clientY }; moved = true; userCam = true; syncRecenter(); camGoal = null; return; }
    const n = pick(px, py); if (n !== hover) hover = n; canvas.style.cursor = n ? "pointer" : "grab";
  });
  canvas.addEventListener("pointerup", () => {
    if (drag) { if (!moved) select(drag); drag.fx = null; drag.fy = null; if (sim) sim.alphaTarget(0); drag = null; }
    else if (pan) { if (!moved) applySelection(null); pan = null; }
  });
  canvas.addEventListener("pointerleave", () => { hover = null; });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top, before = toWorld(px, py);
    userCam = true; syncRecenter(); camGoal = null;
    cam.s = Math.max(0.3, Math.min(3, cam.s * Math.exp(-e.deltaY * 0.001)));
    cam.x = px - W / 2 - before.x * cam.s; cam.y = py - H / 2 - before.y * cam.s;
  }, { passive: false });
  // arrived via the graph (?from=...)? offer a way back to where we came from
  (function () {
    const from = new URLSearchParams(location.search).get("from");
    if (from == null) return; // a "from" param means we arrived by clicking a node in the graph
    const a = document.createElement("a");
    a.className = "back-chip"; a.href = PREFIX + from; a.textContent = "← Back to graph";
    a.addEventListener("click", (ev) => { ev.preventDefault(); openFocused(from); });
    document.body.appendChild(a);
  })();
})();
(() => {
  // Accessible language switcher dropdown
  const wrap = document.querySelector("[data-langswitch]");
  if (!wrap) return;
  const btn = wrap.querySelector(".langswitch-btn");
  const menu = wrap.querySelector(".langswitch-menu");
  const items = [...wrap.querySelectorAll(".langswitch-item")];
  if (!btn || !menu || !items.length) return;
  const isOpen = () => !menu.hidden;
  const open = (focusIdx) => {
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    if (focusIdx != null) items[(focusIdx + items.length) % items.length]?.focus();
  };
  const close = (returnFocus = false) => {
    if (!isOpen()) return;
    menu.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    if (returnFocus) btn.focus();
  };
  btn.addEventListener("click", (e) => { e.preventDefault(); isOpen() ? close() : open(); });
  btn.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (isOpen()) close(true);
      else {
        const curIdx = items.findIndex((el) => el.getAttribute("aria-current") === "true");
        open(curIdx >= 0 ? curIdx : 0);
      }
    } else if (e.key === "ArrowDown") { e.preventDefault(); open(0); }
    else if (e.key === "ArrowUp") { e.preventDefault(); open(items.length - 1); }
    else if (e.key === "Escape" && isOpen()) { e.preventDefault(); close(true); }
  });
  menu.addEventListener("keydown", (e) => {
    const idx = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); items[(idx + 1 + items.length) % items.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); items[(idx - 1 + items.length) % items.length]?.focus(); }
    else if (e.key === "Home") { e.preventDefault(); items[0]?.focus(); }
    else if (e.key === "End") { e.preventDefault(); items[items.length - 1]?.focus(); }
    else if (e.key === "Escape") { e.preventDefault(); close(true); }
    else if (e.key === "Enter" || e.key === " ") {
      const item = items[idx];
      if (!item) return;
      e.preventDefault();
      if (item.getAttribute("aria-current") === "true") close(true);
      else item.click();
    } else if (e.key === "Tab") close();
  });
  document.addEventListener("click", (e) => { if (isOpen() && !wrap.contains(e.target)) close(); });
})();
(() => {
  // Inline site search. Each hit deep-links to the heading that best matches the query.
  const PREFIX = ${JSON.stringify(prefix)}, CURRENT = ${JSON.stringify(outRel)}, SEARCH_OPTS = ${JSON.stringify(SEARCH_OPTS)};
  const box = document.querySelector(".docsearch");
  if (!box) return;
  const input = box.querySelector(".ds-input"), results = box.querySelector(".ds-results");
  const openers = document.querySelectorAll(".search-open");
  let mini = null, loading = null, hop = {}, active = -1, hitEls = [];
  const esc = (s) => (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  function computeHop() {
    try {
      const el = document.querySelector("script.site-graph-data"); const g = el ? JSON.parse(el.textContent) : null; if (!g) return;
      const adj = {}; g.nodes.forEach((n) => adj[n.id] = []);
      g.links.forEach((l) => { if (adj[l.s] && adj[l.t]) { adj[l.s].push(l.t); adj[l.t].push(l.s); } });
      const q = [CURRENT]; hop[CURRENT] = 0;
      while (q.length) { const u = q.shift(); (adj[u] || []).forEach((v) => { if (hop[v] == null) { hop[v] = hop[u] + 1; q.push(v); } }); }
    } catch (e) {}
  }
  function show(html) {
    results.innerHTML = html; results.hidden = false; input.setAttribute("aria-expanded", "true");
    active = -1; hitEls = [...results.querySelectorAll(".ds-hit")];
    hitEls.forEach((el, i) => el.addEventListener("pointermove", () => activate(i)));
  }
  function hide() { results.hidden = true; input.setAttribute("aria-expanded", "false"); input.removeAttribute("aria-activedescendant"); active = -1; hitEls = []; }
  function activate(i) {
    if (!hitEls.length) return;
    active = (i + hitEls.length) % hitEls.length;
    hitEls.forEach((el, n) => el.setAttribute("aria-selected", n === active ? "true" : "false"));
    input.setAttribute("aria-activedescendant", hitEls[active].id);
    hitEls[active].scrollIntoView({ block: "nearest" });
  }
  function ensure(silent = false) {
    if (mini) return Promise.resolve();
    if (!loading) {
      loading = (async () => {
        computeHop();
        try {
          const text = await (await fetch(PREFIX + "search-index.json")).text();
          const MS = window.MiniSearch;
          if (text.trimStart().startsWith("[")) {
            mini = new MS(SEARCH_OPTS);
            mini.addAll(JSON.parse(text));
          } else {
            mini = MS.loadJSON(text, SEARCH_OPTS);
          }
        } catch (e) {
          loading = null;
          if (!silent) show('<div class="ds-empty">Search works on the published site.</div>');
        }
      })();
    }
    return loading;
  }
  // pick the heading that shares the most query terms - that is the section to jump to
  function bestHeading(r, terms) {
    if (!r.h || !r.h.length || !terms.length) return null;
    let best = null, bestN = 0;
    r.h.forEach((hd) => { const lt = (hd.t || "").toLowerCase(); let n = 0; terms.forEach((t) => { if (t && lt.indexOf(t) >= 0) n++; }); if (n > bestN) { bestN = n; best = hd; } });
    return bestN > 0 ? best : null;
  }
  function snippet(r, terms) {
    const text = (r.x || r.d || "").replace(/\\s+/g, " ").trim();
    if (!text) return "";
    const lower = text.toLowerCase();
    let at = -1;
    terms.forEach((term) => { const i = lower.indexOf(term); if (i >= 0 && (at < 0 || i < at)) at = i; });
    if (at < 0) return text.length > 150 ? text.slice(0, 147).replace(/\\s+\\S*$/, "") + "…" : text;
    let start = Math.max(0, at - 55), end = Math.min(text.length, at + 115);
    if (start) start = text.indexOf(" ", start) + 1;
    if (end < text.length) { const space = text.lastIndexOf(" ", end); if (space > start) end = space; }
    return (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
  }
  function run(q) {
    q = (q || "").trim();
    if (!mini || !q) { results.innerHTML = ""; hide(); return; }
    const terms = q.toLowerCase().split(/\\s+/).filter(Boolean);
    let r = mini.search(q);
    if (!r.length && terms.length > 1) r = mini.search(q, { combineWith: "OR" });
    r.forEach((x) => { const h = hop[x.id]; x._rank = x.score - (h != null ? Math.min(h, 6) * x.score * 0.04 : 0); }); // relevance dominates; nearer pages edge ahead
    r.sort((a, b) => b._rank - a._rank);
    const hits = r.slice(0, 10);
    if (!hits.length) { show('<div class="ds-empty">No matches for “' + esc(q) + '”. Try fewer or more general words.</div>'); return; }
    show(hits.map((x, i) => {
      const hd = bestHeading(x, terms);
      const href = PREFIX + esc(x.id) + (hd ? "#" + esc(hd.a) : "");
      return '<a class="ds-hit" id="docsearch-hit-' + i + '" data-hit-index="' + i + '" role="option" aria-selected="false" href="' + href + '"><span class="ds-top"><strong>' + esc(x.t) + "</strong>"
        + (x.s ? '<span class="ds-sec">' + esc(x.s) + "</span>" : "") + "</span>"
        + (hd ? '<span class="ds-where">→ ' + esc(hd.t) + "</span>" : "")
        + '<span class="ds-desc">' + esc(snippet(x, terms)) + "</span>"
        + "</a>";
    }).join(""));
  }
  function openPanel() { box.hidden = false; input.focus(); ensure().then(() => { if (input.value.trim()) run(input.value); }); }
  function closePanel() { box.hidden = true; hide(); }
  openers.forEach((b) => {
    b.addEventListener("click", (e) => { e.preventDefault(); box.hidden ? openPanel() : closePanel(); });
    b.addEventListener("pointerenter", () => ensure(true), { once: true });
    b.addEventListener("focus", () => ensure(true), { once: true });
  });
  if (location.protocol === "http:" || location.protocol === "https:") {
    const warm = () => ensure(true);
    if (typeof requestIdleCallback === "function") requestIdleCallback(warm, { timeout: 2000 });
    else setTimeout(warm, 800);
  }
  input.addEventListener("input", () => { if (mini) run(input.value); else ensure().then(() => run(input.value)); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { closePanel(); return; }
    if (e.key === "ArrowDown" && hitEls.length) { e.preventDefault(); activate(active + 1); }
    if (e.key === "ArrowUp" && hitEls.length) { e.preventDefault(); activate(active < 0 ? hitEls.length - 1 : active - 1); }
    if (e.key === "Enter" && active >= 0 && hitEls[active]) { e.preventDefault(); hitEls[active].click(); }
  });
  document.addEventListener("click", (e) => { if (box.hidden || box.contains(e.target) || (e.target.closest && e.target.closest(".search-open"))) return; closePanel(); });
  document.addEventListener("keydown", (e) => {
    const t = e.target, tag = t && t.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || (t && t.isContentEditable)) return;
    if (e.key === "/" || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k")) { e.preventDefault(); openPanel(); }
  });
})();
(() => {
  // arriving at #section (e.g. via a search hit): briefly flash that heading so it is easy to spot
  function flash() {
    const raw = location.hash.slice(1); if (!raw) return;
    let el = null; try { el = document.getElementById(decodeURIComponent(raw)); } catch (e) {}
    if (!el) return;
    el.classList.remove("section-flash"); void el.offsetWidth; el.classList.add("section-flash");
    setTimeout(() => el.classList.remove("section-flash"), 1900);
  }
  addEventListener("hashchange", flash);
  if (location.hash) setTimeout(flash, 90);
})();
(() => {
  const sb = document.getElementById("sidebar"), btn = document.querySelector(".sb-toggle"), back = document.querySelector(".sb-backdrop");
  if (!sb || !btn) return;
  const root = document.documentElement, KEY = "f2w.sidebar", wide = () => matchMedia("(min-width: 1200px)").matches;
  const set = (open) => { root.classList.toggle("sb-open", open); btn.setAttribute("aria-expanded", String(open)); if (wide()) try { localStorage.setItem(KEY, open ? "open" : "closed"); } catch (e) {} };
  btn.setAttribute("aria-expanded", String(root.classList.contains("sb-open")));
  btn.onclick = () => set(!root.classList.contains("sb-open"));
  back.onclick = () => set(false);
  addEventListener("keydown", (e) => { if (e.key === "Escape" && !wide() && root.classList.contains("sb-open")) set(false); });
  for (const t of sb.querySelectorAll(".sb-twist, .sb-head")) t.onclick = () => { const open = (t.closest(".sb-row") || t).nextElementSibling.classList.toggle("open"); t.setAttribute("aria-expanded", String(open)); };
  addEventListener("pagehide", () => { try { sessionStorage.setItem("f2w.sb", JSON.stringify({ top: sb.scrollTop, closed: [...sb.querySelectorAll('.sb-head[aria-expanded="false"]')].map((h) => h.textContent) })); } catch (e) {} });
})();
(() => {
  // Right-side "On this page" scroll spy: highlight the heading currently in view.
  const nav = document.querySelector(".on-this-page");
  if (!nav) return;
  const items = [...nav.querySelectorAll('a[href^="#"]')]
    .map((a) => ({ a, el: document.getElementById(a.getAttribute("href").slice(1)) }))
    .filter((x) => x.el);
  if (!items.length) return;
  let current = null, pending = false;
  const setActive = (id) => {
    if (id === current) return;
    current = id;
    for (const { a, el } of items) {
      const on = el.id === id;
      a.classList.toggle("active", on);
      if (on) a.setAttribute("aria-current", "location");
      else a.removeAttribute("aria-current");
    }
  };
  const update = () => {
    pending = false;
    const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
    if (atBottom && items[0].el.getBoundingClientRect().top < window.innerHeight) {
      setActive(items[items.length - 1].el.id);
      return;
    }
    let active = items[0].el.id;
    for (const { el } of items) {
      if (el.getBoundingClientRect().top <= 120) active = el.id;
      else break;
    }
    setActive(active);
  };
  const schedule = () => { if (!pending) { pending = true; requestAnimationFrame(update); } };
  if (typeof IntersectionObserver !== "undefined") {
    const io = new IntersectionObserver(schedule, { rootMargin: "0px 0px -75% 0px" });
    for (const { el } of items) io.observe(el);
  }
  addEventListener("scroll", schedule, { passive: true });
  addEventListener("resize", schedule, { passive: true });
  addEventListener("hashchange", schedule);
  update();
})();
</script>`;
  return `<!DOCTYPE html>
<html lang="${esc(lang || "en")}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${esc(title)}</title>
    <meta name="description" content="${esc(tagline)}" />
    <link rel="alternate" type="text/markdown" href="${esc(twin)}" />
    ${canon}${hreflang || ""}${tc}${mani}${icon}<meta property="og:type" content="website" />
    <meta property="og:title" content="${esc(title)}" />
    <meta property="og:description" content="${esc(tagline)}" />
    ${ogTags}${jsonLd ? `<script type="application/ld+json">${jsonLd.replace(/</g, "\\u003c")}</script>\n    ` : ""}<style>
${css}
    </style>${sidebar ? `
    <script>try{if(matchMedia("(min-width: 1200px)").matches&&localStorage.getItem("f2w.sidebar")!=="closed")document.documentElement.classList.add("sb-open")}catch(e){}</script>` : ""}
  </head>
  <body${onThisPage ? ' class="has-otp"' : ""}>
    ${sidebar ? `<button type="button" class="ds-toggle sb-toggle" aria-label="Pages" title="Pages" aria-controls="sidebar" aria-expanded="false"><svg width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><line x1="2" y1="4" x2="14" y2="4"/><line x1="2" y1="8" x2="14" y2="8"/><line x1="2" y1="12" x2="14" y2="12"/></svg></button><div class="sb-backdrop"></div>${sidebar}` : ""}
    ${onThisPage ? `<div class="page-layout">
      <main class="wrap">
        ${topRight}${home}${heroLogo}${body}${localGraph}${commentsHtml}${meta}
      </main>
      ${onThisPage}
    </div>` : `<main class="wrap">
      ${topRight}${home}${heroLogo}${body}${localGraph}${commentsHtml}${meta}
    </main>`}
    ${searchPanel}
    ${graphModal}
    <script src="${prefix}d3-force.js"></script>
    <script src="${prefix}minisearch.min.js"></script>
    ${script}${hasMermaid ? mermaidScript(prefix) : ""}
  </body>
</html>
`;
}

// Sidebar: the home page is the table of contents. Its H2 headings are sections, the list
// links under each heading are items (indentation nests them), a page is placed once, and
// pages the home never lists are grouped by folder at the end. A sidebar.json beside the
// home page replaces the whole tree: [{ title, items: [{ title?, path, children? }] }].
function listLinksOf(pg, byMd) {
  const out = [];
  let section = "", inFence = false;
  for (const raw of pg.src.split(/\r?\n/)) {
    if (/^\s*```/.test(raw)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const h = raw.match(/^##\s+(.+?)\s*#*\s*$/);
    if (h) { section = h[1]; continue; }
    const m = raw.match(/^(\s*)(?:[-*+]|\d+[.)])\s+\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/);
    if (!m) continue;
    const href = m[3].split("#")[0];
    if (!isLocal(href) || !isPageLink(href)) continue;
    const target = relAsset(pg.mdRel, href);
    const page = target && byMd.get(posix.normalize(target));
    if (!page) continue;
    out.push({ section, title: m[2].replace(/\*\*/g, ""), page, level: Math.floor(m[1].replace(/\t/g, "  ").length / 2) });
  }
  return out;
}
async function buildSidebarTree(root, pages) {
  const home = pages.find((p) => p.isIndex) || pages[0];
  const byMd = new Map(pages.map((p) => [p.mdRel, p]));
  const placed = new Set([home.outRel]);
  const item = (title, page) => ({ title: title || page.title, outRel: page.outRel, children: [], awaiting: flagged(page.review) });
  const explicit = join(root, posix.dirname(home.mdRel), "sidebar.json");
  if (existsSync(explicit)) {
    const conv = (entries) => (entries || []).map((e) => {
      const t = byMd.get(posix.normalize(e.path || ""));
      if (!t) { diag.report({ code: "sidebar-entry", severity: "error", file: posix.join(posix.dirname(home.mdRel), "sidebar.json"), message: `"${e.path}" is not a page of the site`, fix: { description: "link the page from the site, or fix the path" } }); return null; }
      const it = item(e.title, t); it.children = conv(e.children); return it;
    }).filter(Boolean);
    return JSON.parse(await readText(explicit)).map((sec) => ({ title: sec.title || "", items: conv(sec.items) }));
  }
  const nest = (links, maxDepth) => {
    const roots = [], stack = [];
    for (const l of links) {
      if (placed.has(l.page.outRel)) continue;
      placed.add(l.page.outRel);
      const it = item(l.title, l.page);
      while (stack.length && stack[stack.length - 1].level >= l.level) stack.pop();
      if (stack.length && stack.length < maxDepth) stack[stack.length - 1].item.children.push(it); else roots.push(it);
      stack.push({ level: l.level, item: it });
    }
    return roots;
  };
  const sections = [];
  for (const l of listLinksOf(home, byMd)) {
    let sec = sections[sections.length - 1];
    if (!sec || sec.title !== l.section) { sec = { title: l.section, links: [] }; sections.push(sec); }
    sec.links.push(l);
  }
  const tree = sections.map((sec) => ({ title: sec.title, items: nest(sec.links, 3) }));
  // A page listed by the home can list further pages of its own; those nest under it.
  const deepen = (items, depth) => {
    for (const it of items) {
      if (depth >= 3) continue;
      const pg = pages.find((p) => p.outRel === it.outRel);
      it.children.push(...nest(listLinksOf(pg, byMd), 1));
      deepen(it.children, depth + 1);
    }
  };
  for (const sec of tree) deepen(sec.items, 1);
  const groups = new Map();
  for (const pg of pages) {
    if (placed.has(pg.outRel)) continue;
    const label = topLevelSection(pg.outRel);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(item("", pg));
  }
  for (const [title, items] of groups) tree.push({ title, items });
  return tree;
}
function sidebarHtml(tree, pg, siteTitle) {
  const prefix = "../".repeat(pg.depth);
  const isCur = (it) => it.outRel === pg.outRel;
  const fold = (open, inner) => `<div class="sb-fold${open ? " open" : ""}">${inner}</div>`;
  const contains = (it) => isCur(it) || it.children.some(contains);
  const li = (it) => {
    const open = it.children.length > 0 && contains(it);
    const twist = it.children.length ? `<button type="button" class="sb-twist" aria-expanded="${open}" aria-label="Toggle ${esc(it.title)}"></button>` : "";
    const kids = it.children.length ? fold(open, `<ul class="sb-children">${it.children.map(li).join("")}</ul>`) : "";
    const dot = it.awaiting ? '<span class="review-dot" title="Awaiting review"></span><span class="sr-only"> (awaiting review)</span>' : "";
    return `<li><div class="sb-row"><a href="${esc(prefix + it.outRel)}"${isCur(it) ? ' aria-current="page"' : ""}>${esc(it.title)}${dot}</a>${twist}</div>${kids}</li>`;
  };
  const sections = tree.map((sec) => {
    const list = `<ul class="sb-list">${sec.items.map(li).join("")}</ul>`;
    return sec.title ? `<section class="sb-section"><button type="button" class="sb-head" aria-expanded="true">${esc(sec.title)}</button>${fold(true, list)}</section>` : list;
  }).join("");
  // The restore runs inline, straight after the rail, so its scroll position and collapsed sections
  // are back before the first paint of the next page rather than jumping once the page script runs.
  const restore = `<script>(()=>{try{const sb=document.getElementById("sidebar"),s=JSON.parse(sessionStorage.getItem("f2w.sb")||"{}");for(const h of sb.querySelectorAll(".sb-head"))if((s.closed||[]).includes(h.textContent)){h.setAttribute("aria-expanded","false");h.nextElementSibling.classList.remove("open")}sb.scrollTop=s.top||0;sb.querySelector('[aria-current="page"]')?.scrollIntoView({block:"nearest"})}catch(e){}})()</script>`;
  const homeDot = tree.homeAwaiting ? '<span class="review-dot" title="Awaiting review"></span><span class="sr-only"> (awaiting review)</span>' : "";
  return `<nav class="sidebar" id="sidebar" aria-label="Pages"><a class="sb-home" href="${esc(prefix + "index.html")}"${pg.isIndex ? ' aria-current="page"' : ""}>${esc(siteTitle)}${homeDot}</a>${sections}</nav>${restore}`;
}

function detectReadme(root) {
  return ["README.md", "readme.md", "Readme.md"].find((f) => existsSync(join(root, f))) ?? "README.md";
}

async function build(root, { serve = false } = {}) {
  diag = createDiagnostics();
  const theme = await readText(themePath);
  const git = await gitInfo(root);
  const manifest = await loadManifest(root);
  const ext = manifest?.readme_site || {};
  plantumlTheme = plantumlColours(theme, manifest, ext);
  plantumlPending.clear();
  plantumlId = 0;
  // --- i18n: page.md is the default locale; page.<locale>.md is a translation twin.
  // Configure via manifest.readme_site.i18n = { defaultLocale, locales: [{code,label}] }.
  const i18n = ext.i18n || {};
  const defaultLocale = i18n.defaultLocale || "en-UK";
  const localeList = (Array.isArray(i18n.locales) && i18n.locales.length)
    ? i18n.locales
    : [{ code: defaultLocale, label: "English" }];
  const altLocales = localeList.map((l) => l?.code).filter((c) => c && c !== defaultLocale);
  const altRe = altLocales.length
    ? new RegExp(`\\.(${altLocales.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\.md$`, "i")
    : null;
  const localeByLower = new Map(localeList.filter((l) => l?.code).map((l) => [l.code.toLowerCase(), l.code]));
  const stringsFor = (code) => reviewStrings(code, i18n.strings, defaultLocale);
  const localeLabels = Object.fromEntries(localeList.filter((l) => l?.code).map((l) => [l.code, l.label]));
  const sourceName = languageName(defaultLocale, localeLabels[defaultLocale]);
  const localeInfo = (mdRel) => {
    if (altRe) { const m = mdRel.match(altRe); if (m) return { locale: localeByLower.get(m[1].toLowerCase()) || m[1], baseRel: mdRel.replace(altRe, ".md") }; }
    return { locale: defaultLocale, baseRel: mdRel };
  };
  const cfg = { title: manifest?.name || manifest?.short_name, description: manifest?.description, logo: normalizeAssetPath(manifest ? pickIcon(manifest.icons) : null), logoDark: normalizeAssetPath(ext.logo_dark || null) };
  const base = baseUrl || ext.baseUrl?.replace(/\/$/, "") || null;
  const override = manifest ? await manifestCss(manifest, ext, root) : "";

  const queue = (seeds.length ? seeds : [detectReadme(root)]).map((s) => posix.normalize(s));
  const seen = new Set(), assets = new Set(), pages = [];
  while (queue.length) {
    const mdRel = posix.normalize(queue.shift());
    if (seen.has(mdRel)) continue;
    seen.add(mdRel);
    const abs = join(root, mdRel);
    if (!existsSync(abs)) continue; // reported by the link check, with the line that links here
    pages.push({ mdRel, ...(await renderMd(await readText(abs), mdRel, queue, seen, assets)) });
  }
  // i18n expansion: every page reachable in the default locale may have <name>.<locale>.md
  // twins sitting beside it. Pull them in even though nothing links to them, so a translated
  // page is reachable purely by existing as a twin of a discovered default-locale page.
  if (altLocales.length) {
    const have = new Set(pages.map((p) => p.mdRel));
    for (const pg of [...pages]) {
      if (localeInfo(pg.mdRel).locale !== defaultLocale) continue;
      for (const loc of altLocales) {
        const variantRel = pg.mdRel.replace(/\.md$/i, `.${loc}.md`);
        if (have.has(variantRel)) continue;
        const abs = join(root, variantRel);
        if (!existsSync(abs)) continue;
        have.add(variantRel);
        // throwaway queue/seen: a translated page's links are rewritten to .html, but we do
        // not crawl onward from it - its twins are found via this same sibling sweep.
        pages.push({ mdRel: variantRel, ...(await renderMd(await readText(abs), variantRel, [], new Set(), assets)) });
      }
    }
  }
  if (!pages.length) throw new Error("no pages - is there a README.md?");

  const allMd = markdownFiles(root, outDir);
  const isTwin = (rel) => localeInfo(rel).locale !== defaultLocale;
  checkLinks(pages, (rel) => existsSync(join(root, rel)), allMd, diag.report, isTwin);
  unlinkedFiles(allMd, seen, (rel) => !!altRe && altRe.test(rel), diag.report);
  const lintRules = await loadLintRules(manifest, lintConfigPaths, root, diag.report);
  runLintRules(pages, lintRules, diag.report);

  // Review markers are off unless --review asks for them, so a published site never shows
  // them by accident. --mark-reviewed records state in front matter and reviewed.json
  // before rendering, so pages just marked already read as reviewed when markers are on.
  const hasReviewMeta = pages.some((p) => hasReviewFrontMatter(p.fm));
  const hasReviewFile = existsSync(join(root, REVIEW_FILE));
  const trackReviews = reviewFlag || statusFlag || requireReview || hasReviewMeta || hasReviewFile;
  let reviews = trackReviews || toMark.length ? (await loadReviews(root)) ?? { version: 1, pages: {} } : null;
  const byRel = new Map(pages.map((p) => [p.mdRel, p]));
  // A translation's source page, when it is part of the site.
  const sourceOf = (p) => isTwin(p.mdRel) ? byRel.get(localeInfo(p.mdRel).baseRel) : undefined;
  const writeFm = async (p, updates) => {
    const updatedRaw = updateFrontMatter(p.raw, updates);
    await write(join(root, p.mdRel), updatedRaw);
    p.raw = updatedRaw;
    p.fm = parseFrontMatter(updatedRaw).data;
  };
  if ((toMark.length || toTranslate.length) && checkOnly) console.warn(`  --mark-reviewed and --mark-translated ignored: --check never writes`);
  else if (toMark.length || toTranslate.length) {
    reviews ??= { version: 1, pages: {} };
    const by = toMark.length ? flag("--reviewer") || (await gitOut(["-C", root, "config", "user.name"])) || process.env.USER || "unknown" : "";
    const today = new Date().toISOString().slice(0, 10);
    // Translations made from the source page as it is now. A source page named here stands for its
    // translations.
    for (const want of toTranslate) {
      const named = byRel.get(posix.normalize(want));
      const picked = want === "all" ? pages.filter((p) => sourceOf(p))
        : named && !isTwin(named.mdRel) ? pages.filter((p) => sourceOf(p) === named)
        : [named].filter((p) => p && sourceOf(p));
      if (!picked.length) console.warn(`  --mark-translated: ${want} is not a translation of a page of the site`);
      for (const p of picked) await writeFm(p, { source_hash: rememberSource(reviews, sourceOf(p).raw) });
    }
    for (const want of toMark) {
      const picked = want === "all" ? pages : [byRel.get(posix.normalize(want))].filter(Boolean);
      if (!picked.length) console.warn(`  --mark-reviewed: ${want} is not a page of the site`);
      for (const p of picked) {
        // Reviewing a translation vouches for it against the source page as it is now.
        const src = sourceOf(p);
        await writeFm(p, { reviewed_by: by, reviewed_at: today, review_hash: fingerprint(p.src), ...(src ? { source_hash: rememberSource(reviews, src.raw) } : {}) });
        mark(reviews, p.mdRel, p.raw, by, today);
      }
    }
    await saveReviews(root, reviews);
  }
  if (trackReviews || toTranslate.length) {
    const evaluated = pages.map((p) => {
      const review = reviewState(reviews, p.mdRel, p.raw);
      const src = sourceOf(p);
      const source = src ? translationState(reviews, p.raw, src.mdRel, src.raw) : undefined;
      return { mdRel: p.mdRel, review: source ? { ...review, source } : review };
    });
    if (reviewFlag || statusFlag) for (let i = 0; i < pages.length; i++) pages[i].review = evaluated[i].review;
    checkReviews(evaluated, requireReview ? "error" : "warn", formatReviewDate, diag.report);
  }

  if (!pages.some((p) => outName(p.mdRel) === "index.html")) pages[0].asIndex = true;
  const siteTitle = cfg.title || (pages.find((p) => p.asIndex || outName(p.mdRel) === "index.html") ?? pages[0]).title;

  for (const pg of pages) {
    const li = localeInfo(pg.mdRel);
    pg.locale = li.locale;
    pg.baseRel = li.baseRel;
    const baseOut = pg.asIndex ? "index.html" : outName(li.baseRel);
    pg.outRel = pg.locale === defaultLocale ? baseOut : baseOut.replace(/\.html$/i, `.${pg.locale}.html`);
    pg.isIndex = pg.outRel === "index.html";
    pg.depth = pg.outRel.split("/").length - 1;
    pg.twinRel = pg.outRel.replace(/\.html$/, ".md");
    pg.twin = posix.basename(pg.twinRel);
    pg.logo = cfg.logo ? (isExternalUrl(cfg.logo) ? cfg.logo : "../".repeat(pg.depth) + cfg.logo) : null;
    pg.logoDark = cfg.logoDark ? (isExternalUrl(cfg.logoDark) ? cfg.logoDark : "../".repeat(pg.depth) + cfg.logoDark) : null;
    if (pg.isIndex && cfg.description) pg.tagline = cfg.description;
    pg.ogFile = pg.isIndex ? "og.png" : posix.basename(pg.outRel).replace(/\.html$/, ".og.png");
    pg.makeOg = !serve && (base || pg.isIndex);
    pg.og = pg.makeOg ? (base ? `${base}/${posix.dirname(pg.outRel) === "." ? "" : posix.dirname(pg.outRel) + "/"}${pg.ogFile}` : pg.ogFile) : null;
    pg.canonical = base ? `${base}/${pg.isIndex ? "" : pg.outRel}` : null;
    pg.editUrl = git ? `${git.blob}/${pg.mdRel}` : null;
    pg.updated = git ? await commitInfo(root, pg.mdRel, git, ["-1"]) : null;
    pg.created = git ? await commitInfo(root, pg.mdRel, git, ["--reverse"]) : null;
  }

  // i18n wiring: which output file is this page in each locale, and where is each locale's home?
  const byBaseLocale = new Map(); // baseRel -> Map(locale -> outRel)
  for (const pg of pages) {
    if (!byBaseLocale.has(pg.baseRel)) byBaseLocale.set(pg.baseRel, new Map());
    byBaseLocale.get(pg.baseRel).set(pg.locale, pg.outRel);
  }
  const localeHome = {};
  for (const code of localeList.map((l) => l.code))
    localeHome[code] = code === defaultLocale ? "index.html" : (pages.find((p) => p.outRel === `index.${code}.html`)?.outRel ?? "index.html");
  const switchTarget = (pg, code) => byBaseLocale.get(pg.baseRel)?.get(code) ?? localeHome[code];
  const switcherFor = (pg) => {
    if (localeList.length < 2) return "";
    const prefix = "../".repeat(pg.depth);
    const currentLocale = localeList.find((L) => L.code === pg.locale) || localeList[0];
    const currentLabel = esc(currentLocale.label || currentLocale.code);
    const items = localeList.map((L) => {
      const out = switchTarget(pg, L.code);
      const label = esc(L.label || L.code);
      const isCurrent = L.code === pg.locale;
      return `<li role="none"><a class="langswitch-item${isCurrent ? " current" : ""}" role="menuitem" tabindex="-1" href="${esc(prefix + out)}" hreflang="${esc(L.code)}" lang="${esc(L.code)}"${isCurrent ? ' aria-current="true"' : ""}><span class="langswitch-text">${label}</span><span class="langswitch-check" aria-hidden="true">${isCurrent ? "✓" : ""}</span></a></li>`;
    }).join("");
    return `<div class="langswitch" data-langswitch><button type="button" class="langswitch-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="langswitch-menu" aria-label="Language: ${currentLabel}"><span class="langswitch-label">${currentLabel}</span><svg class="langswitch-chevron" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5 6 7.5l3-3"/></svg></button><ul class="langswitch-menu" id="langswitch-menu" role="menu" aria-label="Language" hidden>${items}</ul></div>`;
  };
  const hreflangFor = (pg) => {
    if (localeList.length < 2 || !base) return "";
    const tags = [];
    for (const L of localeList) {
      const out = byBaseLocale.get(pg.baseRel)?.get(L.code);
      if (!out) continue;
      const url = `${base}/${out === "index.html" ? "" : out}`;
      tags.push(`<link rel="alternate" hreflang="${esc(L.code)}" href="${esc(url)}" />`);
    }
    const def = byBaseLocale.get(pg.baseRel)?.get(defaultLocale);
    if (def) tags.push(`<link rel="alternate" hreflang="x-default" href="${esc(`${base}/${def === "index.html" ? "" : def}`)}" />`);
    return tags.length ? "\n    " + tags.join("\n    ") + "\n    " : "";
  };

  if (altLocales.length) {
    const manifestFile = manifest?.__path ? relative(root, manifest.__path).replace(/\\/g, "/") : "manifest.json";
    const setup = { manifestFile, manifestRaw: manifest?.__raw || "" };
    checkTranslations(pages, { ...setup, defaultLocale, locales: localeList, exists: (rel) => existsSync(join(root, rel)), localeOf: (rel) => localeInfo(rel).locale }, diag.report);
    checkSwitcher({ ...setup, defaultLocale, locales: localeList, pages, items: (pg) => localeList.filter((L) => L?.code).map((L) => ({ code: L.code, out: switchTarget(pg, L.code) })) }, diag.report);
  }

  // breadcrumb: each directory's index page is its "up one level" target, so a deep page
  // links Home > Section > Parent instead of jumping straight to the site root.
  const dirIndex = new Map(); // `${dir}|${locale}` -> { outRel, title }
  for (const pg of pages) {
    const bn = posix.basename(pg.outRel);
    if (bn === "index.html" || /^index\.[\w-]+\.html$/.test(bn))
      dirIndex.set(`${posix.dirname(pg.outRel)}|${pg.locale}`, { outRel: pg.outRel, title: pg.title });
  }
  const crumbsFor = (pg) => {
    const prefix = "../".repeat(pg.depth);
    const dir = posix.dirname(pg.outRel);
    const segs = dir === "." ? [] : dir.split("/");
    const dirs = ["."];
    for (let i = 0; i < segs.length; i++) dirs.push(segs.slice(0, i + 1).join("/"));
    const crumbs = [];
    for (const d of dirs) {
      const idx = dirIndex.get(`${d}|${pg.locale}`) ?? dirIndex.get(`${d}|${defaultLocale}`);
      if (idx && idx.outRel !== pg.outRel) crumbs.push(idx);
    }
    if (!crumbs.length) return "";
    const link = (c) => `<a href="${esc(prefix + c.outRel)}">${esc(c.title)}</a>`;
    const sep = '<span class="sep" aria-hidden="true">›</span>';
    let inner;
    if (crumbs.length <= 3) {
      // up to one middle level: show the whole trail - folding a single item is pointless
      inner = crumbs.map(link).join(sep);
    } else {
      // two or more middle levels: fold them into a "…" disclosure, keeping first + last
      const middle = crumbs.slice(1, -1);
      const menu = `<details class="crumb-more"><summary aria-label="Show ${middle.length} more level${middle.length === 1 ? "" : "s"}">…</summary><div class="crumb-menu">${middle.map(link).join("")}</div></details>`;
      inner = link(crumbs[0]) + sep + menu + sep + link(crumbs[crumbs.length - 1]);
    }
    return `<nav class="crumbs" aria-label="Breadcrumb">${inner}</nav>`;
  };

  // site-graph data (default-locale pages). Embedded in every page so the viewer works even
  // when the page is opened straight from disk (file://), where fetch() is blocked.
  const graphPages = pages.filter((p) => p.locale === defaultLocale);
  const byMdG = new Map(graphPages.map((p) => [p.mdRel, p]));
  const gnodes = graphPages.map((p) => ({ id: p.outRel, t: p.title, d: firstPara(p.src) || ogTagline(p.tagline || ""), home: !!p.isIndex }));
  const gseen = new Set(), glinks = [];
  for (const p of graphPages) for (const tgt of (p.outLinks || [])) {
    const tp = byMdG.get(posix.normalize(tgt));
    if (!tp || tp.outRel === p.outRel) continue;
    const k = `${p.outRel}|${tp.outRel}`; if (gseen.has(k)) continue; gseen.add(k);
    glinks.push({ s: p.outRel, t: tp.outRel });
  }
  const graphJson = JSON.stringify({ nodes: gnodes, links: glinks });
  await write(join(outDir, "graph.json"), graphJson);
  // Related pages remain a normal, accessible list. Explicit forward links keep their
  // authored order; backlinks fill in additional context without duplicating entries.
  for (const p of graphPages) {
    const seen = new Set([p.outRel]), related = [];
    const add = (target) => { if (!target || seen.has(target.outRel)) return; seen.add(target.outRel); related.push(target); };
    for (const target of (p.outLinks || [])) add(byMdG.get(posix.normalize(target)));
    for (const source of graphPages) if ((source.outLinks || new Set()).has(p.mdRel)) add(source);
    const groups = new Map();
    for (const target of related.slice(0, 12)) {
      const label = topLevelSection(target.outRel);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push({ id: target.outRel, title: target.title });
    }
    p.relatedPages = [...groups].map(([label, groupPages]) => ({ label, pages: groupPages }));
  }
  // search index (pre-serialized MiniSearch index so the browser loads it instantly via loadJSON)
  const searchDocs = graphPages.map((p) => ({ id: p.outRel, t: p.title, k: docHeadings(p.src), x: docText(p.src, 5000), d: firstPara(p.src) || ogTagline(p.tagline || ""), s: docSection(p.outRel), h: docHeadingsAnchored(p.src) }));
  const MiniSearch = await loadMiniSearch();
  const miniIndex = new MiniSearch(SEARCH_OPTS);
  miniIndex.addAll(searchDocs);
  await write(join(outDir, "search-index.json"), JSON.stringify(miniIndex));

  // giscus comments: opt-in via manifest.readme_site.comments; theme auto-derived from brand colours
  const commentsCfg = ext.comments && ext.comments.repo ? ext.comments : null;
  let commentsOut = null;
  if (commentsCfg) {
    // an absolute `comments.themeUrl` wins (point it at any public HTTPS + CORS file).
    const override = /^https?:\/\//.test(commentsCfg.themeUrl || "") ? commentsCfg.themeUrl : null;
    // only build the brand theme when the manifest actually carries theme colours; otherwise
    // let giscus use its own. The generated sheet @imports the shared base from the repo and
    // adds the palette - giscus fetches it cross-origin, so the host must send CORS (the dev
    // server does). Cache-bust on content so a changed theme is re-fetched.
    const hasTheme = !!(manifest && (manifest.theme_color || manifest.background_color || ext.fg || ext.dark));
    let themeUrl = "preferred_color_scheme";
    if (override) themeUrl = override;
    else if (base && hasTheme) {
      const giscusCss = giscusTheme(manifest);
      await write(join(outDir, "giscus-theme.css"), giscusCss);
      let h = 5381; for (let i = 0; i < giscusCss.length; i++) h = ((h * 33) ^ giscusCss.charCodeAt(i)) >>> 0;
      themeUrl = base + "/giscus-theme.css?v=" + h.toString(36);
    }
    commentsOut = { ...commentsCfg, themeUrl };
  }

  checkReservedPath({
    mount: manifestMount(manifest), configured: (ext.review?.mount ?? manifest?.review?.mount) != null,
    pages, redirects: readRedirectMap(manifest), normalizeSource, normalizeTarget: (t) => normalizeTarget(t, new Set(pages.map((p) => p.outRel))).targetHtml,
    base, manifestFile: manifest?.__path ? relative(root, manifest.__path).replace(/\\/g, "/") : "manifest.json", manifestRaw: manifest?.__raw || "",
  }, diag.report);

  quietNew = pages.filter((p) => p.review?.state === "new").length * 2 > pages.length;
  const sidebarTree = showSidebar ? await buildSidebarTree(root, pages.filter((p) => p.locale === defaultLocale)) : null;
  if (sidebarTree) sidebarTree.homeAwaiting = flagged(pages.find((p) => p.isIndex)?.review);
  const reviewing = pages.some((p) => p.review);
  for (const pg of pages) {
    if (reviewing) {
      // The staff review server swaps this marker for its Mark reviewed button; the hash is the
      // body the reviewer is looking at, so a page that changes meanwhile cannot be marked.
      // A translation's hook also names its source page and that page's fingerprint, so the mark
      // records which version of the source the reviewer compared it against.
      const src = pg.locale !== defaultLocale ? pages.find((p) => p.mdRel === pg.baseRel) : null;
      const srcAttrs = src ? ` lang="${encodeURIComponent(pg.locale)}" source="${encodeURIComponent(src.mdRel)}" source_hash="${fingerprint(src.raw)}"` : "";
      const markHook = reviewFlag && process.env.F2W_REVIEW_ACTIONS === "1" && needsReview(pg.review) ? `\n<!--f2w:mark file="${encodeURIComponent(pg.mdRel)}" hash="${fingerprint(pg.src)}"${srcAttrs}-->` : "";
      const S = stringsFor(pg.locale);
      pg.body = afterTitle(pg.body, (reviewFlag ? reviewBadge(pg.review, S, sourceName) : statusLine(pg.review, S)) + markHook);
      if (pg.isIndex && reviewFlag) pg.body = afterTagline(pg.body, reviewQueue(pages.filter((p) => p.locale === pg.locale), sourceName)
        + (pg.locale === defaultLocale ? translationProgress(pages, { defaultLocale, altLocales, labels: localeLabels }) : ""));
    }
    pg.jsonLd = pg.canonical ? JSON.stringify({
      "@context": "https://schema.org", "@type": pg.isIndex ? "WebSite" : "WebPage", name: pg.title,
      ...(pg.tagline ? { description: ogTagline(pg.tagline) } : {}), url: pg.canonical, inLanguage: pg.locale,
      ...(pg.og ? { image: pg.og } : {}),
      ...(pg.isIndex ? {} : { isPartOf: { "@type": "WebSite", name: siteTitle, url: `${base}/` } }),
      ...(pg.updated?.date ? { dateModified: pg.updated.date } : {}),
    }) : null;
    await write(join(outDir, pg.outRel), pageHtml({ ...pg, theme, sidebar: sidebarTree ? sidebarHtml(sidebarTree, pg, siteTitle) : "", extraCss: override, siteTitle, themeColor: manifest?.background_color, themeColorDark: ext.dark?.bg, hasManifest: !!manifest, lang: pg.locale, langSwitch: switcherFor(pg), hreflang: hreflangFor(pg), nav: crumbsFor(pg), isHome: pg.outRel === localeHome[pg.locale], graphJson, comments: commentsOut, showGeneratorAttribution, showFooterActions, showRelatedPages, showCommitInfo }));
    // Like Cloudflare's docs, each markdown twin opens by pointing an agent at the index, so one
    // that lands on a single page can still find the rest. Copy as Markdown drops this note.
    const index = base ? `${base}/llms.txt` : "../".repeat(pg.depth) + "llms.txt";
    const note = [`> Documentation index: ${index}`, "> Fetch it to find every page of this site.", ...(pg.review ? [`> Review status: ${reviewNote(pg.review, stringsFor(pg.locale))}`] : [])].join("\n");
    await write(join(outDir, pg.twinRel), note + "\n\n" + pg.src.replace(/(\]\([^)]*?)README\.md/gi, "$1index.md"));
  }
  let copied = 0;
  for (const a of assets) {
    const from = join(root, a);
    if (existsSync(from)) { await copy(from, join(outDir, a)); copied++; } // a missing one is a check finding
  }
  const copyLogo = async (logoPath) => {
    if (!logoPath || isExternalUrl(logoPath)) return;
    const clean = logoPath.split("?")[0].split("#")[0];
    const fromRoot = join(root, clean);
    const fromManifest = manifest?.__path ? join(dirname(manifest.__path), clean) : null;
    const src = existsSync(fromRoot) ? fromRoot : (fromManifest && existsSync(fromManifest) ? fromManifest : null);
    if (src) await copy(src, join(outDir, clean));
  };
  await copyLogo(cfg.logo);
  await copyLogo(cfg.logoDark);
  if (manifest) await copy(manifest.__path, join(outDir, "manifest.json"));
  for (const f of ["lexend-400.woff2", "lexend-700.woff2", "lexend-OFL.txt"])
    await copy(font(f), join(outDir, "fonts", f));
  // vendored d3-force engine (loaded via <script src> so it works from file:// too)
  await copy(join(here, "vendor", "d3-force.bundle.js"), join(outDir, "d3-force.js"));
  await copy(join(here, "vendor", "minisearch.min.js"), join(outDir, "minisearch.min.js"));
  // mermaid is heavy (~3.5MB), so it ships only when a page actually has a
  // ```mermaid fence - and each page only loads it when it needs it.
  if (pages.some((p) => p.hasMermaid))
    await copy(join(here, "vendor", "mermaid.min.js"), join(outDir, "mermaid.min.js"));

  const ogPages = pages.filter((p) => p.makeOg);
  if (ogPages.length) {
    try {
      const vars = {};
      for (const m of theme.matchAll(/--(bg|fg|accent):\s*([^;]+);/g)) vars[m[1]] ??= m[2].trim();
      if (manifest?.background_color) vars.bg = manifest.background_color;
      if (manifest?.theme_color) vars.accent = manifest.theme_color;
      if (ext.fg) vars.fg = ext.fg;
      const regular = await Bun.file(font("lexend-400.woff")).arrayBuffer();
      const bold = await Bun.file(font("lexend-700.woff")).arrayBuffer();
      for (const pg of ogPages) {
        const png = await makeOgPng({ title: pg.title, tagline: ogTagline(pg.tagline || pg.title), regular, bold, bg: vars.bg, fg: vars.fg, accent: vars.accent });
        await write(join(outDir, posix.dirname(pg.outRel), pg.ogFile), png);
      }
    } catch (e) { console.warn(`  og: skipped - ${e.message}`); }
  }

  if (base) {
    const urls = pages.map((p) => `  <url><loc>${base}/${p.isIndex ? "" : p.outRel}</loc></url>`).join("\n");
    await write(join(outDir, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
    await write(join(outDir, "robots.txt"), `User-agent: *\nAllow: /\nSitemap: ${base}/sitemap.xml\n`);
  }
  await write(join(outDir, "llms.txt"), llmsTxt(pages, { siteTitle, base, defaultLocale }));
  await write(join(outDir, "llms-full.txt"), llmsFullTxt(pages, { base, defaultLocale }));
  const builtPages = new Set(pages.map((p) => p.outRel));
  const manifestRel = manifest?.__path ? relative(root, manifest.__path).replace(/\\/g, "/") : "manifest.json";
  const redirectEntries = resolveRedirects(manifest, builtPages, diag.report, { manifestFile: manifestRel, manifestRaw: manifest?.__raw || "" });
  await emitRedirects(outDir, redirectEntries, base);
  const review = reviewing ? {
    awaiting: pages.filter((p) => needsReview(p.review)).map((p) => ({ file: p.mdRel, state: p.review.state })),
    reviewed: pages.filter((p) => p.review?.state === "reviewed").length,
  } : null;
  return { pages: pages.length, assets: copied, diagnostics: diag.list, review };
}

// mtime signature of source files - the reload trigger, polled by the client.
// Never includes the output dir: it is rewritten on every build, so watching it
// (when it sits inside the source root, e.g. docs/_site) would reload endlessly.
function sourceSig(root) {
  let s = 0;
  const r = relative(root, outDir).replace(/\\/g, "/");
  const inOut = r && r !== ".." && !r.startsWith("../") && !r.startsWith("/") ? r : null;
  try { s += statSync(themePath).mtimeMs; } catch {}
  try { if (manifestArg) s += statSync(resolve(root, manifestArg)).mtimeMs; } catch {}
  for (const p of lintConfigPaths) { try { s += statSync(resolveLintConfigPath(p, root)).mtimeMs; } catch {} }
  try {
    for (const f of readdirSync(root, { recursive: true })) {
      if (typeof f !== "string") continue;
      const nf = f.replace(/\\/g, "/");
      if (inOut && (nf === inOut || nf.startsWith(inOut + "/"))) continue;
      if (/\.(md|json|css|png|jpe?g|svg)$/i.test(f) && !/(^|[\\/])(node_modules|\.git)([\\/]|$)/.test(f)) {
        try { s += statSync(join(root, f)).mtimeMs; } catch {}
      }
    }
  } catch {}
  return Math.round(s);
}

if (argv.includes("--review-server")) {
  const { runFromCli } = await import("./review-server.ts");
  await runFromCli({ dir: resolve(target), port, argv });
} else {
const root = await resolveRoot();

if (argv.includes("--serve")) {
  let building = false, builtSig = null;
  // rebuild only when the source signature actually changes - not on every request
  const ensureFresh = async () => {
    if (building) return;
    const sig = sourceSig(root);
    if (sig === builtSig) return;
    building = true;
    try { const r = await build(root, { serve: true }); builtSig = sig; if (r.diagnostics.length) console.warn(formatPretty(r.diagnostics)); }
    catch (e) { console.warn(`build: ${e.message}`); }
    finally { building = false; }
  };
  await ensureFresh();
  const reload = `<script>let v=null;setInterval(async()=>{const n=await(await fetch("/__v")).text();if(v===null)v=n;else if(n!==v)location.reload()},400)</script>`;
  const server = Bun.serve({
    port,
    async fetch(req) {
      const p = decodeURIComponent(new URL(req.url).pathname);
      if (p === "/__v") return new Response(String(sourceSig(root)));
      const rel = p === "/" || p.endsWith("/") ? p.replace(/^\//, "") + "index.html" : p.replace(/^\//, "");
      const isHtml = rel.endsWith(".html");
      if (isHtml) await ensureFresh();
      const file = Bun.file(join(outDir, rel));
      if (!(await file.exists())) return new Response("not found", { status: 404 });
      // CORS on every response: giscus fetches giscus-theme.css cross-origin from
      // giscus.app and needs Access-Control-Allow-Origin, else it silently falls back
      // to its default theme. (Production hosting must send this header too.)
      const cors = { "access-control-allow-origin": "*" };
      if (isHtml) return new Response((await file.text()).replace("</body>", reload + "</body>"), { headers: { "content-type": "text/html", ...cors } });
      return new Response(file, { headers: cors });
    },
  });
  console.log(`live preview: ${server.url} (edit any file, the page reloads)`);
} else if (checkOnly) {
  let r;
  try { r = await build(root, { serve: true }); } finally { rmSync(outDir, { recursive: true, force: true }); }
  const review = r.review ? { review: r.review } : {};
  if (checkJson) console.log(formatJson(r.diagnostics, review));
  else {
    console.log(formatPretty(r.diagnostics));
    if (r.review) console.log(`review: ${r.review.awaiting.length} awaiting, ${r.review.reviewed} reviewed (${REVIEW_FILE})`);
  }
  process.exit(summarize(r.diagnostics).errors ? 1 : 0);
} else {
  const r = await build(root);
  if (r.diagnostics.length) console.warn(formatPretty(r.diagnostics));
  if (r.review) console.log(`review: ${r.review.awaiting.length} awaiting, ${r.review.reviewed} reviewed (${REVIEW_FILE})`);
  console.log(`done: ${outDir} (${r.pages} pages, ${r.assets} assets)`);
}
}
