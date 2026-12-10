// Translation checks for `--check`: twins (page.<locale>.md beside page.md) that are missing,
// out of date, shaped differently from their source, still in the source language, or linking
// back to source-language pages when a translated page exists. Each finding names the twin file,
// so a translator or an agent can act on it without opening the site.
import { posix } from "node:path";
import { locate, type createDiagnostics } from "./check.ts";
import { parseFrontMatter } from "./frontmatter.ts";
import { fingerprint } from "./review.ts";
import { languageName } from "./review-core.ts";

type Report = ReturnType<typeof createDiagnostics>["report"];
type Ref = { href: string; target: string | null; kind: "page" | "asset" | "anchor" };
export type Locale = { code: string; label?: string };
export type I18nPage = { mdRel: string; raw: string; refs: Ref[]; locale: string; baseRel: string; title?: string };

export const twinPath = (rel: string, code: string) => rel.replace(/\.md$/i, `.${code}.md`);
const lang = (code: string) => code.split("-")[0].toLowerCase();

// --- structure: what a faithful translation keeps, whatever the words.
export type Structure = { h2: number; h3: number; images: number; tables: number; code: number; links: number };
const STRUCTURE_LABELS: Record<keyof Structure, string> = { h2: "H2 heading", h3: "H3 heading", images: "image", tables: "table", code: "code block", links: "link" };
const count = (n: number, k: keyof Structure) => `${n} ${STRUCTURE_LABELS[k]}${n === 1 ? "" : "s"}`;

