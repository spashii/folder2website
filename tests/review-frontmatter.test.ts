import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { hasReviewFrontMatter, parseFrontMatter, stripFrontMatter, updateFrontMatter } from "../frontmatter.ts";
import { fingerprint, formatReviewDate, reviewNote, reviewState } from "../review.ts";

const work = mkdtempSync(join(tmpdir(), "folder2website-review-fm-"));
const generator = join(import.meta.dir, "..", "index.ts");
const run = (...args: string[]) => $`${process.execPath} run ${generator} ${args}`.nothrow().quiet();
afterAll(() => rmSync(work, { recursive: true, force: true }));

test("frontmatter.ts parses, strips, and updates YAML front matter while preserving keys and body", () => {
  const src = [
    "---",
    "generated_by: echo-docs-swarm",
    "custom_key: keep me",
    "---",
    "",
    "# Heading",
    "",
    "Body paragraph.",
    "",
  ].join("\n");

  const parsed = parseFrontMatter(src);
  expect(parsed.hasFrontMatter).toBe(true);
  expect(parsed.data).toEqual({ generated_by: "echo-docs-swarm", custom_key: "keep me" });
  expect(parsed.body).toBe("\n# Heading\n\nBody paragraph.\n");
  expect(stripFrontMatter(src)).toBe(parsed.body);
  expect(hasReviewFrontMatter(parsed.data)).toBe(true);
  expect(hasReviewFrontMatter({ title: "Only title" })).toBe(false);

  const updated = updateFrontMatter(src, {
    reviewed_by: "Alex Doe",
    reviewed_at: "2026-12-10",
    review_hash: "sha256:abc123",
  });
  expect(updated).toBe([
    "---",
    "generated_by: echo-docs-swarm",
    "custom_key: keep me",
    "reviewed_by: Alex Doe",
    "reviewed_at: 2026-12-10",
    "review_hash: sha256:abc123",
    "---",
    "",
    "# Heading",
    "",
    "Body paragraph.",
    "",
  ].join("\n"));

  // Re-updating replaces existing keys in place without duplicating them.
  const updatedAgain = updateFrontMatter(updated, {
    reviewed_by: "Jordan Roe",
    reviewed_at: "2026-12-11",
    review_hash: "sha256:def456",
  });
  expect(updatedAgain.match(/reviewed_by:/g)?.length).toBe(1);
  expect(parseFrontMatter(updatedAgain).data).toEqual({
    generated_by: "echo-docs-swarm",
    custom_key: "keep me",
    reviewed_by: "Jordan Roe",
    reviewed_at: "2026-12-11",
    review_hash: "sha256:def456",
  });
  expect(stripFrontMatter(updatedAgain)).toBe(parsed.body);

  // Adding front matter to a plain markdown file preserves the body intact.
  const plain = "# Plain\n\nJust text.\n";
  const withFm = updateFrontMatter(plain, { reviewed_by: "Alex Doe", reviewed_at: "2026-12-10", review_hash: "sha256:111" });
  expect(withFm).toStartWith("---\nreviewed_by: Alex Doe\nreviewed_at: 2026-12-10\nreview_hash: sha256:111\n---\n\n# Plain\n");
  expect(stripFrontMatter(withFm).trim()).toBe(plain.trim());
});

test("formatReviewDate and reviewNote format quiet status lines", () => {
  expect(formatReviewDate("2026-12-10")).toBe("10 Dec 2026");
  expect(formatReviewDate("2026-01-05T14:30:00Z")).toBe("5 Jan 2026");

  expect(reviewNote({ state: "reviewed", by: "Alex Doe", at: "2026-12-10", generatedBy: "an agent" }))
    .toBe("Automatically generated · Reviewed by Alex Doe on 10 Dec 2026");
  expect(reviewNote({ state: "new", generatedBy: "an agent" }))
    .toBe("Automatically generated · Not reviewed by a human yet");
  expect(reviewNote({ state: "changed", by: "Alex Doe", at: "2026-12-10", generatedBy: "an agent" }))
    .toBe("Automatically generated · Changed since Alex Doe's review on 10 Dec 2026");

  expect(reviewNote({ state: "reviewed", by: "Alex Doe", at: "2026-12-10" }))
    .toBe("Reviewed by Alex Doe on 10 Dec 2026");
  expect(reviewNote({ state: "new" }))
    .toBe("Not reviewed yet");
  expect(reviewNote({ state: "changed", by: "Alex Doe", at: "2026-12-10" }))
    .toBe("Changed since Alex Doe's review on 10 Dec 2026");
});

