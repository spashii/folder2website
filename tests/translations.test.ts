// Translations: each check in --check planted once, and a translation's own review with the
// "out of date" state when its source page moves on.
import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseFrontMatter } from "../frontmatter.ts";
import { fingerprint } from "../review.ts";
import { reviewNote, reviewStrings } from "../review-core.ts";
import { languageShare, structureOf } from "../i18n.ts";

const work = mkdtempSync(join(tmpdir(), "folder2website-i18n-"));
const generator = join(import.meta.dir, "..", "index.ts");
const run = (...args: string[]) => $`${process.execPath} run ${generator} ${args}`.nothrow().quiet();
afterAll(() => rmSync(work, { recursive: true, force: true }));

const manifest = (extra: Record<string, unknown> = {}, locales = [{ code: "en-GB", label: "English" }, { code: "nl-NL", label: "Nederlands" }]) =>
  JSON.stringify({ name: "Lantern handbook", readme_site: { i18n: { defaultLocale: "en-GB", locales, ...extra } } }, null, 2);

async function lantern(name: string, files: Record<string, string> = {}, man = manifest()) {
  const docs = join(work, name);
  const base: Record<string, string> = {
    "manifest.json": man,
    "README.md": "# Lantern handbook\n\nHow the lantern crew works.\n\n- [Rota](rota.md)\n- [Kit](kit.md)\n- [Safety](safety.md)\n",
    "README.nl-NL.md": "# Lantaarnhandboek\n\nHoe de lantaarnploeg werkt.\n\n- [Rooster](rota.nl-NL.md)\n- [Uitrusting](kit.md)\n- [Veiligheid](safety.nl-NL.md)\n",
    "rota.md": "---\ngenerated_by: docs generator\n---\n# Rota\n\nThe rota is set each Monday by the shift lead.\n\n## Swaps\n\nAsk a colleague first, then tell the shift lead.\n\n![Board](board.png)\n",
    "rota.nl-NL.md": "---\ngenerated_by: docs generator\n---\n# Rooster\n\nHet rooster wordt elke maandag door de ploegleider gemaakt.\n\n## Ruilen\n\nVraag eerst een collega en meld het dan bij de ploegleider.\n\n![Bord](board.png)\n",
    "kit.md": "# Kit\n\nBring a torch.\n",
    "safety.md": "# Safety\n\nWear the vest on the road.\n",
    "safety.nl-NL.md": "# Veiligheid\n\nDraag het hesje op de weg.\n",
    "board.png": "png",
    ...files,
  };
  for (const [p, c] of Object.entries(base)) await Bun.write(join(docs, p), c);
  return docs;
}
const check = async (docs: string) => JSON.parse((await run(docs, "--check", "--json")).stdout.toString());
const codes = (out: any, code: string) => out.diagnostics.filter((d: any) => d.code === code).map((d: any) => `${d.file}:${d.line}`);

test("a clean pair of languages has no translation findings", async () => {
  const out = await check(await lantern("clean", {
    "kit.nl-NL.md": "# Uitrusting\n\nNeem een zaklamp mee.\n",
    "README.nl-NL.md": "# Lantaarnhandboek\n\nHoe de lantaarnploeg werkt.\n\n- [Rooster](rota.nl-NL.md)\n- [Uitrusting](kit.nl-NL.md)\n- [Veiligheid](safety.nl-NL.md)\n",
  }));
  expect(out.diagnostics.filter((d: any) => d.code.startsWith("f2w/i18n"))).toEqual([]);
});

test("f2w/i18n-missing: one line per language, with every page listed in --json", async () => {
  const out = await check(await lantern("missing", { "tools.md": "# Tools\n\nSpanners.\n", "README.md": "# Lantern handbook\n\n- [Rota](rota.md)\n- [Kit](kit.md)\n- [Safety](safety.md)\n- [Tools](tools.md)\n" }));
  const found = out.diagnostics.filter((d: any) => d.code === "f2w/i18n-missing");
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ severity: "warn", file: "manifest.json", message: "2 of 5 pages have no Dutch (nl-NL) translation", items: ["kit.md", "tools.md"] });
  const pretty = (await run(join(work, "missing"), "--check")).stdout.toString();
  expect(pretty.match(/f2w\/i18n-missing/g)).toHaveLength(1);
});

test("f2w/i18n-stale: the source changed after --mark-translated recorded it", async () => {
  const docs = await lantern("stale");
  await run(docs, "--mark-translated", "all", "--out", join(work, "stale-site"));
  const twin = await Bun.file(join(docs, "rota.nl-NL.md")).text();
  expect(parseFrontMatter(twin).data.source_hash).toBe(fingerprint(await Bun.file(join(docs, "rota.md")).text()));
  expect(codes(await check(docs), "f2w/i18n-stale")).toEqual([]);
  await Bun.write(join(docs, "rota.md"), (await Bun.file(join(docs, "rota.md")).text()) + "\nSwaps are logged in the book.\n");
  const out = await check(docs);
  expect(codes(out, "f2w/i18n-stale")).toEqual(["rota.nl-NL.md:3"]);
  expect(out.diagnostics.find((d: any) => d.code === "f2w/i18n-stale").message).toBe("rota.md changed since this translation was made from it");
});

