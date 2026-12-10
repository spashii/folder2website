import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const work = mkdtempSync(join(tmpdir(), "folder2website-redirects-"));
const generator = join(import.meta.dir, "..", "index.ts");
const run = (...args: string[]) => $`${process.execPath} run ${generator} ${args}`.nothrow().quiet();
afterAll(() => rmSync(work, { recursive: true, force: true }));

test("planted defect: missing redirect target causes --check error and exit 1", async () => {
  const docs = join(work, "missing-target");
  await Bun.write(join(docs, "README.md"), "# Acme Docs\n\nWelcome.\n\n- [Setup](guides/setup.md)\n");
  await Bun.write(join(docs, "guides", "setup.md"), "# Setup\n\nInstall steps.\n");
  await Bun.write(join(docs, "manifest.json"), JSON.stringify({
    name: "Acme Docs",
    readme_site: {
      redirects: {
        "old/install": "guides/setap.html",
      },
    },
  }, null, 2));

  const r = await run(docs, "--check", "--json");
  expect(r.exitCode).toBe(1);
  const out = JSON.parse(r.stdout.toString());
  expect(out.summary.errors).toBe(1);
  expect(out.diagnostics).toHaveLength(1);
  expect(out.diagnostics[0].code).toBe("f2w/redirect-target-missing");
  expect(out.diagnostics[0].severity).toBe("error");
  expect(out.diagnostics[0].file).toBe("manifest.json");
  expect(out.diagnostics[0].fix?.description).toBe('did you mean "guides/setup.html"?');

  const pretty = await run(docs, "--check");
  expect(pretty.exitCode).toBe(1);
  expect(pretty.stdout.toString()).toContain("f2w/redirect-target-missing");
});

test("planted defect: redirect shadowing a real page causes --check error and exit 1", async () => {
  const docs = join(work, "shadow-page");
  const outDir = join(work, "shadow-page-out");
  await Bun.write(join(docs, "README.md"), "# Pebble Docs\n\nIntro.\n\n- [Overview](guides/overview.md)\n- [Changelog](changelog.md)\n");
  await Bun.write(join(docs, "guides", "overview.md"), "# Overview\n\nReal overview content.\n");
  await Bun.write(join(docs, "changelog.md"), "# Changelog\n\nReal changelog content.\n");
  await Bun.write(join(docs, "manifest.json"), JSON.stringify({
    name: "Pebble Docs",
    readme_site: {
      redirects: {
        "guides/overview": "changelog.html",
        "/changelog.html": "index.html",
      },
    },
  }, null, 2));

  const r = await run(docs, "--check", "--json");
  expect(r.exitCode).toBe(1);
  const out = JSON.parse(r.stdout.toString());
  expect(out.summary.errors).toBe(2);
  expect(out.diagnostics.map((d: any) => d.code)).toEqual([
    "f2w/redirect-shadows-page",
    "f2w/redirect-shadows-page",
  ]);

  // Normal build still succeeds and never overwrites the real pages.
  const b = await run(docs, "--out", outDir);
  expect(b.exitCode).toBe(0);
  expect(b.stderr.toString()).toContain("f2w/redirect-shadows-page");
  expect(await Bun.file(join(outDir, "guides", "overview.html")).text()).toContain("Real overview content.");
  expect(await Bun.file(join(outDir, "changelog.html")).text()).toContain("Real changelog content.");
  expect(existsSync(join(outDir, "_redirects"))).toBe(false);
});