test("front matter is never rendered in HTML, twins, search index, graph, or llms-full.txt even when --review is off", async () => {
  const docs = join(work, "strip"), out = join(work, "strip-out");
  const guideBody = "# Guide\n\nReal intro paragraph.\n\n## Setup\n\nSetup steps here.\n";
  await Bun.write(join(docs, "README.md"), [
    "---",
    "generated_by: secret-swarm-marker",
    "reviewed_by: Alex Doe",
    "reviewed_at: 2026-12-10",
    `review_hash: ${fingerprint("# Home\n\nWelcome.\n\n- [Guide](guide.md)\n")}`,
    "---",
    "",
    "# Home",
    "",
    "Welcome.",
    "",
    "- [Guide](guide.md)",
    "",
  ].join("\n"));
  await Bun.write(join(docs, "guide.md"), [
    "---",
    "generated_by: hidden-agent-name",
    "reviewed_by: Jordan Roe",
    "reviewed_at: 2026-12-10",
    `review_hash: ${fingerprint(guideBody)}`,
    "---",
    "",
    guideBody,
  ].join("\n"));

  const res = await run(docs, "--out", out);
  expect(res.exitCode).toBe(0);

  for (const rel of ["index.html", "guide.html", "index.md", "guide.md", "search-index.json", "graph.json", "llms-full.txt"]) {
    const text = await Bun.file(join(out, rel)).text();
    expect(text).not.toContain("generated_by");
    expect(text).not.toContain("reviewed_by");
    expect(text).not.toContain("reviewed_at");
    expect(text).not.toContain("review_hash");
    expect(text).not.toContain("secret-swarm-marker");
    expect(text).not.toContain("hidden-agent-name");
  }

  const search = await Bun.file(join(out, "search-index.json")).json();
  const docsList = Array.isArray(search) ? search : Object.values(search.storedFields || {});
  const guideDoc = docsList.find((d: { id: string }) => d.id === "guide.html") as { d: string; k?: string; x?: string };
  expect(guideDoc.d).toBe("Real intro paragraph.");
  if (guideDoc.k !== undefined) expect(guideDoc.k).toBe("Setup");
  if (guideDoc.x !== undefined) {
    expect(guideDoc.x).toContain("Real intro paragraph.");
    expect(guideDoc.x).not.toContain("reviewed_by");
  }
});

