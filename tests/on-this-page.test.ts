import { afterAll, beforeAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const work = mkdtempSync(join(tmpdir(), "folder2website-otp-"));
const fixture = join(work, "docs");
const outDir = join(work, "site");
const generator = join(import.meta.dir, "..", "index.ts");

beforeAll(async () => {
  await Bun.write(join(fixture, "README.md"), `# Kestrel Field Manual

Overview of the fictional Kestrel observatory workflow.

See also:
- [Detailed handbook](handbook.md)
- [Two headings](pair.md)
- [Single heading](single.md)
- [Plain note](plain.md)

## Getting started

Start the sensor array and check power rails.

### Power & grounding

Verify every rack has a clean ground path.

## Calibration

Run the nightly alignment sweep.

### Calibration

Confirm secondary mirror drift stays within tolerance.
`);

  await Bun.write(join(fixture, "handbook.md"), `# Detailed handbook

Reference notes for operators.

## Telemetry

Stream readings into the local buffer.

### Packet format

Each frame carries a monotonic sequence number.

## Archiving

Rotate logs every midnight UTC.
`);

  await Bun.write(join(fixture, "pair.md"), `# Two headings

Boundary check for exactly two headings (one H2 plus one H3).

## Overview

Summary text.

### Details

Nested detail text.
`);

  await Bun.write(join(fixture, "single.md"), `# Single heading

This page intentionally has only one H2 heading (and an H4 that should not count).

## Only section

Short body copy.

#### Minor footnote heading

Still only one H2/H3 heading on this page.
`);

  await Bun.write(join(fixture, "plain.md"), `# Plain note

A short page with zero H2 or H3 headings.
`);

  await $`${process.execPath} run ${generator} ${fixture} --out ${outDir}`.quiet();
});

afterAll(() => rmSync(work, { recursive: true, force: true }));

test("renders right-side On this page nav for pages with at least 2 H2/H3 headings", async () => {
  const html = await Bun.file(join(outDir, "index.html")).text();
  expect(html).toContain('<body class="has-otp">');
  expect(html).toContain('<div class="page-layout">');
  expect(html).toContain('<aside class="on-this-page" aria-label="On this page">');
  expect(html).toContain('<p class="otp-title">On this page</p>');

  // Matching anchor IDs for H2 and H3 (including deduplicated IDs and decoded & entity)
  expect(html).toContain('<h2 id="getting-started">');
  expect(html).toContain('<li class="lvl2"><a href="#getting-started">Getting started</a></li>');
  expect(html).toContain('<h3 id="power-grounding">');
  expect(html).toContain('<li class="lvl3"><a href="#power-grounding">Power &amp; grounding</a></li>');
  expect(html).toContain('<h2 id="calibration">');
  expect(html).toContain('<li class="lvl2"><a href="#calibration">Calibration</a></li>');
  expect(html).toContain('<h3 id="calibration-2">');
  expect(html).toContain('<li class="lvl3"><a href="#calibration-2">Calibration</a></li>');

  // Scroll-spy script is present and sets active class + aria-current="location"
  expect(html).toContain('document.querySelector(".on-this-page")');
  expect(html).toContain('a.classList.toggle("active", on)');
  expect(html).toContain('a.setAttribute("aria-current", "location")');
  expect(html).toContain("IntersectionObserver");

  // Boundary: exactly 2 headings (1 H2 + 1 H3) renders the nav
  const pairHtml = await Bun.file(join(outDir, "pair.html")).text();
  expect(pairHtml).toContain('<aside class="on-this-page" aria-label="On this page">');
  expect(pairHtml).toContain('<li class="lvl2"><a href="#overview">Overview</a></li>');
  expect(pairHtml).toContain('<li class="lvl3"><a href="#details">Details</a></li>');
});

test("omits On this page nav on pages with 0 or 1 H2/H3 headings", async () => {
  const singleHtml = await Bun.file(join(outDir, "single.html")).text();
  expect(singleHtml).toContain('<h2 id="only-section">');
  expect(singleHtml).not.toContain('<aside class="on-this-page"');
  expect(singleHtml).not.toContain('class="has-otp"');
  expect(singleHtml).not.toContain('<div class="page-layout">');

  const plainHtml = await Bun.file(join(outDir, "plain.html")).text();
  expect(plainHtml).not.toContain('<aside class="on-this-page"');
  expect(plainHtml).not.toContain('class="has-otp"');
  expect(plainHtml).not.toContain('<div class="page-layout">');
});

test("ships fixed positioning, indentation, active styling, and narrow-screen hide CSS", async () => {
  const html = await Bun.file(join(outDir, "handbook.html")).text();
  expect(html).toContain("position: fixed;");
  expect(html).toContain("overflow-y: auto;");
  expect(html).toContain(".on-this-page li.lvl3 a { padding-left: 24px;");
  expect(html).toContain(".on-this-page a.active,");
  expect(html).toContain('.on-this-page a[aria-current="location"]');
  expect(html).toContain("color: var(--accent);");
  // hidden unless a breakpoint shows it; the spill geometry is checked in layout-outline.test.ts
  expect(html).toMatch(/\.on-this-page \{\s*display: none;/);
  expect(html).toContain("html:not(.sb-open) body.has-otp { padding-right: var(--otp-w); }");
});