test("f2w/i18n-structure: headings, images, tables, code blocks and links are counted", async () => {
  expect(structureOf("---\na: b\n---\n# T\n\n## A\n\n### B\n\n![x](x.png) [l](l.md) `[no](no.md)`\n\n| a | b |\n| --- | :-: |\n| 1 | 2 |\n\n```sh\n## not a heading\n```\n"))
    .toEqual({ h2: 1, h3: 1, images: 1, tables: 1, code: 1, links: 1 });
  const out = await check(await lantern("structure", {
    "rota.nl-NL.md": "---\ngenerated_by: docs generator\n---\n# Rooster\n\nHet rooster wordt elke maandag door de ploegleider gemaakt.\n",
  }));
  const found = out.diagnostics.filter((d: any) => d.code === "f2w/i18n-structure");
  expect(found.map((d: any) => d.file)).toEqual(["rota.nl-NL.md"]);
  expect(found[0].message).toBe("shaped differently from the English page: 0 H2 headings here, 1 in rota.md; 0 images here, 1 in rota.md");
});

test("f2w/i18n-link: a translation linking the English page when a Dutch one exists, or a page that is missing", async () => {
  const out = await check(await lantern("links", {
    "safety.nl-NL.md": "# Veiligheid\n\nDraag het hesje op de weg. Zie [het rooster](rota.md#swaps), [de uitrusting](kit.md) en [oud](gone.nl-NL.md).\n",
    "safety.md": "# Safety\n\nWear the vest on the road. See [the rota](rota.md#swaps), [the kit](kit.md) and [old](gone.md).\n",
  }));
  const found = out.diagnostics.filter((d: any) => d.code === "f2w/i18n-link");
  expect(found.map((d: any) => `${d.file}:${d.line}:${d.column} ${d.severity}`)).toEqual(["safety.nl-NL.md:3:46 error", "safety.nl-NL.md:3:95 error"]);
  expect(found[0].message).toBe('"rota.md" is the English page, but it has a Dutch translation');
  expect(found[0].fix.description).toBe('link "rota.nl-NL.md#swaps"');
  expect(found[1].message).toBe('"gone.nl-NL.md" does not exist');
  // kit.md has no Dutch page, so linking the English one is right; the English page's own
  // missing link stays a broken-link.
  expect(codes(out, "f2w/broken-link")).toEqual(["safety.md:3"]);
});

test("f2w/i18n-untranslated: a translation still mostly in English, measured on common words", async () => {
  const english = "Wear the vest at all times when you are on the road, and check that the lamp works before you leave. If the lamp is broken, tell the shift lead and take a spare one from the store.";
  expect(languageShare(`# T\n\n${english}\n\n\`\`\`sh\nde het een\n\`\`\`\n`, "en", "nl")!.target).toBe(0);
  const out = await check(await lantern("untranslated", { "safety.nl-NL.md": `# Veiligheid\n\n${english}\n` }));
  const found = out.diagnostics.filter((d: any) => d.code === "f2w/i18n-untranslated");
  expect(found.map((d: any) => d.file)).toEqual(["safety.nl-NL.md"]);
  expect(found[0].message).toMatch(/^still mostly English: 100% of its \d+ common words .* are English, not Dutch$/);
  // A Dutch page that quotes an English term or two stays quiet.
  const ok = await check(await lantern("translated", { "safety.nl-NL.md": "# Veiligheid\n\nDraag het hesje altijd als je op de weg bent, en controleer of de lamp werkt voordat je vertrekt. Is de lamp kapot, meld het dan bij de ploegleider en neem een reserve uit het magazijn. De term \"the shift lead\" staat in het Engelse rooster.\n" }));
  expect(codes(ok, "f2w/i18n-untranslated")).toEqual([]);
});

test("f2w/i18n-switch: a switcher option that lands nowhere in its language is an error", async () => {
  const noHome = await check(await lantern("switch-home", { "README.nl-NL.md": "" }));
  // An empty file is still a twin; a missing one is what leaves the Dutch option without a home.
  expect(codes(noHome, "f2w/i18n-switch")).toEqual([]);
  const docs = join(work, "switch-nohome");
  await lantern("switch-nohome");
  rmSync(join(docs, "README.nl-NL.md"));
  const out = await check(docs);
  const found = out.diagnostics.filter((d: any) => d.code === "f2w/i18n-switch");
  expect(found.map((d: any) => `${d.file} ${d.severity}`)).toEqual(["manifest.json error"]);
  expect(found[0].message).toBe('the Dutch option of the language switcher falls back to a English page ("index.html"): there is no nl-NL home page');
  expect(out.summary.errors).toBeGreaterThan(0);

  const noDefault = await check(await lantern("switch-default", {}, manifest({}, [{ code: "nl-NL", label: "Nederlands" }, { code: "de-DE", label: "Deutsch" }])));
  expect(noDefault.diagnostics.filter((d: any) => d.code === "f2w/i18n-switch").map((d: any) => d.message)).toContain(
    "the default locale en-GB is not in i18n.locales, so the switcher offers no way back to it");
});

