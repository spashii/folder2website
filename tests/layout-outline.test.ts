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

test("wide figures keep spilling past the reading column when the outline is present", () => {
  for (const fig of [".table-wrap", ".shots", "pre.mermaid:not(.failed)"]) {
    const base = rules.find((r) => r.media === "" && r.selector === fig && r.decls.transform);
    expect(base?.decls.transform).toBe("translateX(-50%)");
    expect(base?.decls.margin).toMatch(/50%/);
    // nothing scoped to the outline may pull a figure back into the column
    const reset = rules.filter((r) => screenOnly(r) && /has-otp|on-this-page/.test(r.selector) && r.selector.endsWith(fig.split(":")[0])
      && ("transform" in r.decls || "margin-left" in r.decls || "width" in r.decls || "margin" in r.decls));
    expect(reset.map((r) => `${r.media} ${r.selector}`)).toEqual([]);
  }
});

test("the outline shows only where the full spill fits beside it, and reserves its own width", () => {
  const rootVar = (name: string) => px(rules.find((r) => r.selector === ":root" && r.decls[name])!.decls[name]);
  const otpW = rootVar("--otp-w"), sbW = rootVar("--sb-w");
  const spill = px(rules.find((r) => r.media === "" && r.selector === ".table-wrap" && r.decls.width)!.decls.width);
  expect(otpW).toBeGreaterThan(0);
  expect(sbW).toBeGreaterThan(0);
  expect(spill).toBe(1040);

  const otpRules = rules.filter((r) => screenOnly(r) && /\.on-this-page$/.test(r.selector));
  // hidden by default: no breakpoint-free rule may display it
  const base = otpRules.find((r) => r.media === "" && r.selector === ".on-this-page");
  expect(base?.decls.display).toBe("none");

  const shows = otpRules.filter((r) => r.decls.display === "block" || r.decls.opacity === "1");
  expect(shows.length).toBeGreaterThan(0);
  for (const r of shows) {
    const closedOnly = r.selector.includes("html:not(.sb-open)") || r.decls.display === "block";
    const need = spill + 32 + otpW + (closedOnly ? 0 : sbW);
    expect({ rule: `${r.media} ${r.selector}`, min: minWidth(r.media) >= need }).toEqual({ rule: `${r.media} ${r.selector}`, min: true });
    // in the same breakpoint the body reserves the outline's width, so the column centres between rail and outline
    const reserve = rules.find((p) => p.media === r.media && /body\.has-otp$/.test(p.selector) && p.decls["padding-right"]);
    expect(reserve?.decls["padding-right"]).toBe("var(--otp-w)");
  }
});