test("valid redirects emit HTML redirect pages with subfolder-safe relative URLs and _redirects", async () => {
  const docs = join(work, "valid");
  const outDir = join(work, "valid-out");
  await Bun.write(join(docs, "README.md"), "# Harbor Docs\n\nHome.\n\n- [Quickstart](guides/quickstart.md)\n- [Reference](reference/README.md)\n");
  await Bun.write(join(docs, "guides", "quickstart.md"), "# Quickstart\n\n## Install\n\nRun it.\n");
  await Bun.write(join(docs, "reference", "README.md"), "# Reference\n\nAPI reference.\n");
  await Bun.write(join(docs, "manifest.json"), JSON.stringify({
    name: "Harbor Docs",
    readme_site: {
      redirects: {
        "legacy/start": "guides/quickstart.html",
        "/old/guide.html": "guides/quickstart.md#install",
        "old-ref": "reference",
        "welcome-old": "/",
      },
    },
  }, null, 2));

  // Passes --check cleanly
  const check = await run(docs, "--check");
  expect(check.exitCode).toBe(0);
  expect(check.stdout.toString()).toContain("check: clean");

  // Build without baseUrl: canonical is relative
  const buildNoBase = await run(docs, "--out", outDir);
  expect(buildNoBase.exitCode).toBe(0);

  // Extensionless source writes both <path>/index.html and <path>.html with depth-adjusted relative URLs
  const cleanHtml = await Bun.file(join(outDir, "legacy", "start", "index.html")).text();
  expect(cleanHtml).toContain('<meta http-equiv="refresh" content="0; url=../../guides/quickstart.html" />');
  expect(cleanHtml).toContain('<link rel="canonical" href="../../guides/quickstart.html" />');
  expect(cleanHtml).toContain('<script>location.replace("../../guides/quickstart.html");</script>');
  expect(cleanHtml).toContain('<a href="../../guides/quickstart.html">../../guides/quickstart.html</a>');

  const dotHtml = await Bun.file(join(outDir, "legacy", "start.html")).text();
  expect(dotHtml).toContain('<meta http-equiv="refresh" content="0; url=../guides/quickstart.html" />');
  expect(dotHtml).toContain('<link rel="canonical" href="../guides/quickstart.html" />');
  expect(dotHtml).toContain('<script>location.replace("../guides/quickstart.html");</script>');
  expect(dotHtml).toContain('<a href="../guides/quickstart.html">../guides/quickstart.html</a>');

  // .html source writes only that file (not a nested index.html), resolves .md target and preserves hash
  const legacyHtml = await Bun.file(join(outDir, "old", "guide.html")).text();
  expect(legacyHtml).toContain('<meta http-equiv="refresh" content="0; url=../guides/quickstart.html#install" />');
  expect(legacyHtml).toContain('<script>location.replace("../guides/quickstart.html#install");</script>');
  expect(existsSync(join(outDir, "old", "guide.html", "index.html"))).toBe(false);

  // Extensionless target resolves to directory index.html (reference/index.html)
  const refClean = await Bun.file(join(outDir, "old-ref", "index.html")).text();
  expect(refClean).toContain('url=../reference/index.html');
  const refDot = await Bun.file(join(outDir, "old-ref.html")).text();
  expect(refDot).toContain('url=reference/index.html');

  // "/" target resolves to index.html
  const homeClean = await Bun.file(join(outDir, "welcome-old", "index.html")).text();
  expect(homeClean).toContain('url=../index.html');
  const homeDot = await Bun.file(join(outDir, "welcome-old.html")).text();
  expect(homeDot).toContain('url=index.html');

  // Root _redirects file for Cloudflare Pages / Netlify
  const redirectsFile = await Bun.file(join(outDir, "_redirects")).text();
  expect(redirectsFile).toBe([
    "/legacy/start /guides/quickstart.html 301",
    "/old/guide.html /guides/quickstart.html#install 301",
    "/old-ref /reference/index.html 301",
    "/welcome-old /index.html 301",
    "",
  ].join("\n"));

  // Build with --base-url: canonical is absolute, refresh/script/link stay relative
  const outWithBase = join(work, "valid-base-out");
  const buildWithBase = await run(docs, "--out", outWithBase, "--base-url", "https://docs.example.com/sub");
  expect(buildWithBase.exitCode).toBe(0);
  const withBaseClean = await Bun.file(join(outWithBase, "legacy", "start", "index.html")).text();
  expect(withBaseClean).toContain('<link rel="canonical" href="https://docs.example.com/sub/guides/quickstart.html" />');
  expect(withBaseClean).toContain('<meta http-equiv="refresh" content="0; url=../../guides/quickstart.html" />');
  expect(withBaseClean).toContain('<script>location.replace("../../guides/quickstart.html");</script>');

  const homeWithBase = await Bun.file(join(outWithBase, "welcome-old", "index.html")).text();
  expect(homeWithBase).toContain('<link rel="canonical" href="https://docs.example.com/sub/" />');
  expect(homeWithBase).toContain('<meta http-equiv="refresh" content="0; url=../index.html" />');
});

test("top-level redirects fallback in manifest.json is supported", async () => {
  const docs = join(work, "top-level");
  const outDir = join(work, "top-level-out");
  await Bun.write(join(docs, "README.md"), "# Cedar Docs\n\nHome.\n\n- [FAQ](faq.md)\n");
  await Bun.write(join(docs, "faq.md"), "# FAQ\n\nAnswers.\n");
  await Bun.write(join(docs, "manifest.json"), JSON.stringify({
    name: "Cedar Docs",
    redirects: {
      "questions": "faq",
    },
  }, null, 2));

  const r = await run(docs, "--out", outDir);
  expect(r.exitCode).toBe(0);
  expect(await Bun.file(join(outDir, "questions", "index.html")).text()).toContain('url=../faq.html');
  expect(await Bun.file(join(outDir, "questions.html")).text()).toContain('url=faq.html');
  expect(await Bun.file(join(outDir, "_redirects")).text()).toBe("/questions /faq.html 301\n");
});
