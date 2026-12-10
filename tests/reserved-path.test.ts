// The staff review path is reserved: nothing the reader site publishes may sit under it, and no
// reader page may link into it. Its place comes from review.mount in the manifest.
import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildReviewSites, mountFromManifest, wranglerConfig } from "../review-build.ts";
import { mountOf } from "../review-handler.ts";

const work = mkdtempSync(join(tmpdir(), "folder2website-reserved-"));
const generator = join(import.meta.dir, "..", "index.ts");
const run = (...args: string[]) => $`${process.execPath} run ${generator} ${args}`.nothrow().quiet();
afterAll(() => rmSync(work, { recursive: true, force: true }));
const write = async (dir: string, files: Record<string, string>) => { for (const [p, c] of Object.entries(files)) await Bun.write(join(dir, p), c); return dir; };
const findings = async (docs: string) => {
  const r = await run(docs, "--check", "--json");
  const out = JSON.parse(r.stdout.toString());
  return { exit: r.exitCode, list: out.diagnostics.filter((d: any) => d.code === "f2w/reserved-path") };
};

test("pages, assets, links and redirects under /_review/ are errors", async () => {
  const docs = await write(join(work, "default"), {
    "manifest.json": JSON.stringify({ name: "Orchard notes", readme_site: { redirects: { "_review/old": "README.md", "pruning-old": "_review/pruning.html", "fine": "pruning.md" } } }, null, 2),
    "README.md": "# Orchard notes\n\n- [Pruning](pruning.md)\n- [Staff notes](_review/notes.md)\n- [Review queue](/_review/)\n\n![Ladder](_review/ladder.png)\n",
    "pruning.md": "# Pruning\n\nCut above the bud.\n",
    "_review/notes.md": "# Staff notes\n",
    "_review/ladder.png": "png",
  });
  const { exit, list } = await findings(docs);
  expect(exit).toBe(1);
  expect(list.map((d: any) => `${d.file}:${d.line}`)).toEqual([
    "_review/notes.md:1",
    "manifest.json:5", "manifest.json:6",
    "README.md:4", "README.md:5", "README.md:7",
  ]);
  expect(list.every((d: any) => d.severity === "error")).toBe(true);
  expect(list.find((d: any) => d.file === "_review/notes.md").message).toBe("this page would be published at _review/notes.html, under /_review/, which is reserved for staff review");
  expect(list.find((d: any) => d.line === 5 && d.file === "README.md").message).toBe('links to "/_review/", the staff review path; the public site never links there');
});

test("review.mount set onto a folder of pages is one error on the setting; a free path is clean", async () => {
  const files = {
    "README.md": "# Orchard notes\n\n- [Pruning](guides/pruning.md)\n- [Grafting](guides/grafting.md)\n",
    "guides/pruning.md": "# Pruning\n\nCut above the bud.\n",
    "guides/grafting.md": "# Grafting\n\nMatch the cambium.\n",
  };
  const taken = await write(join(work, "taken"), { ...files, "manifest.json": JSON.stringify({ name: "Orchard notes", readme_site: { review: { mount: "/guides/" } } }, null, 2) });
  const { list } = await findings(taken);
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ file: "manifest.json", line: 5, severity: "error" });
  expect(list[0].message).toBe('review.mount "/guides" is already used by 2 pages (guides/pruning.html, guides/grafting.html); staff review would hide them from readers');

  const free = await write(join(work, "free"), { ...files, "manifest.json": JSON.stringify({ name: "Orchard notes", readme_site: { review: { mount: "/staff" } } }, null, 2) });
  expect((await findings(free)).list).toEqual([]);
});

test("the Worker, the build and the wrangler config take the mount from the manifest", async () => {
  expect(mountOf({})).toBe("/_review");
  expect(mountOf({ F2W_REVIEW_MOUNT: "/" })).toBe("");
  const docs = await write(join(work, "mount"), {
    "manifest.json": JSON.stringify({ name: "Orchard notes", readme_site: { review: { mount: "staff/" } } }),
    "README.md": "# Orchard notes\n\n- [Pruning](pruning.md)\n",
    "pruning.md": "# Pruning\n\nCut above the bud.\n",
  });
  expect(mountFromManifest(docs)).toBe("/staff");
  expect(mountFromManifest(join(work, "default"))).toBe("/_review");
  const r = await buildReviewSites({ reader: docs, staff: docs, out: join(work, "mount-out"), history: () => [], quiet: true });
  expect(r.mount).toBe("/staff");
  expect(existsSync(join(work, "mount-out", "staff", "pruning.html"))).toBe(true);
  expect(wranglerConfig({ name: "orchard", assets: r.out, mount: r.mount, env: {} }).vars.F2W_REVIEW_MOUNT).toBe("/staff");
  // The reader site never points at the staff copy.
  for (const f of readdirSync(r.out)) if (/\.(html|md|txt|xml)$/.test(f)) expect(readFileSync(join(r.out, f), "utf8")).not.toContain("staff/");
});