test("quiet status line appears in HTML, markdown twin, and llms.txt when --review is on", async () => {
  const docs = join(work, "status"), out = join(work, "status-out");
  const reviewedBody = "# Reviewed\n\nVerified content.\n";
  const changedBody = "# Changed\n\nUpdated content.\n";
  const plainReviewedBody = "# Plain Reviewed\n\nChecked content.\n";

  await Bun.write(join(docs, "README.md"), [
    "---",
    "generated_by: an agent",
    "---",
    "",
    "# Docs",
    "",
    "Overview.",
    "",
    "- [Reviewed](reviewed.md)",
    "- [Changed](changed.md)",
    "- [Plain Reviewed](plain-reviewed.md)",
    "- [Plain New](plain-new.md)",
    "",
  ].join("\n"));

  await Bun.write(join(docs, "reviewed.md"), [
    "---",
    "generated_by: an agent",
    "reviewed_by: Alex Doe",
    "reviewed_at: 2026-12-10",
    `review_hash: ${fingerprint(reviewedBody)}`,
    "---",
    "",
    reviewedBody,
  ].join("\n"));

  await Bun.write(join(docs, "changed.md"), [
    "---",
    "generated_by: an agent",
    "reviewed_by: Alex Doe",
    "reviewed_at: 2026-12-10",
    "review_hash: sha256:0000000000000000000000000000000000000000000000000000000000000000",
    "---",
    "",
    changedBody,
  ].join("\n"));

  await Bun.write(join(docs, "plain-reviewed.md"), [
    "---",
    "reviewed_by: Jordan Roe",
    "reviewed_at: 2026-01-05",
    `review_hash: ${fingerprint(plainReviewedBody)}`,
    "---",
    "",
    plainReviewedBody,
  ].join("\n"));

  await Bun.write(join(docs, "plain-new.md"), "# Plain New\n\nFresh draft.\n");

  const res = await run(docs, "--out", out, "--review");
  expect(res.exitCode).toBe(0);

  // HTML quiet status lines
  expect(await Bun.file(join(out, "index.html")).text())
    .toContain('<p class="review-badge"><span class="review-dot"></span>Automatically generated · Not reviewed by a human yet</p>');
  expect(await Bun.file(join(out, "reviewed.html")).text())
    .toContain('<p class="review-badge review-ok">Automatically generated · Reviewed by Alex Doe on 10 Dec 2026</p>');
  expect(await Bun.file(join(out, "changed.html")).text())
    .toContain("<p><span class=\"review-dot\"></span>Automatically generated · Changed since Alex Doe's review on 10 Dec 2026</p>");
  expect(await Bun.file(join(out, "plain-reviewed.html")).text())
    .toContain('<p class="review-badge review-ok">Reviewed by Jordan Roe on 5 Jan 2026</p>');
  expect(await Bun.file(join(out, "plain-new.html")).text())
    .toContain('<p class="review-badge"><span class="review-dot"></span>Not reviewed yet</p>');

  // Markdown twins
  expect(await Bun.file(join(out, "index.md")).text())
    .toContain("> Review status: Automatically generated · Not reviewed by a human yet\n");
  expect(await Bun.file(join(out, "reviewed.md")).text())
    .toContain("> Review status: Automatically generated · Reviewed by Alex Doe on 10 Dec 2026\n");
  expect(await Bun.file(join(out, "changed.md")).text())
    .toContain("> Review status: Automatically generated · Changed since Alex Doe's review on 10 Dec 2026\n");
  expect(await Bun.file(join(out, "plain-reviewed.md")).text())
    .toContain("> Review status: Reviewed by Jordan Roe on 5 Jan 2026\n");
  expect(await Bun.file(join(out, "plain-new.md")).text())
    .toContain("> Review status: Not reviewed yet\n");

  // llms.txt
  const llms = await Bun.file(join(out, "llms.txt")).text();
  expect(llms).toContain("- [Docs](index.md): Automatically generated · Not reviewed by a human yet. Overview.");
  expect(llms).toContain("- [Reviewed](reviewed.md): Automatically generated · Reviewed by Alex Doe on 10 Dec 2026. Verified content.");
  expect(llms).toContain("- [Changed](changed.md): Automatically generated · Changed since Alex Doe's review on 10 Dec 2026. Updated content.");
  expect(llms).toContain("- [Plain Reviewed](plain-reviewed.md): Reviewed by Jordan Roe on 5 Jan 2026. Checked content.");
  expect(llms).toContain("- [Plain New](plain-new.md): Not reviewed yet. Fresh draft.");
});