export function structureOf(raw: string): Structure {
  const s: Structure = { h2: 0, h3: 0, images: 0, tables: 0, code: 0, links: 0 };
  let fence: string | null = null;
  for (const line of parseFrontMatter(raw).body.split(/\r?\n/)) {
    const f = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (f) {
      if (!fence) { fence = f[1]; s.code++; }
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    if (/^\s{0,3}##\s+\S/.test(line) && !/^\s{0,3}###/.test(line)) s.h2++;
    if (/^\s{0,3}###\s+\S/.test(line) && !/^\s{0,3}####/.test(line)) s.h3++;
    // A table's delimiter row (| --- | :-: |) marks exactly one table.
    if (line.includes("|") && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line)) s.tables++;
    const text = line.replace(/`[^`]*`/g, "");
    s.images += (text.match(/!\[[^\]]*\]\([^)]*\)/g) || []).length + (text.match(/<img\b/gi) || []).length;
    s.links += (text.match(/(?<!!)\[[^\]]*\]\([^)]*\)/g) || []).length;
  }
  return s;
}

// --- language: the share of common function words (stopwords) that belong to the source
// language rather than the twin's. Code, link targets, HTML and URLs are left out, so a page full
// of commands or product names is judged on its sentences. Only languages listed here are judged.
const WORDS: Record<string, string[]> = {
  en: "the and of to a an that this with for on are be it you your from by as at or not can will which when what how if there their they has have been more than then these those also only into about would should could each other all any some its our us after before while where who do does".split(" "),
  nl: "de het een en van dat op te zijn voor met niet aan er maar om ook als bij nog naar kan dan worden wordt je jouw jij uw u deze dit wat hoe wanneer waar welke geen meer heeft hebben zo alle tot uit onder zelf moet kunnen mag ze hun haar hier daar omdat zoals wordt welk wie".split(" "),
};
// Words that are common in both lists (in, is, was, over...) say nothing about which one a page is in.
const STOP: Record<string, Set<string>> = Object.fromEntries(Object.entries(WORDS).map(([k, v]) => [k, new Set(v)]));

export function proseWords(raw: string) {
  const body = parseFrontMatter(raw).body
    .replace(/^\s{0,3}(`{3,}|~{3,})[\s\S]*?^\s{0,3}\1[^\n]*$/gm, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/\]\([^)]*\)/g, "] ")
    .replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/\S+/g, " ");
  return body.toLowerCase().match(/[\p{L}']+/gu) || [];
}

// { source, target }: how many of the page's words are stopwords of each language.
export function languageShare(raw: string, sourceLang: string, targetLang: string) {
  const a = STOP[sourceLang], b = STOP[targetLang];
  if (!a || !b || sourceLang === targetLang) return null;
  let source = 0, target = 0;
  for (const w of proseWords(raw)) {
    const inA = a.has(w), inB = b.has(w);
    if (inA && !inB) source++;
    else if (inB && !inA) target++;
  }
  return { source, target };
}

export type I18nSetup = {
  defaultLocale: string;
  locales: Locale[];
  manifestFile: string;
  manifestRaw: string;
  exists: (rel: string) => boolean;
  localeOf: (rel: string) => string;
};

export function checkTranslations(pages: I18nPage[], setup: I18nSetup, report: Report) {
  const { defaultLocale, locales } = setup;
  const alt = locales.map((l) => l.code).filter((c) => c && c !== defaultLocale);
  if (!alt.length) return;
  const byRel = new Map(pages.map((p) => [p.mdRel, p]));
  const sources = pages.filter((p) => p.locale === defaultLocale);
  const sourceName = languageName(defaultLocale, locales.find((l) => l.code === defaultLocale)?.label);
  const at = locate(setup.manifestRaw, '"i18n"');

  // f2w/i18n-missing: one line per language; the page list rides along in --json.
  for (const code of alt) {
    const missing = sources.filter((p) => !byRel.has(twinPath(p.mdRel, code))).map((p) => p.mdRel);
    if (!missing.length) continue;
    report({
      code: "i18n-missing", severity: "warn", file: setup.manifestFile, ...at,
      message: `${missing.length} of ${sources.length} pages have no ${languageName(code)} (${code}) translation`,
      fix: { description: `add ${twinPath("<page>.md", code)} beside each; --check --json lists them` },
      items: missing,
    });
  }

  for (const twin of pages) {
    if (twin.locale === defaultLocale) continue;
    const src = byRel.get(twin.baseRel);
    if (!src) continue;
    const name = languageName(twin.locale);

    // f2w/i18n-stale: the source page moved on since this translation was made from it.
    const recorded = parseFrontMatter(twin.raw).data.source_hash;
    if (recorded && recorded !== fingerprint(src.raw)) {
      report({
        code: "i18n-stale", severity: "warn", file: twin.mdRel, ...locate(twin.raw, "source_hash:"),
        message: `${src.mdRel} changed since this translation was made from it`,
        fix: { description: `bring the translation up to date, then run --mark-translated ${twin.mdRel}` },
      });
    }

    // f2w/i18n-structure: same headings, images, tables, code and links as the source.
    const a = structureOf(src.raw), b = structureOf(twin.raw);
    const diffs = (Object.keys(STRUCTURE_LABELS) as (keyof Structure)[]).filter((k) => a[k] !== b[k]).map((k) => `${count(b[k], k)} here, ${a[k]} in ${src.mdRel}`);
    if (diffs.length) {
      report({
        code: "i18n-structure", severity: "warn", file: twin.mdRel,
        message: `shaped differently from the ${sourceName} page: ${diffs.join("; ")}`,
        fix: { description: "translate every section, image, table, code block and link, or drop the same ones from both" },
      });
    }

    // f2w/i18n-link: a link to a page that is missing, or to the source-language page when this
    // language has its own.
    const seen = new Map<string, number>();
    for (const r of twin.refs) {
      if (r.kind !== "page" || !r.target) continue;
      const nth = seen.get(r.href) ?? 0; seen.set(r.href, nth + 1);
      const where = locate(twin.raw, r.href.replace(/&amp;/g, "&"), nth);
      const path = r.href.split("#")[0];
      if (!setup.exists(r.target)) {
        const english = setup.localeOf(r.target) === twin.locale ? r.target.replace(new RegExp(`\\.${twin.locale.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.md$`, "i"), ".md") : null;
        const hint = english && setup.exists(english) ? `link the ${sourceName} page "${posix.relative(posix.dirname(twin.mdRel), english)}" until it is translated` : "point it at a page that exists";
        report({ code: "i18n-link", severity: "error", file: twin.mdRel, ...where, message: `"${path}" does not exist`, fix: { description: hint } });
        continue;
      }
      if (setup.localeOf(r.target) !== defaultLocale) continue;
      const own = twinPath(r.target, twin.locale);
      if (!setup.exists(own)) continue;
      const rel = posix.relative(posix.dirname(twin.mdRel), own) + (r.href.includes("#") ? r.href.slice(r.href.indexOf("#")) : "");
      report({ code: "i18n-link", severity: "error", file: twin.mdRel, ...where, message: `"${path}" is the ${sourceName} page, but it has a ${name} translation`, fix: { description: `link "${rel}"` } });
    }

    // f2w/i18n-untranslated: most of the prose still reads as the source language.
    const share = languageShare(twin.raw, lang(defaultLocale), lang(twin.locale));
    if (share && share.source + share.target >= 20 && share.source >= share.target) {
      const pct = Math.round((share.source / (share.source + share.target)) * 100);
      report({
        code: "i18n-untranslated", severity: "warn", file: twin.mdRel,
        message: `still mostly ${sourceName}: ${pct}% of its ${share.source + share.target} common words (the, and, of; de, het, een...) are ${sourceName}, not ${name}`,
        fix: { description: `translate the remaining ${sourceName} text` },
      });
    }
  }
}

// f2w/i18n-switch: every option of the language switcher must land on a built page in that
// language. An option that falls back to another language's page points nowhere a reader wants.
export function checkSwitcher(
  opts: {
    defaultLocale: string;
    locales: Locale[];
    pages: { mdRel: string; outRel: string; locale: string }[];
    items: (pg: { mdRel: string; outRel: string; locale: string }) => { code: string; out: string }[];
    manifestFile: string;
    manifestRaw: string;
  },
  report: Report,
) {
  const { locales, defaultLocale, pages } = opts;
  if (locales.length < 2) return;
  const at = locate(opts.manifestRaw, '"locales"');
  const built = new Map(pages.map((p) => [p.outRel, p]));
  for (const [i, L] of locales.entries()) {
    if (!L || typeof L.code !== "string" || !L.code.trim())
      report({ code: "i18n-switch", severity: "error", file: opts.manifestFile, ...at, message: `locale ${i + 1} in i18n.locales has no code, so its switcher option leads nowhere`, fix: { description: 'give it a code such as "nl-NL"' } });
  }
  if (!locales.some((L) => L?.code === defaultLocale))
    report({ code: "i18n-switch", severity: "error", file: opts.manifestFile, ...at, message: `the default locale ${defaultLocale} is not in i18n.locales, so the switcher offers no way back to it`, fix: { description: `add { "code": "${defaultLocale}", "label": "..." } to i18n.locales` } });
  const offHome = new Set<string>();
  for (const pg of pages) {
    for (const it of opts.items(pg)) {
      if (!it.code) continue;
      const dest = built.get(it.out);
      if (!dest) {
        report({ code: "i18n-switch", severity: "error", file: pg.mdRel, message: `the ${it.code} option of the language switcher points to "${it.out}", which is not built`, fix: { description: `add the ${it.code} home page, README.${it.code}.md` } });
      } else if (dest.locale !== it.code && !offHome.has(it.code)) {
        offHome.add(it.code);
        report({ code: "i18n-switch", severity: "error", file: opts.manifestFile, ...at, message: `the ${languageName(it.code)} option of the language switcher falls back to a ${languageName(dest.locale)} page ("${it.out}"): there is no ${it.code} home page`, fix: { description: `add README.${it.code}.md beside README.md` } });
      }
    }
  }
}
