import { afterAll, beforeAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const work = mkdtempSync(join(tmpdir(), "folder2website-lang-logo-search-"));
const generator = join(import.meta.dir, "..", "index.ts");

const i18nFixture = join(work, "i18n-site");
const i18nOut = join(work, "i18n-out");
const singleLocaleFixture = join(work, "single-locale");
const singleLocaleOut = join(work, "single-locale-out");
const largeFixture = join(work, "large-120");
const largeOut = join(work, "large-120-out");

const SEARCH_OPTS = {
  fields: ["t", "k", "x"],
  storeFields: ["t", "d", "s", "id", "h", "x"],
  searchOptions: { boost: { t: 5, k: 3, x: 1 }, prefix: true, fuzzy: 0.2, combineWith: "AND" },
};

beforeAll(async () => {
  // 1. Multi-locale + light/dark logo fixture
  await Bun.write(
    join(i18nFixture, "assets/brand-light.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 48"><rect width="160" height="48" fill="#111"/></svg>'
  );
  await Bun.write(
    join(i18nFixture, "assets/brand-dark.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 48"><rect width="160" height="48" fill="#f5f5f5"/></svg>'
  );
  await Bun.write(
    join(i18nFixture, "manifest.json"),
    JSON.stringify({
      name: "Cobalt Manual",
      description: "Reference documentation for Cobalt.",
      icons: [{ src: "/assets/brand-light.svg", type: "image/svg+xml" }],
      readme_site: {
        logo_dark: "/assets/brand-dark.svg",
        i18n: {
          defaultLocale: "en-US",
          locales: [
            { code: "en-US", label: "English" },
            { code: "de-DE", label: "Deutsch" },
            { code: "fr-FR", label: "Français" },
          ],
        },
      },
    })
  );
  await Bun.write(
    join(i18nFixture, "README.md"),
    `# Cobalt Manual

Welcome to Cobalt.

- [Setup Guide](guides/setup.md)
- [English Only Notes](guides/only-en.md)
`
  );
  await Bun.write(
    join(i18nFixture, "README.de-DE.md"),
    `# Cobalt Handbuch

Willkommen bei Cobalt.
`
  );
  await Bun.write(
    join(i18nFixture, "guides/setup.md"),
    `# Setup Guide

Steps to configure Cobalt.
`
  );
  await Bun.write(
    join(i18nFixture, "guides/setup.de-DE.md"),
    `# Einrichtung

Schritte zur Konfiguration von Cobalt.
`
  );
  await Bun.write(
    join(i18nFixture, "guides/only-en.md"),
    `# English Only Notes

This page has no translation twins.
`
  );

  // 2. Single-locale fixture (should not render language dropdown)
  await Bun.write(join(singleLocaleFixture, "README.md"), "# Solo Docs\n\nOne language only.\n");
  await Bun.write(
    join(singleLocaleFixture, "manifest.json"),
    JSON.stringify({
      name: "Solo Docs",
      readme_site: {
        i18n: {
          defaultLocale: "en-US",
          locales: [{ code: "en-US", label: "English" }],
        },
      },
    })
  );

  // 3. 120-page site fixture for search benchmark
  const topics = ["architecture", "storage", "networking", "security", "observability", "workflows"];
  const links: string[] = [];
  for (let i = 1; i < 120; i++) {
    const topic = topics[i % topics.length];
    const rel = `${topic}/article-${i}.md`;
    links.push(`- [Article ${i}](${rel})`);
    await Bun.write(
      join(largeFixture, rel),
      `# ${topic[0].toUpperCase() + topic.slice(1)} Article ${i}

Overview of ${topic} subsystem number ${i} using identifier zephyr_token_${i}.

## Configuration ${i}

Set \`cobalt.mode_${i}\` when deploying cluster node ${i} in region ${topic}.

## Diagnostics ${i}

Inspect metrics for quasar_signal_${i} and verify latency budgets across shard ${i % 12}.
`
    );
  }
  await Bun.write(
    join(largeFixture, "README.md"),
    `# Atlas 120-Page Reference

Comprehensive reference with 120 linked pages.

## Articles

${links.join("\n")}
`
  );

  await $`${process.execPath} run ${generator} ${i18nFixture} --out ${i18nOut}`.quiet();
  await $`${process.execPath} run ${generator} ${singleLocaleFixture} --out ${singleLocaleOut}`.quiet();
  await $`${process.execPath} run ${generator} ${largeFixture} --out ${largeOut}`.quiet();
}, 60000);

afterAll(() => rmSync(work, { recursive: true, force: true }));

test("renders keyboard-accessible language dropdown with all locales and relative links", async () => {
  const indexHtml = await Bun.file(join(i18nOut, "index.html")).text();
  const setupHtml = await Bun.file(join(i18nOut, "guides/setup.html")).text();
  const setupDeHtml = await Bun.file(join(i18nOut, "guides/setup.de-DE.html")).text();
  const onlyEnHtml = await Bun.file(join(i18nOut, "guides/only-en.html")).text();
  const soloHtml = await Bun.file(join(singleLocaleOut, "index.html")).text();

  // Single locale does not render dropdown
  expect(soloHtml).not.toContain('class="langswitch"');
  expect(soloHtml).not.toContain('id="langswitch-menu"');

  // Trigger button ARIA attributes and current label
  expect(indexHtml).toContain('class="langswitch-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="langswitch-menu"');
  expect(indexHtml).toContain('<span class="langswitch-label">English</span>');
  expect(indexHtml).toContain('<ul class="langswitch-menu" id="langswitch-menu" role="menu" aria-label="Language" hidden>');

  // Every configured language is listed by its label
  for (const label of ["English", "Deutsch", "Français"]) {
    expect(indexHtml).toContain(`<span class="langswitch-text">${label}</span>`);
    expect(setupHtml).toContain(`<span class="langswitch-text">${label}</span>`);
  }

  // Current language is marked with aria-current="true" and checkmark
  expect(indexHtml).toContain('class="langswitch-item current" role="menuitem" tabindex="-1" href="index.html" hreflang="en-US" lang="en-US" aria-current="true"><span class="langswitch-text">English</span><span class="langswitch-check" aria-hidden="true">✓</span>');
  expect(setupDeHtml).toContain('<span class="langswitch-label">Deutsch</span>');
  expect(setupDeHtml).toContain('class="langswitch-item current" role="menuitem" tabindex="-1" href="../guides/setup.de-DE.html" hreflang="de-DE" lang="de-DE" aria-current="true"');

  // Nested page twin links and fallbacks use subfolder-safe relative URLs (never root-relative `/...`)
  expect(setupHtml).toContain('href="../guides/setup.html" hreflang="en-US"');
  expect(setupHtml).toContain('href="../guides/setup.de-DE.html" hreflang="de-DE"');
  expect(setupHtml).toContain('href="../index.html" hreflang="fr-FR"');

  // Page without twins falls back to each locale's home page (or default home page)
  expect(onlyEnHtml).toContain('href="../guides/only-en.html" hreflang="en-US"');
  expect(onlyEnHtml).toContain('href="../index.de-DE.html" hreflang="de-DE"');
  expect(onlyEnHtml).toContain('href="../index.html" hreflang="fr-FR"');

  // No root-relative links anywhere in the language menu
  for (const html of [indexHtml, setupHtml, setupDeHtml, onlyEnHtml]) {
    const menuMatch = html.match(/<ul class="langswitch-menu"[\s\S]*?<\/ul>/);
    expect(menuMatch).not.toBeNull();
    const hrefs = [...menuMatch![0].matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toHaveLength(3);
    for (const href of hrefs) {
      expect(href.startsWith("/")).toBe(false);
    }
  }

  // Keyboard navigation & click-outside script is wired
  expect(indexHtml).toContain('e.key === "ArrowDown"');
  expect(indexHtml).toContain('e.key === "ArrowUp"');
  expect(indexHtml).toContain('e.key === "Escape"');
  expect(indexHtml).toContain("!wrap.contains(e.target)");
});

test("copies light and dark logos, uses relative paths, and swaps via prefers-color-scheme", async () => {
  expect(await Bun.file(join(i18nOut, "assets/brand-light.svg")).exists()).toBe(true);
  expect(await Bun.file(join(i18nOut, "assets/brand-dark.svg")).exists()).toBe(true);

  const indexHtml = await Bun.file(join(i18nOut, "index.html")).text();
  const setupHtml = await Bun.file(join(i18nOut, "guides/setup.html")).text();

  // Leading slashes from manifest.json are normalized to subfolder-safe relative paths
  expect(indexHtml).toContain('<img class="logo logo-on-light" src="assets/brand-light.svg" alt="Cobalt Manual logo" />');
  expect(indexHtml).toContain('<img class="logo logo-on-dark" src="assets/brand-dark.svg" alt="Cobalt Manual logo" />');
  expect(indexHtml).not.toContain('src="/assets/brand-light.svg"');
  expect(indexHtml).not.toContain('src="/assets/brand-dark.svg"');

  // Favicons on nested pages use relative ../ prefix
  expect(setupHtml).toContain('<link rel="icon" href="../assets/brand-light.svg" type="image/svg+xml" media="(prefers-color-scheme: light)" />');
  expect(setupHtml).toContain('<link rel="icon" href="../assets/brand-dark.svg" type="image/svg+xml" media="(prefers-color-scheme: dark)" />');

  // CSS rules cleanly show only one logo in each color scheme and preserve aspect ratio
  expect(indexHtml).toContain(".logo-on-light, .wrap img.logo-on-light { display: block; }");
  expect(indexHtml).toContain(".logo-on-dark, .wrap img.logo-on-dark { display: none; }");
  expect(indexHtml).toContain(".logo-on-light, .wrap img.logo-on-light { display: none; }");
  expect(indexHtml).toContain(".logo-on-dark, .wrap img.logo-on-dark { display: block; }");
  expect(indexHtml).toContain("object-fit: contain");
});

test("pre-indexed search-index.json loads and queries 120 pages accurately and fast", async () => {
  const indexRaw = await Bun.file(join(largeOut, "search-index.json")).text();
  const parsed = JSON.parse(indexRaw);
  expect(Array.isArray(parsed)).toBe(false);
  expect(parsed.documentCount).toBe(120);

  // Nested page uses subfolder-safe relative fetch path and MiniSearch.loadJSON
  const nestedHtml = await Bun.file(join(largeOut, "architecture/article-6.html")).text();
  expect(nestedHtml).toContain('const PREFIX = "../"');
  expect(nestedHtml).toContain('fetch(PREFIX + "search-index.json")');
  expect(nestedHtml).toContain("MS.loadJSON(text, SEARCH_OPTS)");

  // Load the emitted vendored minisearch.min.js and benchmark loadJSON + queries
  const msCode = await Bun.file(join(largeOut, "minisearch.min.js")).text();
  const mod: { exports: any } = { exports: {} };
  new Function("module", "exports", msCode)(mod, mod.exports);
  const MiniSearch = mod.exports.default || mod.exports;

  const t0 = performance.now();
  const mini = MiniSearch.loadJSON(indexRaw, SEARCH_OPTS);
  const hitToken = mini.search("zephyr_token_73");
  const hitSignal = mini.search("quasar_signal_104 diagnostics");
  const hitPrefix = mini.search("config");
  const elapsedMs = performance.now() - t0;

  console.log(`120-page search benchmark (loadJSON + 3 queries): ${elapsedMs.toFixed(2)}ms (${indexRaw.length} bytes)`);

  expect(hitToken.length).toBeGreaterThan(0);
  expect(hitToken[0].id).toContain("article-73.html");
  expect(hitSignal.length).toBeGreaterThan(0);
  expect(hitSignal[0].id).toContain("article-104.html");
  expect(hitPrefix.length).toBeGreaterThan(10);
  expect(elapsedMs).toBeLessThan(100);
});