test("--mark-reviewed writes front matter preserving generated_by, and edit-after-review triggers changed with diff", async () => {
  const docs = join(work, "mark"), out = join(work, "mark-out");
  await Bun.write(join(docs, "README.md"), "# Home\n\n- [Guide](guide.md)\n");
  await Bun.write(join(docs, "guide.md"), [
    "---",
    "generated_by: echo-docs-swarm",
    "---",
    "",
    "# Guide",
    "",
    "Keys rotate monthly.",
    "",
  ].join("\n"));

  const m = await run(docs, "--out", out, "--review", "--mark-reviewed", "guide.md", "--reviewer", "Alex Doe");
  expect(m.exitCode).toBe(0);

  const rawAfterMark = await Bun.file(join(docs, "guide.md")).text();
  const fm = parseFrontMatter(rawAfterMark);
  expect(fm.data.generated_by).toBe("echo-docs-swarm");
  expect(fm.data.reviewed_by).toBe("Alex Doe");
  expect(fm.data.reviewed_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(fm.data.review_hash).toBe(fingerprint("# Guide\n\nKeys rotate monthly.\n"));
  expect(fm.body).toBe("\n# Guide\n\nKeys rotate monthly.\n");

  // Also stored in reviewed.json
  const store = await Bun.file(join(docs, "reviewed.json")).json();
  expect(store.pages["guide.md"].by).toBe("Alex Doe");
  expect(store.pages["guide.md"].hash).toBe(fm.data.review_hash);

  // Whitespace-only edit stays reviewed
  const wsEdited = rawAfterMark.replace("Keys rotate monthly.", "Keys rotate monthly.   \n\n");
  await Bun.write(join(docs, "guide.md"), wsEdited);
  await run(docs, "--out", out, "--review");
  expect(await Bun.file(join(out, "guide.html")).text())
    .toContain("Automatically generated · Reviewed by Alex Doe on ");

  // Real text edit shows as changed since review with word-level diff from reviewed.json snapshot
  const textEdited = rawAfterMark.replace("Keys rotate monthly.", "Keys rotate weekly.");
  await Bun.write(join(docs, "guide.md"), textEdited);
  await run(docs, "--out", out, "--review");
  const changedHtml = await Bun.file(join(out, "guide.html")).text();
  expect(changedHtml).toContain("Automatically generated · Changed since Alex Doe's review on ");
  expect(changedHtml).toContain('<div class="rd-mod"><span class="sr-only">Edited: </span>Keys rotate <del>monthly.</del><ins>weekly.</ins></div>');
});

test("reviewed.json compatibility with front matter taking precedence", () => {
  const body = "# Access\n\nAsk ops for keys.\n";
  const goodHash = fingerprint(body);
  const store = {
    version: 1 as const,
    pages: {
      "legacy.md": { hash: goodHash, at: "2026-11-01", by: "Casey Miles", text: "# Access\n\nAsk ops for keys." },
      "fm-wins-reviewed.md": { hash: "sha256:stale", at: "2026-10-01", by: "Casey Miles", text: "# Access\n\nOld text." },
      "fm-wins-changed.md": { hash: goodHash, at: "2026-11-01", by: "Casey Miles", text: "# Access\n\nAsk ops for keys." },
    },
  };

  // No front matter: falls back to reviewed.json
  expect(reviewState(store, "legacy.md", body)).toEqual({
    state: "reviewed",
    at: "2026-11-01",
    by: "Casey Miles",
  });

  // Front matter reviewed_by + matching hash beats stale reviewed.json
  const fmReviewed = `---\ngenerated_by: an agent\nreviewed_by: Alex Doe\nreviewed_at: 2026-12-10\nreview_hash: ${goodHash}\n---\n\n${body}`;
  expect(reviewState(store, "fm-wins-reviewed.md", fmReviewed)).toEqual({
    state: "reviewed",
    at: "2026-12-10",
    by: "Alex Doe",
    generatedBy: "an agent",
  });

  // Front matter reviewed_by + stale/missing hash beats matching reviewed.json
  const fmStale = `---\nreviewed_by: Jordan Roe\nreviewed_at: 2026-12-09\n---\n\n${body}`;
  expect(reviewState(store, "fm-wins-changed.md", fmStale).state).toBe("changed");
  expect(reviewState(store, "fm-wins-changed.md", fmStale).by).toBe("Jordan Roe");
});

test("--check warns on unreviewed/changed pages and --check --require-review exits 1", async () => {
  const docs = join(work, "check-req");
  const okBody = "# Ok\n\nAll set.\n";
  await Bun.write(join(docs, "README.md"), [
    "---",
    "generated_by: an agent",
    "---",
    "",
    "# Home",
    "",
    "- [Ok](ok.md)",
    "- [Edited](edited.md)",
    "",
  ].join("\n"));
  await Bun.write(join(docs, "ok.md"), [
    "---",
    "reviewed_by: Alex Doe",
    "reviewed_at: 2026-12-10",
    `review_hash: ${fingerprint(okBody)}`,
    "---",
    "",
    okBody,
  ].join("\n"));
  await Bun.write(join(docs, "edited.md"), [
    "---",
    "reviewed_by: Alex Doe",
    "reviewed_at: 2026-12-10",
    "review_hash: sha256:stale",
    "---",
    "",
    "# Edited",
    "",
    "Modified text.",
    "",
  ].join("\n"));

  // Without --require-review, review findings are warnings (exit 0)
  const warnRun = await run(docs, "--check", "--json");
  expect(warnRun.exitCode).toBe(0);
  const warnJson = JSON.parse(warnRun.stdout.toString());
  expect(warnJson.diagnostics.map((d: { file: string; severity: string; code: string }) => `${d.file} ${d.severity} ${d.code}`)).toEqual([
    "edited.md warn f2w/changed-since-review",
    "README.md warn f2w/unreviewed",
  ]);

  // With --require-review, review findings become errors (exit 1)
  const errRun = await run(docs, "--check", "--require-review", "--json");
  expect(errRun.exitCode).toBe(1);
  const errJson = JSON.parse(errRun.stdout.toString());
  expect(errJson.diagnostics.map((d: { file: string; severity: string; code: string }) => `${d.file} ${d.severity} ${d.code}`)).toEqual([
    "edited.md error f2w/changed-since-review",
    "README.md error f2w/unreviewed",
  ]);

  // Marking all reviewed makes --check --require-review pass cleanly
  const out = join(work, "check-req-out");
  await run(docs, "--out", out, "--mark-reviewed", "all", "--reviewer", "Alex Doe");
  const cleanRun = await run(docs, "--check", "--require-review");
  expect(cleanRun.exitCode).toBe(0);
  expect(cleanRun.stdout.toString()).toContain("check: clean");
});
