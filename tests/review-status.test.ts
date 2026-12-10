import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const work = mkdtempSync(join(tmpdir(), "folder2website-status-"));
const generator = join(import.meta.dir, "..", "index.ts");
const run = (...args: string[]) => $`${process.execPath} run ${generator} ${args}`.nothrow().quiet();
afterAll(() => rmSync(work, { recursive: true, force: true }));

// A freshly generated site has every page unreviewed. Readers get the quiet status line and
// nothing else: no dots, no awaiting list, no "new" labels, no diffs. Staff get all of it with --review.
test("--review-status shows only the status line; --review keeps the staff markers", async () => {
  const docs = join(work, "site");
  await Bun.write(join(docs, "README.md"), "---\ngenerated_by: docs generator\n---\n# Handbook\n\nStart here.\n\n- [Team](team.md)\n- [Access](access.md)\n");
  await Bun.write(join(docs, "team.md"), "---\ngenerated_by: docs generator\n---\n# Team\n\nFive people.\n\n## Roles\n\nText.\n\n## Hours\n\nText.\n");
  await Bun.write(join(docs, "access.md"), "---\ngenerated_by: docs generator\n---\n# Access\n\nKeys rotate monthly.\n");
  expect((await run(docs, "--mark-reviewed", "access.md", "--reviewer", "Alex Doe", "--out", join(work, "mark"))).exitCode).toBe(0);
  await Bun.write(join(docs, "access.md"), (await Bun.file(join(docs, "access.md")).text()).replace("monthly", "weekly"));

  const reader = join(work, "reader");
  expect((await run(docs, "--out", reader, "--review-status")).exitCode).toBe(0);
  const home = await Bun.file(join(reader, "index.html")).text();
  const team = await Bun.file(join(reader, "team.html")).text();
  const access = await Bun.file(join(reader, "access.html")).text();
  expect(team).toContain('<p class="review-badge review-status">Automatically generated · Not reviewed by a human yet</p>');
  expect(access).toContain("Automatically generated · Changed since Alex Doe's review on ");
  for (const html of [home, team, access]) {
    expect(html).not.toContain('<span class="review-dot"');
    expect(html).not.toContain("Awaiting review");
    expect(html).not.toContain('class="rq-why"');
    expect(html).not.toContain('class="review-diff"');
  }
  expect(await Bun.file(join(reader, "team.md")).text()).toContain("> Review status: Automatically generated · Not reviewed by a human yet");

  const staff = join(work, "staff");
  expect((await run(docs, "--out", staff, "--review")).exitCode).toBe(0);
  const staffHome = await Bun.file(join(staff, "index.html")).text();
  expect(staffHome).toContain("Reviewed 0 of 3 pages");
  expect(staffHome).toContain("<summary>Changed since review (1)</summary>".replace("<summary>", '<p class="rq-sub">').replace("</summary>", "</p>"));
  expect(staffHome).toContain("<summary>Not reviewed yet (2)</summary>");
  // the changed page keeps its sidebar dot even at a fresh start
  expect(staffHome).toContain('Access<span class="review-dot" title="Awaiting review">');
  expect(await Bun.file(join(staff, "access.html")).text()).toContain('class="review-diff"');
});