test("a translation is reviewed on its own, reads out of date when the English page moves on, in Dutch", async () => {
  const docs = await lantern("review");
  const site = join(work, "review-site"), staff = join(work, "review-staff");
  await run(docs, "--mark-translated", "rota.md", "--out", site);
  expect(parseFrontMatter(await Bun.file(join(docs, "rota.nl-NL.md")).text()).data.source_hash).toStartWith("sha256:");
  expect(parseFrontMatter(await Bun.file(join(docs, "safety.nl-NL.md")).text()).data.source_hash).toBeUndefined();

  await run(docs, "--review-status", "--out", site);
  expect(await Bun.file(join(site, "rota.nl-NL.html")).text()).toContain('<p class="review-badge review-status">Automatisch gegenereerd · Nog niet door een mens nagekeken</p>');

  // The English page changes: the Dutch one says so to readers, in Dutch.
  await Bun.write(join(docs, "rota.md"), (await Bun.file(join(docs, "rota.md")).text()).replace("Ask a colleague first", "Ask a colleague first, in writing"));
  await run(docs, "--review-status", "--out", site);
  expect(await Bun.file(join(site, "rota.nl-NL.html")).text()).toContain('<p class="review-badge review-status">Automatisch gegenereerd · De Engelse pagina is gewijzigd sinds deze vertaling</p>');
  expect(await Bun.file(join(site, "rota.nl-NL.md")).text()).toContain("> Review status: Automatisch gegenereerd · De Engelse pagina is gewijzigd sinds deze vertaling");

  // Staff see progress per language and what changed in the English page since.
  await run(docs, "--review", "--out", staff);
  const home = await Bun.file(join(staff, "index.html")).text();
  const section = home.match(/<section class="review-queue review-translations"[\s\S]*?<\/section>/)![0];
  expect(section).toContain("Dutch: 0 of 3 reviewed, 1 out of date · 1 page not translated");
  expect(section).toContain('<a href="rota.nl-NL.html">Rooster</a><details class="review-diff"><summary>What changed in the English page since</summary><div class="rd-mod"><span class="sr-only">Edited: </span>Ask a colleague first, <ins>in writing, </ins>then tell the shift lead.</div>');
  expect(await Bun.file(join(staff, "rota.nl-NL.html")).text()).toContain("<summary>What changed in the English page since</summary>");

  // A Dutch reader reviews it: that records the English page it was checked against.
  await run(docs, "--mark-reviewed", "rota.nl-NL.md", "--reviewer", "Robin Vos", "--review-status", "--out", site);
  const fm = parseFrontMatter(await Bun.file(join(docs, "rota.nl-NL.md")).text()).data;
  expect(fm.source_hash).toBe(fingerprint(await Bun.file(join(docs, "rota.md")).text()));
  expect(fm.reviewed_by).toBe("Robin Vos");
  expect(await Bun.file(join(site, "rota.nl-NL.html")).text()).toMatch(/Automatisch gegenereerd · Nagekeken door Robin Vos op \d+ (jan|feb|mrt|apr|mei|jun|jul|aug|sep|okt|nov|dec) \d{4}<\/p>/);
  await run(docs, "--review", "--out", staff);
  expect(await Bun.file(join(staff, "index.html")).text()).toContain("Dutch: 1 of 3 reviewed · 1 page not translated");
  expect((await check(docs)).diagnostics.filter((d: any) => d.code === "f2w/i18n-stale")).toEqual([]);
});

test("status line strings: built-in English and Dutch, manifest overrides, English fallback", async () => {
  const stale = { state: "reviewed" as const, by: "Robin Vos", at: "2026-12-10", generatedBy: "x", source: { rel: "a.md", stale: true } };
  expect(reviewNote(stale, reviewStrings("en-GB", null, "en-GB"))).toBe("Automatically generated · The English page has changed since this translation");
  expect(reviewNote({ ...stale, source: undefined }, reviewStrings("nl-NL", null, "en-GB"))).toBe("Automatisch gegenereerd · Nagekeken door Robin Vos op 10 dec 2026");
  expect(reviewNote({ state: "new" }, reviewStrings("fr-FR", null, "en-GB"))).toBe("Not reviewed yet");
  expect(reviewNote({ state: "new" }, reviewStrings("fr-FR", { "fr-FR": { notReviewed: "Pas encore relu" } }, "en-GB"))).toBe("Pas encore relu");

  const docs = await lantern("strings", {}, manifest({ strings: { "nl-NL": { generated: "Machinaal vertaald" } } }));
  const site = join(work, "strings-site");
  await run(docs, "--review-status", "--out", site);
  expect(await Bun.file(join(site, "rota.nl-NL.html")).text()).toContain("Machinaal vertaald · Nog niet door een mens nagekeken");
  expect(await Bun.file(join(site, "rota.html")).text()).toContain("Automatically generated · Not reviewed by a human yet");
});
