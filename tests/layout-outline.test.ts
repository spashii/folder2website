import { afterAll, beforeAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

// The right-side outline must sit on top of the reading layout without taking anything from it:
// wide tables, galleries and diagrams keep spilling past the reading column, and the outline only
// shows at widths where that full spill still fits beside it. Bun has no layout engine, so this reads
// the geometry out of the shipped CSS; the Playwright walk in the layout report measures the pixels.

const work = mkdtempSync(join(tmpdir(), "folder2website-layout-"));
const fixture = join(work, "docs");
const outDir = join(work, "site");
const generator = join(import.meta.dir, "..", "index.ts");

type Rule = { media: string; selector: string; decls: Record<string, string> };

function parseCss(css: string): Rule[] {
  const rules: Rule[] = [];
  const src = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const walk = (text: string, media: string) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open < 0) break;
      const head = text.slice(i, open).trim();
      let depth = 1, j = open + 1;
      while (j < text.length && depth) { if (text[j] === "{") depth++; else if (text[j] === "}") depth--; j++; }
      const body = text.slice(open + 1, j - 1);
      if (head.startsWith("@media")) walk(body, head);
      else if (!head.startsWith("@")) {
        const decls: Record<string, string> = {};
        for (const d of body.split(";")) {
          const k = d.indexOf(":");
          if (k > 0) decls[d.slice(0, k).trim()] = d.slice(k + 1).trim();
        }
        for (const sel of head.split(",")) rules.push({ media, selector: sel.trim(), decls });
      }
      i = j;
    }
  };
  walk(src, "");
  return rules;
}

const px = (v: string) => Number(v.match(/(\d+)px/)?.[1]);
const minWidth = (media: string) => Number(media.match(/min-width:\s*(\d+)px/)?.[1] || 0);
const screenOnly = (r: Rule) => !/print/.test(r.media) && !/max-width/.test(r.media);

let rules: Rule[] = [];

beforeAll(async () => {
  const cols = ["Plan", "Seats", "Hours", "Storage", "Projects", "Exports", "Support", "Audit"];
  const row = (i: number) => `| ${cols.map((c) => `${c} value ${i} with extra words`).join(" | ")} |`;
  await Bun.write(join(fixture, "README.md"), `# Pricing

Plans compared.

## Plans

| ${cols.join(" | ")} |
|${cols.map(() => "---").join("|")}|
${row(1)}
${row(2)}

## Limits

Short text.

### Storage

More text.
`);
  await $`${process.execPath} run ${generator} ${fixture} --out ${outDir}`.quiet();
  const html = await Bun.file(join(outDir, "index.html")).text();
  expect(html).toContain('<body class="has-otp">');
  expect(html).toContain('class="table-wrap"');
  rules = parseCss(html.match(/<style>([\s\S]*?)<\/style>/)![1]);
});

afterAll(() => rmSync(work, { recursive: true, force: true }));

const wide = (r: Rule) => screenOnly(r) && minWidth(r.media) >= 1200;
const find = (sel: string, pred: (r: Rule) => boolean = wide) => rules.filter((r) => r.selector === sel && pred(r));

test("sidebar closed: the column sits in the middle; sidebar open: it starts one gutter after the rail", () => {
  const closed = find(".wrap").find((r) => r.decls["margin-left"]);
  expect(closed?.decls["margin-left"]).toBe("max(var(--gap), calc((100vw - var(--width)) / 2))");
  const open = find(".sb-open .wrap").find((r) => r.decls["margin-left"]);
  expect(open?.decls["margin-left"]).toBe("calc(var(--sb-w) + var(--gap))");
  // nothing on wide screens pads the body sideways any more: that is what pushed the column off centre
  expect(rules.filter((r) => wide(r) && /body/.test(r.selector) && (r.decls["padding-left"] || r.decls["padding-right"]))).toEqual([]);
});

test("the outline stays put whatever the sidebar does, and shows only where rail, column and outline fit", () => {
  const rootVar = (name: string) => px(rules.find((r) => r.selector === ":root" && r.decls[name])!.decls[name]);
  const need = rootVar("--sb-w") + rootVar("--gap") + 640 + rootVar("--otp-w");
  const shows = rules.filter((r) => screenOnly(r) && /on-this-page$/.test(r.selector) && r.decls.display === "block");
  expect(shows.length).toBeGreaterThan(0);
  for (const r of shows) {
    expect(r.selector).not.toContain("sb-open");
    expect(minWidth(r.media)).toBeGreaterThanOrEqual(need);
  }
  expect(rules.filter((r) => screenOnly(r) && /sb-open/.test(r.selector) && /on-this-page|details\.toc/.test(r.selector))).toEqual([]);
});

test("wide figures keep spilling past the column, centred when it is centred and from its left edge next to the rail", () => {
  for (const fig of [".table-wrap", ".shots", "pre.mermaid:not(.failed)"]) {
    const base = rules.find((r) => r.media === "" && r.selector === fig && r.decls.transform);
    expect(base?.decls.transform).toBe("translateX(-50%)");
    expect(base?.decls.margin).toMatch(/50%/);
    const centred = find(fig).find((r) => r.decls.width);
    expect(centred?.decls.width).toContain("var(--otp-space)");
    const beside = find(`.sb-open ${fig}`).find((r) => r.decls.width);
    expect(beside?.decls["margin-left"]).toBe("0");
    expect(beside?.decls.transform).toBe("translateX(0)");
    expect(beside?.decls.width).toContain("var(--sb-w)");
    expect(beside?.decls.width).toContain("var(--otp-space)");
  }
});
